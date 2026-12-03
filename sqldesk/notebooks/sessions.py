"""
A notebook's session as the page shows it: none, starting, ready, running,
stopped or failed.

**Kept in Redis, written by whoever changes it.** A worker starting a session
writes `starting`, then `ready` or `failed`; a cell writes `running` and, when
it ends, `ready` again; switching compute or pressing Stop session writes
`stopped`. So reading it -- which every notebook load does -- is one Redis
read and no call to the executor (bug-119: a page load that waited on the
executor waited out its timeout whenever the executor was slow or gone).

**Idle is worked out, not asked.** The executor ends a session after its idle
time with nothing run in it, counting from when the last cell ended. That
time is recorded here when a cell ends, so "stopped after 30 min idle" is
known without asking. What only the executor knows -- a session that died,
its memory -- is asked when somebody opens the session chip
(`describe(..., ask=True)`, the session endpoint), and what it says is
written back here.
"""

import logging
import time
from datetime import datetime, timezone

from sqldesk import redis_connection
from sqldesk.notebooks import compute

logger = logging.getLogger(__name__)

STATE_KEY = "notebook:{}:compute-session"
#: The record outlives any session; a stopped or failed one is shown for
#: TOMBSTONE_SECONDS after it ended, the same as the executor keeps its own.
RECORD_TTL = 24 * 3600
TOMBSTONE_SECONDS = 6 * 3600

NONE = "none"
STARTING = "starting"
READY = "ready"
RUNNING = "running"
STOPPED = "stopped"
FAILED = "failed"

#: Why a session stopped. `idle` is the executor's; the others are ours.
IDLE = "idle"
STOPPED_BY_HAND = "stopped"
SWITCHED = "switched"
REASONS = (IDLE, STOPPED_BY_HAND, SWITCHED)

#: Where a failed session failed, for the chip: "Couldn't start" or "Stopped
#: unexpectedly". Said in a field so the page never parses the error.
AT_START = "start"
AT_RUN = "run"

#: A start that has said nothing for this long is a worker that died while
#: starting it: longer than any start the executor allows.
START_GIVEN_UP = 600
#: A cell recorded as running for longer than a cell's job may run is a
#: worker that died mid-cell (tasks.notebooks.TIMEOUT).
RUN_GIVEN_UP = 900
#: The Redis key holding a session's id outlives the executor's idle time by
#: this much, so the executor is always the one that ends a session -- if the
#: key went first, SQLDesk would open a second session while the first still
#: held memory.
KEY_MARGIN = 300
#: The executor's own idle time, for a session that did not say.
DEFAULT_IDLE = 900


def key_ttl(idle_seconds):
    """How long to keep a session's id: its idle time, and a margin."""
    return int(idle_seconds or DEFAULT_IDLE) + KEY_MARGIN


def _key(notebook_id):
    return STATE_KEY.format(notebook_id)


def _text(value):
    if value is None:
        return None
    return value.decode() if isinstance(value, bytes) else str(value)


def _number(value):
    try:
        return float(_text(value)) if value not in (None, b"", "") else None
    except ValueError:
        return None


def _read(notebook_id):
    try:
        raw = redis_connection.hgetall(_key(notebook_id)) or {}
    except Exception:
        logger.warning("could not read notebook %s's session", notebook_id, exc_info=True)
        return {}
    return {_text(name): _text(value) for name, value in raw.items()}


def _write(notebook_id, fields, replace=False):
    """Set these fields; `replace` clears the rest first, for a new session."""
    fields = {name: ("" if value is None else str(value)) for name, value in fields.items()}
    try:
        with redis_connection.pipeline() as pipe:
            if replace:
                pipe.delete(_key(notebook_id))
            pipe.hset(_key(notebook_id), mapping=fields)
            pipe.expire(_key(notebook_id), RECORD_TTL)
            pipe.execute()
    except Exception:
        logger.warning("could not record notebook %s's session", notebook_id, exc_info=True)


def idle_seconds(notebook):
    """The idle time this notebook's session started with, or None."""
    return _number(_read(notebook.id).get("idle_seconds"))


def _compute_field(notebook):
    chosen = compute.chosen_id(notebook)
    return "" if chosen is None else str(chosen)


# --- written as things happen ------------------------------------------------


def start(notebook, create, key):
    """
    Start a session with `create()` -- the executor's answer, `{"id",
    "spark_version", "idle_seconds"}` -- and record it starting, then ready
    or failed. Keeps the id under `key` and returns it.
    """
    chosen = compute.chosen_id(notebook)
    began = time.time()
    _write(notebook.id, {"state": STARTING, "compute": _compute_field(notebook), "started_at": began}, replace=True)
    try:
        said = create()
    except Exception as e:
        _write(notebook.id, {"state": FAILED, "failed_at": AT_START, "error": str(e), "ended_at": time.time()})
        raise
    took = time.time() - began
    compute.remember_start(chosen, took)
    version = said.get("spark_version")
    if version and chosen is not None:
        compute.remember_spark_version(chosen, version)
    idle = said.get("idle_seconds") or None
    now = time.time()
    _write(
        notebook.id,
        {
            "state": READY,
            "ready_at": now,
            "touched_at": now,
            "idle_seconds": idle,
            "spark_version": version,
            "error": None,
        },
    )
    redis_connection.setex(key, key_ttl(idle), said["id"])
    return said["id"]


def running(notebook, cell):
    """A code cell has started on this notebook's session."""
    _write(notebook.id, {"state": READY, "running_cell": cell.name, "running_since": time.time()})


def touch(notebook):
    """
    A code cell has ended, however it ended. The executor's idle clock starts
    again now, so this one does too. The state is left as it is: a session
    lost mid-cell and failing to start again has said so already.
    """
    _write(notebook.id, {"running_cell": None, "running_since": None, "touched_at": time.time()})


def ended(notebook_id, reason, error=None, at=None):
    """
    The session has gone. `reason` is one of REASONS; anything else is a
    session that died, which the page shows as failed with `error`.
    """
    at = at or time.time()
    if reason in REASONS:
        fields = {"state": STOPPED, "stopped_reason": reason, "ended_at": at, "error": None, "failed_at": None}
    else:
        fields = {
            "state": FAILED,
            # It was ready and then died: a start that failed is `start()`'s.
            "failed_at": AT_RUN,
            "stopped_reason": None,
            "ended_at": at,
            "error": "The session stopped: {}.".format(error or "the interpreter ended"),
        }
    fields.update({"running_cell": None, "running_since": None})
    _write(notebook_id, fields)


def stop(notebook, reason=STOPPED_BY_HAND):
    """
    End this notebook's sessions, Python and Scala, and say why. True if
    there was one to end.
    """
    from sqldesk.notebooks import interpreter, scala

    had = scala.detach(notebook, reason=reason)
    if interpreter.configured():
        try:
            had = bool(interpreter.Interpreter().detach(notebook, reason=reason)) or had
        except interpreter.NoInterpreter:
            pass
    state = _read(notebook.id).get("state")
    if had or state in (STARTING, READY):
        ended(notebook.id, reason)
    return had


# --- read --------------------------------------------------------------------


def _iso(seconds):
    if seconds is None:
        return None
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def describe(notebook, ask=False):
    """
    The session, as the page shows it. `ask=True` also asks the executor --
    whether a session it was holding is still there, and how much memory it
    has -- which is for the session endpoint, not for every page load.
    """
    record = _read(notebook.id)
    if record.get("compute", "") != _compute_field(notebook) and record.get("state") != STOPPED:
        # Written about the compute this notebook had before -- switching
        # records `stopped`, so this is a record from before that existed.
        record = {}
    if ask and record.get("state") == READY:
        _ask_the_executor(notebook, record)
        record = _read(notebook.id)

    now = time.time()
    state = record.get("state") or NONE
    started_at = _number(record.get("started_at"))
    touched_at = _number(record.get("touched_at"))
    idle = _number(record.get("idle_seconds"))
    running_since = _number(record.get("running_since"))
    ended_at = _number(record.get("ended_at"))
    stopped_reason = record.get("stopped_reason") or None
    error = record.get("error") or None
    # A record from before this field: one that was ever ready died running.
    failed_at = record.get("failed_at") or (AT_RUN if record.get("ready_at") else AT_START)
    running_cell = None
    running_seconds = None
    starting_seconds = None

    if state == STARTING:
        if started_at is None or now - started_at > START_GIVEN_UP:
            state, error, ended_at = FAILED, "The session did not finish starting. Run a cell to try again.", None
            failed_at = AT_START
        else:
            starting_seconds = round(now - started_at, 1)
    elif state == READY:
        if record.get("running_cell") and running_since and now - running_since < RUN_GIVEN_UP:
            state = RUNNING
            running_cell = record["running_cell"]
            running_seconds = round(now - running_since, 1)
        elif idle and touched_at and now - touched_at > idle:
            # The executor has ended it by now, for exactly this reason.
            state, stopped_reason, ended_at = STOPPED, IDLE, touched_at + idle
    if state in (STOPPED, FAILED) and ended_at and now - ended_at > TOMBSTONE_SECONDS:
        state, stopped_reason, error, ended_at = NONE, None, None, None

    chosen = compute.chosen_id(notebook)
    source = None
    try:
        source = compute.source_of(notebook)
    except compute.Unusable as gone:
        if state == NONE:
            state, error, failed_at = FAILED, str(gone), AT_START

    live = state in (STARTING, READY, RUNNING)
    return {
        "state": state,
        "started_at": _iso(started_at) if live else None,
        "starting_seconds": starting_seconds,
        "usual_start_seconds": compute.usual_start(chosen),
        # The Python process's resident memory, as the executor last said
        # (asked by the session endpoint). A cluster's is the cluster's.
        "memory_mb": _number(record.get("memory_mb")) if live and source is None else None,
        "spark_version": (record.get("spark_version") or compute.spark_version(chosen)) if chosen else None,
        "running_cell": running_cell,
        "running_seconds": running_seconds,
        "idle_stop_minutes": _idle_minutes(idle, source),
        "stopped_reason": stopped_reason if state == STOPPED else None,
        "stopped_at": _iso(ended_at) if state == STOPPED else None,
        "error": error if state == FAILED else None,
        "failed_at": failed_at if state == FAILED else None,
        "scala": runs_scala(notebook, source),
    }


def _idle_minutes(idle, source):
    if idle:
        return round(idle / 60.0, 1) if idle % 60 else int(idle // 60)
    if source is not None:
        return compute.idle_minutes(source)
    from sqldesk.notebooks import interpreter

    seconds = interpreter.executor_idle_seconds()
    return int(seconds // 60) if seconds else None


def runs_scala(notebook, source=None):
    """
    Whether Scala cells can run with this notebook's compute: a cluster, of
    Spark 4 or later where its version is known, and an executor with Scala.
    """
    from sqldesk.notebooks import scala

    if source is None:
        try:
            source = compute.source_of(notebook)
        except compute.Unusable:
            return False
    if source is None or not scala.available():
        return False
    found = compute.major(compute.spark_version(source.id))
    return found is None or found >= 4


def _ask_the_executor(notebook, record):
    """
    Whether the sessions this notebook holds are still there, and the Python
    one's memory. What the executor says ended is written down here, with
    why, and the id forgotten.
    """
    from sqldesk.notebooks import interpreter, scala_connect

    if not interpreter.configured():
        return
    try:
        talker = interpreter.Interpreter()
    except interpreter.NoInterpreter:
        return

    held = []
    for key, path in (
        (interpreter.SESSION_KEY.format(notebook.id), "/sessions/{}"),
        (scala_connect.SESSION_KEY.format(notebook.id), "/scala/sessions/{}"),
    ):
        found = _text(redis_connection.get(key))
        if found:
            held.append((key, path.format(found)))
    if not held:
        # Recorded ready, and no id kept: the id outlives the executor's idle
        # time, so the session went idle a while ago.
        ended(notebook.id, IDLE)
        return

    alive = False
    last_end = None
    for key, path in held:
        try:
            answer = talker._call("GET", path, interpreter.CONNECT_TIMEOUT)
        except interpreter.Gone as gone:
            redis_connection.delete(key)
            last_end = gone.ended or {"reason": IDLE}
            continue
        except interpreter.NoInterpreter:
            # Unreachable is not ended: say what is recorded.
            return
        if answer.status_code != 200:
            return
        alive = True
        said = answer.json() or {}
        if path.startswith("/sessions/") and said.get("memory_mb") is not None:
            _write(notebook.id, {"memory_mb": said["memory_mb"]})
    if not alive and last_end is not None:
        ended(notebook.id, last_end.get("reason"), last_end.get("error"), last_end.get("at"))
