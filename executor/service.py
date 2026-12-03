"""
The optional interpreter: sessions that hold variables, and cells that run in them.

This runs in its own container, not in the SQLDesk image, and that is the whole
point -- the same argument as the renderer, one decision further. Running
somebody's Python inside the RQ worker would mean the process holding every
data source's decrypted credentials also runs arbitrary code. No sandbox put
around that afterwards is worth the sentence describing it.

So: a separate container, pandas and DuckDB and nothing else, no credentials,
and nothing to reach. A code cell reads an earlier cell's output and nothing
else (design §4.1), which is what removes the entire problem -- there is no
token to scope, no network path back to SQLDesk, and no permission to invent.
A cell can only ever see data a SQL cell was already permitted to fetch.

Off by default. If you do not run this, Python cells say so on the cell and
SQL cells carry on exactly as before.

**The boundary is the container, and the ceilings are the child's.** This
service holds no state worth taking and makes no outbound connection; each
session is a spawned child process with its own address-space, CPU and
file-size limits, and a stop is a signal to it. Deny this container egress and
the sandbox is complete -- see the note in `Dockerfile.executor`.
"""

import contextlib
import hmac
import logging
import os
import shutil
import signal
import tempfile
import threading
import time
import uuid
from multiprocessing import get_context

import scala_session
import spark
from flask import Flask, Response, jsonify, request
from runner import CONNECT, INPUT, PING, RUN, serve

app = Flask(__name__)
logging.basicConfig(level=logging.INFO)

#: The caller shows this. Unset, nothing is checked -- which is right only on a
#: network with nothing else on it, and the chart and the compose file both set
#: one. Same rule as the renderer.
TOKEN = os.environ.get("EXECUTOR_TOKEN", "")

#: How many sessions may be alive at once. Each is a process holding a
#: dataframe, so this is the number that decides how much memory this container
#: can be asked for: SESSIONS x MEMORY_MB is the ceiling.
MAX_SESSIONS = int(os.environ.get("EXECUTOR_MAX_SESSIONS", "8"))

#: A session with nothing asked of it for this long is ended. Opening a
#: notebook attaches nothing (design §4.4), and a session nobody is using is a
#: process holding memory for a page somebody closed an hour ago.
#:
#: Local Python's. A session on a cluster is given its own by SQLDesk -- the
#: data source's "stop an idle session after" -- because what it holds is the
#: cluster's executors, and that is the cluster owner's number to choose.
IDLE_SECONDS = int(os.environ.get("EXECUTOR_IDLE_SECONDS", "900"))

#: How long a session on a cluster may take to connect as it starts. A
#: Connect server that is up answers in a second; one whose cluster is still
#: scaling up can take a minute.
SPARK_START_SECONDS = int(os.environ.get("EXECUTOR_SPARK_START_SECONDS", "120"))

#: How long Test connection waits for the cluster before saying it did not
#: answer. The client retries an unreachable server for minutes on its own,
#: which is right for a cell and wrong for a button somebody is watching.
SPARK_TEST_SECONDS = int(os.environ.get("EXECUTOR_SPARK_TEST_SECONDS", "30"))

#: How long an ended session is remembered -- why it ended, and when -- so the
#: page can say "after 30 min idle" to somebody who comes back from lunch
#: rather than just "not running".
TOMBSTONE_SECONDS = int(os.environ.get("EXECUTOR_TOMBSTONE_SECONDS", str(6 * 3600)))
#: And at most this many, so a busy week cannot grow the memory without end.
TOMBSTONES = 2000

#: Wall clock for one cell. The child's own RLIMIT_CPU covers compute; this
#: covers a cell that is merely stuck, which no CPU limit ever catches.
RUN_SECONDS = int(os.environ.get("EXECUTOR_RUN_SECONDS", "300"))

#: The child's ceilings.
#:
#: Memory is 0 -- unset -- on purpose, and `runner.limits` carries the
#: measurement: an address-space cap small enough to be a useful per-session
#: ceiling stops the libraries loading, and reports it as a KeyboardInterrupt.
#: Limit this container's memory instead (`--memory`, or Kubernetes limits);
#: a cell that exceeds it is reported as the interpreter running out of memory,
#: which is what happened.
MEMORY_MB = int(os.environ.get("EXECUTOR_MEMORY_MB", "0"))
CPU_SECONDS = int(os.environ.get("EXECUTOR_CPU_SECONDS", "300"))
FILE_MB = int(os.environ.get("EXECUTOR_FILE_MB", "2048"))

#: Processes and threads one session may own, 0 for the container's own limit.
#: Off by default, and `runner.limits` records the measurement that is why: a
#: cap under about 128 stops `import pandas` working, and reports it as a
#: KeyboardInterrupt. Raise it deliberately or leave it alone.
MAX_PROCESSES = int(os.environ.get("EXECUTOR_MAX_PROCESSES", "0"))

#: The largest input a cell may be handed, as Parquet. A cell's dataframe is
#: several times its Parquet size in memory, so this and MEMORY_MB are two
#: halves of one decision.
MAX_INPUT_MB = int(os.environ.get("EXECUTOR_MAX_INPUT_MB", "512"))

#: How long a stopped cell is given to notice the signal before it is killed.
#: SIGINT lands as KeyboardInterrupt and the session survives; SIGKILL ends the
#: session, which is why it is second and not first.
STOP_GRACE_SECONDS = float(os.environ.get("EXECUTOR_STOP_GRACE_SECONDS", "3"))

#: Spawn, not fork. A forked child inherits this process's memory -- including
#: `TOKEN` -- its imported modules and its open sockets. Spawning starts a
#: fresh interpreter that has none of them.
CONTEXT = get_context("spawn")

_sessions = {}
#: Scala sessions, kept apart: the same ids and the same ceiling, but a
#: different thing at the other end -- a JVM, not a Python child -- and a
#: Python endpoint handed one would have nothing to say to it.
_scala_sessions = {}
#: Sessions that have ended, by id: `{"reason", "at", "error"}`. Reasons:
#: `idle` (nothing run in it for its idle time), `stopped` and `switched`
#: (SQLDesk ended it, and said why), `died` (the process ended on its own --
#: usually memory -- with `error` saying how).
_ended = {}
_sessions_lock = threading.Lock()


class Session:
    """
    One notebook's interpreter: a child process and the pipe to it.

    The lock is per session, so two cells of the same notebook cannot run at
    once -- they share a namespace, and "at once" would make the result depend
    on which finished first -- while different notebooks do not wait on each
    other.
    """

    def __init__(self, spark_settings=None, idle_seconds=None):
        self.id = uuid.uuid4().hex
        self.directory = tempfile.mkdtemp(prefix="session-")
        self.lock = threading.Lock()
        self.touched = time.monotonic()
        self.running = False
        self.dead_reason = None
        self.idle_seconds = idle_seconds or IDLE_SECONDS
        #: Whether `spark` in this session is a cluster, and which version.
        self.on_spark = bool(spark_settings)
        self.spark_version = None
        ours, theirs = CONTEXT.Pipe()
        self.pipe = ours
        self.process = CONTEXT.Process(
            target=serve,
            args=(
                theirs,
                {
                    "memory_mb": MEMORY_MB,
                    "cpu_seconds": CPU_SECONDS,
                    "file_mb": FILE_MB,
                    "max_processes": MAX_PROCESSES,
                    # Over the pipe rather than in the environment: the child
                    # throws its environment away before any cell runs.
                    "spark": spark_settings or None,
                },
            ),
            daemon=True,
        )
        self.process.start()
        # This end of the pipe is the child's. Left open here, the parent would
        # never see EOF when the child dies, so a dead session would look busy
        # instead of dead.
        theirs.close()

    @property
    def alive(self):
        return self.dead_reason is None and self.process.is_alive()

    def ask(self, message, timeout, late=None):
        """
        Send one request and wait for its answer.

        A timeout here means the cell is still running and will not stop on its
        own, so the session is ended rather than left holding a pipe nobody can
        use again: once a reply is late, every later reply is the wrong one.
        `late` is the sentence for that, when it is not a cell that was late.
        """
        self.touched = time.monotonic()
        try:
            self.pipe.send(message)
        except (BrokenPipeError, OSError):
            self.die("the interpreter stopped")
            return {"ok": False, "error": self.dead_reason}
        if not self.pipe.poll(timeout):
            self.die(late or "the cell ran for longer than {} seconds and was stopped".format(timeout))
            return {"ok": False, "error": self.dead_reason}
        try:
            return self.pipe.recv()
        except (EOFError, OSError):
            # The usual way a memory ceiling is reported: the child died
            # mid-answer rather than raising something it could send back.
            self.die("the interpreter stopped, which usually means the cell ran out of memory")
            return {"ok": False, "error": self.dead_reason}

    def interrupt(self):
        """
        Stop the current cell without ending the session.

        SIGINT arrives in the child as `KeyboardInterrupt`, which `run_cell`
        reports like any other failure -- so the variables assigned by earlier
        cells are still there afterwards. That is what stop should mean
        (design §4.6): cancel this cell, not throw the notebook away.
        """
        if not self.alive:
            return False
        if not self.running:
            # Nothing to cancel, so nothing is signalled. A SIGINT to an idle
            # child lands in the `recv()` it is waiting on, which ends it --
            # so stop on a notebook that happened not to be running would
            # throw away every variable in it. Stop cancels a cell; with no
            # cell running it is a no-op, which is what it looks like from the
            # page anyway.
            return False
        os.kill(self.process.pid, signal.SIGINT)
        deadline = time.monotonic() + STOP_GRACE_SECONDS
        while time.monotonic() < deadline:
            if not self.running:
                return True
            time.sleep(0.05)
        # It did not notice. Nothing polite interrupts `while True: pass`.
        self.die("the cell would not stop and the interpreter was ended")
        return True

    def die(self, reason):
        # The first reason wins. Whatever ended the session, the other thread
        # waiting on the pipe sees it close a moment later and would otherwise
        # report EOF -- "the interpreter stopped, which usually means the cell
        # ran out of memory" -- over the top of "the cell would not stop and
        # the interpreter was ended". Both are true; only the first is useful.
        if self.dead_reason is None:
            self.dead_reason = reason
        with contextlib.suppress(Exception):
            self.process.kill()
        with contextlib.suppress(Exception):
            self.pipe.close()

    def close(self):
        self.die("ended")
        shutil.rmtree(self.directory, ignore_errors=True)


def _authorised():
    given = request.headers.get("Authorization", "")
    if not TOKEN:
        return True
    return given.startswith("Bearer ") and hmac.compare_digest(given[len("Bearer ") :], TOKEN)


def _reap():
    """
    End sessions nobody has used, and remember why. Cheap, and runs on every
    request.

    Each session's own idle time: Local Python's from this container, a
    cluster's from its data source.
    """
    now = time.monotonic()
    gone = []
    with _sessions_lock:
        for kept in (_sessions, _scala_sessions):
            for session in list(kept.values()):
                if not session.alive:
                    _bury(session.id, "died", session.dead_reason)
                elif now - session.touched > session.idle_seconds and not session.running:
                    _bury(session.id, "idle")
                else:
                    continue
                kept.pop(session.id, None)
                gone.append(session)
        _forget_old_tombstones()
    for session in gone:
        session.close()


def _bury(session_id, reason, error=None):
    """Remember that a session ended, and why. The caller holds the lock."""
    _ended[session_id] = {"reason": reason, "at": time.time(), "error": error}


def _forget_old_tombstones():
    """The caller holds the lock."""
    cutoff = time.time() - TOMBSTONE_SECONDS
    for session_id in [one for one, said in _ended.items() if said["at"] < cutoff]:
        _ended.pop(session_id, None)
    while len(_ended) > TOMBSTONES:
        _ended.pop(min(_ended, key=lambda one: _ended[one]["at"]), None)


def _no_such_session(session_id):
    """The 404 for a session that is not here -- with why it ended, if it did."""
    with _sessions_lock:
        ended = _ended.get(session_id)
    body = {"message": "No such session."}
    if ended:
        body["ended"] = dict(ended)
    return jsonify(body), 404


def _resident_mb(pid):
    """A process's resident memory in MB, from /proc; None where there is no /proc."""
    try:
        with open("/proc/{}/status".format(pid), encoding="ascii", errors="replace") as status:
            for line in status:
                if line.startswith("VmRSS:"):
                    return int(round(int(line.split()[1]) / 1024.0))
    except (OSError, ValueError, IndexError):
        return None
    return None


def _described(session):
    """What a live session says about itself, for the page's session chip."""
    return {
        "state": "running" if session.running else "ready",
        "memory_mb": _resident_mb(session.process.pid),
        "spark_version": getattr(session, "spark_version", None),
        "idle_seconds": session.idle_seconds,
        "idle_for": round(time.monotonic() - session.touched, 1),
    }


def _seconds(value):
    """A positive whole number of seconds from a request, or None."""
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        return None
    return seconds if seconds > 0 else None


def _full():
    """The refusal when every session this service allows is taken, else None."""
    with _sessions_lock:
        if len(_sessions) + len(_scala_sessions) < MAX_SESSIONS:
            return None
    return (
        jsonify(
            {
                "message": "This interpreter is running {} sessions, which is all it is "
                "configured for. Try again shortly, or raise "
                "EXECUTOR_MAX_SESSIONS.".format(MAX_SESSIONS)
            }
        ),
        503,
    )


def _session_or_404(session_id):
    with _sessions_lock:
        return _sessions.get(session_id)


@app.before_request
def _gate():
    if request.path == "/ping":
        return None
    if not _authorised():
        return jsonify({"message": "not authorised"}), 401
    _reap()
    return None


@app.route("/ping")
def ping():
    with _sessions_lock:
        live = sum(1 for s in list(_sessions.values()) + list(_scala_sessions.values()) if s.alive)
    # `spark`: whether this image has a Spark Connect client, so a notebook
    # whose compute is a cluster can run here. Which cluster is the
    # notebook's, sent when its session starts. `scala`: whether it has the
    # Scala driver (the Scala image), so Scala cells can run on a cluster.
    # The client's version, so SQLDesk can say whether it matches a cluster's.
    return jsonify(
        {
            "ok": True,
            "sessions": live,
            "capacity": MAX_SESSIONS,
            "spark": spark.has_client(),
            "spark_client": spark.client_version(),
            "scala": scala_session.configured(),
            # Local Python's idle time; a session on a cluster is given its own.
            "idle_seconds": IDLE_SECONDS,
        }
    )


def _session_spark(body):
    """
    The cluster a new session is for, from the request: `(settings, refusal)`.

    No settings is Local Python. Settings this image cannot use are refused
    before a process is started for them.
    """
    settings = (body or {}).get("spark") or None
    if not settings:
        return None, None
    problem = spark.settings_problem(settings)
    if problem:
        return None, (jsonify({"message": problem}), 400)
    if not spark.has_client():
        return None, (jsonify({"message": spark.NO_CLIENT}), 501)
    return settings, None


@app.route("/sessions", methods=["POST"])
def create_session():
    """
    Start one notebook's session. On a cluster, connect to it before
    answering, so a wrong address fails here -- with the address in the
    sentence -- and not on somebody's first cell.
    """
    body = request.get_json(silent=True) or {}
    settings, refused = _session_spark(body)
    if refused:
        return refused
    _reap()
    full = _full()
    if full:
        return full
    session = Session(spark_settings=settings, idle_seconds=_seconds(body.get("idle_seconds")))
    answer = session.ask((PING,), 30)
    if not answer.get("ok"):
        session.close()
        return jsonify({"message": "The interpreter did not start: {}".format(answer.get("error"))}), 500
    if settings:
        shown = spark.address(settings.get("remote"))
        answer = session.ask(
            (CONNECT,),
            SPARK_START_SECONDS,
            late="{} did not answer within {} seconds".format(shown, SPARK_START_SECONDS),
        )
        if not answer.get("ok"):
            session.close()
            return jsonify({"message": answer.get("error") or "Could not connect to {}".format(shown)}), 502
        session.spark_version = answer.get("spark_version")
    with _sessions_lock:
        _sessions[session.id] = session
    return (
        jsonify({"id": session.id, "spark_version": session.spark_version, "idle_seconds": session.idle_seconds}),
        201,
    )


@app.route("/sessions/<session_id>", methods=["GET"])
def describe_session(session_id):
    """
    Whether a session is still here, busy, and how big -- or, if it has gone,
    why. Asked when somebody opens the session chip, not on every page load.
    """
    session = _session_or_404(session_id)
    if session is None or not session.alive:
        return _no_such_session(session_id)
    return jsonify(_described(session))


@app.route("/spark/test", methods=["POST"])
def test_spark():
    """
    Test connection for a Spark Connect data source, from where the cells
    will connect: this container, behind its egress rules.

    In a process of its own with a deadline, because the client retries an
    unreachable server for minutes, and because what it leaves behind -- gRPC
    threads, a default session -- has no business in this one.
    """
    settings = (request.get_json(silent=True) or {}).get("spark") or {}
    problem = spark.settings_problem(settings)
    if problem:
        return jsonify(_test_failed(problem))
    if not spark.has_client():
        return jsonify(_test_failed(spark.NO_CLIENT))
    answer = _in_a_child(spark.check_in_child, (settings, scala_session.configured()), SPARK_TEST_SECONDS)
    if answer is None:
        return jsonify(
            _test_failed(
                "{} did not answer within {} seconds".format(spark.address(settings.get("remote")), SPARK_TEST_SECONDS)
            )
        )
    return jsonify(answer)


def _test_failed(sentence):
    return {"ok": False, "message": sentence, "checks": [{"ok": False, "text": sentence}], "spark_version": None}


def _in_a_child(target, args, timeout):
    """
    Run `target(pipe, *args)` in a fresh process and return what it sends, or
    None if it sends nothing in time -- in which case it is killed.
    """
    ours, theirs = CONTEXT.Pipe()
    process = CONTEXT.Process(target=target, args=(theirs,) + tuple(args), daemon=True)
    process.start()
    theirs.close()
    try:
        if ours.poll(timeout):
            try:
                return ours.recv()
            except (EOFError, OSError):
                return None
        return None
    finally:
        with contextlib.suppress(Exception):
            process.kill()
        with contextlib.suppress(Exception):
            process.join(5)
        with contextlib.suppress(Exception):
            ours.close()


@app.route("/sessions/<session_id>/inputs/<name>", methods=["PUT"])
def put_input(session_id, name):
    """
    An earlier cell's output, as Parquet in the request body.

    Pushed rather than fetched. The executor has no route back to SQLDesk and
    no credential to use on one, which is the decision the whole boundary rests
    on -- so the data comes to it.
    """
    session = _session_or_404(session_id)
    if session is None or not session.alive:
        return jsonify({"message": "No such session."}), 404
    if not _is_a_name(name):
        return jsonify({"message": "{!r} is not a usable cell name.".format(name)}), 400

    body = request.get_data()
    if not body:
        return jsonify({"message": "No data was sent."}), 400
    if len(body) > MAX_INPUT_MB * 1024 * 1024:
        return (
            jsonify(
                {
                    "message": "That cell's result is {:.0f} MB, and this interpreter accepts {} MB. "
                    "Aggregate in the SQL cell above.".format(len(body) / 1048576.0, MAX_INPUT_MB)
                }
            ),
            413,
        )

    path = os.path.join(session.directory, "{}.parquet".format(name))
    with open(path, "wb") as handle:
        handle.write(body)
    with session.lock:
        answer = session.ask((INPUT, name, path), 120)
    if not answer.get("ok"):
        return jsonify({"message": answer.get("error", "The input could not be read.")}), 400
    return jsonify({"name": name, "bytes": len(body)})


@app.route("/sessions/<session_id>/run", methods=["POST"])
def run(session_id):
    session = _session_or_404(session_id)
    if session is None or not session.alive:
        return jsonify({"message": "No such session."}), 404
    body = request.get_json(silent=True) or {}
    code = body.get("code") or ""
    if not code.strip():
        return jsonify({"message": "There is no code in this cell."}), 400
    # The cell's name: what it hands on when its last line is not a dataframe.
    name = body.get("name") or None

    result_id = uuid.uuid4().hex
    out = os.path.join(session.directory, "{}.parquet".format(result_id))
    if not session.lock.acquire(timeout=1):
        return jsonify({"message": "This notebook is already running a cell."}), 409
    session.running = True
    try:
        answer = session.ask((RUN, code, out, name), RUN_SECONDS)
    finally:
        # The idle clock starts when the cell ends, not when it began: a cell
        # that ran for twenty minutes has not left its session idle for them.
        session.touched = time.monotonic()
        session.running = False
        session.lock.release()

    if not answer.get("ok"):
        return jsonify(
            {
                "ok": False,
                "error": answer.get("error"),
                "traceback": answer.get("traceback", ""),
                "stdout": answer.get("stdout", ""),
            }
        )
    frame = answer.get("frame")
    figure = answer.get("figure")
    return jsonify(
        {
            "ok": True,
            "stdout": answer.get("stdout", ""),
            "value": answer.get("value"),
            # Present only when the cell left a dataframe -- its last
            # expression, or the variable named like it -- which is what the
            # next cell can read and what a visualization can be put on.
            "result_id": result_id if frame else None,
            "spark_frame": bool(answer.get("spark_frame")),
            # A picture the cell ended on: a PNG for matplotlib, a spec for
            # Plotly. Nothing downstream can read one -- it is output, not a
            # relation -- which is the same footing as text.
            "figure": figure,
        }
    )


@app.route("/sessions/<session_id>/results/<result_id>")
def result(session_id, result_id):
    session = _session_or_404(session_id)
    if session is None:
        return jsonify({"message": "No such session."}), 404
    if not _is_an_id(result_id):
        return jsonify({"message": "No such result."}), 404
    path = os.path.join(session.directory, "{}.parquet".format(result_id))
    if not os.path.exists(path):
        return jsonify({"message": "No such result."}), 404
    with open(path, "rb") as handle:
        body = handle.read()
    return Response(body, mimetype="application/vnd.apache.parquet")


@app.route("/sessions/<session_id>/stop", methods=["POST"])
def stop(session_id):
    session = _session_or_404(session_id)
    if session is None:
        return jsonify({"message": "No such session."}), 404
    stopped = session.interrupt()
    return jsonify({"stopped": stopped, "alive": session.alive})


#: Why SQLDesk may say it ended a session.
ENDED_BY_SQLDESK = ("stopped", "switched")


def _why_ended():
    reason = request.args.get("reason") or "stopped"
    return reason if reason in ENDED_BY_SQLDESK else "stopped"


@app.route("/sessions/<session_id>", methods=["DELETE"])
def end_session(session_id):
    with _sessions_lock:
        session = _sessions.pop(session_id, None)
        if session is not None:
            _bury(session_id, _why_ended())
    if session is None:
        return _no_such_session(session_id)
    session.close()
    return jsonify({"ended": session_id})


# -- Scala ------------------------------------------------------------------


@app.route("/scala/sessions", methods=["POST"])
def create_scala_session():
    """
    Start one notebook's Scala interpreter, on the notebook's cluster. Scala
    has no Local Python to fall back on: no cluster in the request is a 400.
    """
    if not scala_session.configured():
        return (
            jsonify(
                {"message": "This interpreter has no Scala: it needs the image built from Dockerfile.executor-scala."}
            ),
            501,
        )
    body = request.get_json(silent=True) or {}
    settings = body.get("spark") or None
    if not settings:
        return jsonify({"message": "Scala cells run on a Spark cluster, and this session was given none."}), 400
    problem = spark.settings_problem(settings)
    if problem:
        return jsonify({"message": problem}), 400
    _reap()
    full = _full()
    if full:
        return full
    try:
        session = scala_session.ScalaSession(spark=settings)
    except RuntimeError as e:
        return jsonify({"message": str(e)}), 502
    session.idle_seconds = _seconds(body.get("idle_seconds")) or IDLE_SECONDS
    with _sessions_lock:
        _scala_sessions[session.id] = session
    return (
        jsonify({"id": session.id, "spark_version": session.spark_version, "idle_seconds": session.idle_seconds}),
        201,
    )


@app.route("/scala/sessions/<session_id>", methods=["GET"])
def describe_scala_session(session_id):
    session = _scala_or_none(session_id)
    if session is None or not session.alive:
        return _no_such_session(session_id)
    return jsonify(_described(session))


def _scala_or_none(session_id):
    with _sessions_lock:
        return _scala_sessions.get(session_id)


@app.route("/scala/sessions/<session_id>/run", methods=["POST"])
def run_scala(session_id):
    session = _scala_or_none(session_id)
    if session is None or not session.alive:
        return jsonify({"message": "No such session."}), 404
    code = (request.get_json(silent=True) or {}).get("code") or ""
    if not code.strip():
        return jsonify({"message": "There is no code in this cell."}), 400
    if not session.lock.acquire(timeout=1):
        return jsonify({"message": "This notebook is already running a cell."}), 409
    session.running = True
    try:
        answer = session.run(code, RUN_SECONDS)
    finally:
        session.touched = time.monotonic()
        session.running = False
        session.lock.release()
    return jsonify(answer)


@app.route("/scala/sessions/<session_id>/stop", methods=["POST"])
def stop_scala(session_id):
    session = _scala_or_none(session_id)
    if session is None:
        return jsonify({"message": "No such session."}), 404
    stopped = session.interrupt()
    return jsonify({"stopped": stopped, "alive": session.alive})


@app.route("/scala/sessions/<session_id>", methods=["DELETE"])
def end_scala_session(session_id):
    with _sessions_lock:
        session = _scala_sessions.pop(session_id, None)
        if session is not None:
            _bury(session_id, _why_ended())
    if session is None:
        return _no_such_session(session_id)
    session.close()
    return jsonify({"ended": session_id})


def _is_a_name(name):
    """The same rule SQLDesk applies to a cell name, restated at the boundary."""
    return (
        bool(name) and len(name) <= 63 and (name[0].isalpha() or name[0] == "_") and name.replace("_", "a").isalnum()
    )


def _is_an_id(value):
    """A result id is one of ours, so a path cannot be named through it."""
    return len(value) == 32 and all(character in "0123456789abcdef" for character in value)
