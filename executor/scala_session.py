"""
Scala cells: one JVM per notebook, holding a Spark Connect session.

The JVM is `SqldeskScala` (executor/scala/), the Scala compiler's own
interpreter with `spark` bound to a Connect session -- not Spark's
`spark-shell --remote`, which is an Ammonite REPL that needs a terminal and
fails without one. It speaks a protocol rather than a prompt:

    in:   one line per cell, the code base64-encoded
    out:  "<<SQLDESK-READY>>" once, then "<<SQLDESK-DONE>> <status> <output, base64>"

Only in the image built from Dockerfile.executor-scala, which is Spark's own
image: the Scala, the Connect client and the cluster's protocol are then one
version, chosen once, by the tag it is built from.

**The cluster is the notebook's.** Each session is started with the address,
token and TLS of the Spark Connect data source the notebook chose as its
compute -- in `SPARK_REMOTE`, the one place the driver reads it -- and that
data source's Spark settings are set on it before the first cell.

**What is not limited here, and why.** A Python session's child gets
address-space, CPU and process ceilings (runner.limits). A JVM gets none of
them: it reserves address space it never touches, its compiler and collector
burn CPU of their own, and on Linux every thread counts against RLIMIT_NPROC.
So the ceilings are the heap (`EXECUTOR_SCALA_HEAP`), the container's memory
limit, and the cell deadline -- and the work itself runs on the cluster, which
has ceilings of its own.
"""

import base64
import contextlib
import glob
import json
import logging
import os
import queue
import re
import signal
import subprocess
import tempfile
import threading
import time

import spark as spark_module

logger = logging.getLogger(__name__)

READY = "<<SQLDESK-READY>>"
DONE = "<<SQLDESK-DONE>>"

SPARK_HOME = os.environ.get("SPARK_HOME", "/opt/spark")
#: The compiled driver. Present only in the Scala image.
JAR = os.environ.get("EXECUTOR_SCALA_JAR", "/opt/sqldesk/sqldesk-scala.jar")
#: Per notebook. The compiler and the Connect client want about 200 MB before a
#: cell runs; what a cell builds locally -- a Seq it sends, rows it collects --
#: is the rest.
HEAP = os.environ.get("EXECUTOR_SCALA_HEAP", "512m")
#: A JVM, a compiler, and the first call to the cluster: seconds, not
#: milliseconds -- 4 against a local Connect server, measured.
START_SECONDS = int(os.environ.get("EXECUTOR_SCALA_START_SECONDS", "120"))
#: Spark answers a cancel with a round trip to the cluster, so stop waits
#: longer for a Scala cell than for a Python one before ending the JVM.
STOP_GRACE_SECONDS = float(os.environ.get("EXECUTOR_SCALA_STOP_GRACE_SECONDS", "15"))

#: What the JVM needs opened to it: Arrow, which carries every row the Connect
#: client sends or receives, reads buffer addresses through reflection.
JAVA_OPTIONS = [
    "--add-opens=java.base/java.nio=ALL-UNNAMED",
    "--add-opens=java.base/sun.nio.ch=ALL-UNNAMED",
    "--add-opens=java.base/java.lang=ALL-UNNAMED",
    "--add-opens=java.base/java.util=ALL-UNNAMED",
    "-Dio.netty.tryReflectionSetAccessible=true",
]


def classpath():
    """
    The driver, then the Connect client, then the rest of Spark's jars.

    The client first: it carries its own copy of the SQL API, and the classic
    copy in jars/ must not win.
    """
    client = sorted(glob.glob(os.path.join(SPARK_HOME, "jars", "connect-repl", "spark-connect-client-jvm_*.jar")))
    return ":".join([JAR] + client + [os.path.join(SPARK_HOME, "jars", "*")])


def configured():
    """
    Whether this image can run Scala: the driver is here. Which cluster it
    drives is the notebook's, given to each session as it starts.
    """
    return os.path.exists(JAR)


#: What the interpreter echoes for `spark.version`: `val res0: String = 4.0.1`.
VERSION = re.compile(r"=\s*\"?(\d+\.\d+[^\s\"]*)")


def scala_string(text):
    """`text` as a Scala string literal -- JSON's escaping is Scala's for it."""
    return json.dumps(text, ensure_ascii=False)


def command():
    return (
        ["java", "-Xmx{}".format(HEAP), "-Duser.home={}".format(tempfile.gettempdir())]
        + JAVA_OPTIONS
        + [
            "-cp",
            classpath(),
            "SqldeskScala",
        ]
    )


def what_failed(printed):
    """
    The sentence a failed cell is reported by, from what the interpreter said.

    A compile error is the compiler's own line ("error: not found: value
    foo"); a cell that threw starts with the exception. Both are the first
    thing a person reading the output would point at.
    """
    if "OPERATION_CANCELED" in (printed or ""):
        return "Stopped: the cell was cancelled on the cluster."
    lines = [line.strip() for line in (printed or "").splitlines() if line.strip()]
    errors = [line for line in lines if line.startswith("error:") or ": error:" in line]
    if errors:
        return "; ".join(errors[:3])[:500]
    for line in lines:
        if line[0] not in "^." and not line.startswith("at ") and ("Exception" in line or "Error" in line):
            return line[:500]
    return (lines[-1] if lines else "The cell failed.")[:500]


class ScalaSession:
    """
    One notebook's Scala interpreter. Same contract as `service.Session`: a
    lock per session, a cell at a time, and a stop that cancels the cell
    rather than throwing the notebook away.
    """

    def __init__(self, spark=None, argv=None, env=None, start_seconds=None):
        """
        `spark` is the notebook's cluster, as SQLDesk sends it (see
        executor/spark.py): the JVM connects to it as it starts, and the data
        source's Spark settings are set on the session before it is handed
        over.
        """
        self.id = __import__("uuid").uuid4().hex
        self.lock = threading.Lock()
        self.touched = time.monotonic()
        self.running = False
        self.dead_reason = None
        self.idle_seconds = None
        self.spark_version = None
        self._lines = queue.Queue()
        self._stderr = []
        settings = spark or {}
        environment = dict(os.environ if env is None else env)
        if settings.get("remote"):
            environment["SPARK_REMOTE"] = spark_module.connection_string(settings)
        # The token is this service's, not the cell's. A cell runs in this JVM
        # and can read its environment.
        environment.pop("EXECUTOR_TOKEN", None)
        self.process = subprocess.Popen(
            argv or command(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=environment,
            text=True,
            encoding="utf-8",
            bufsize=1,
            # Its own process group, so a SIGINT meant for it is never also
            # delivered to this service.
            start_new_session=True,
        )
        threading.Thread(target=self._read, args=(self.process.stdout, self._lines), daemon=True).start()
        threading.Thread(target=self._keep_stderr, daemon=True).start()
        first = self._next_line(start_seconds or START_SECONDS)
        if first != READY:
            self.die("the Scala interpreter did not start")
            raise RuntimeError(self._why_it_did_not_start(first))
        self._settle(settings)

    def _settle(self, settings):
        """
        The data source's Spark settings, then the version, before any cell.

        Through the interpreter itself: the JVM already speaks a protocol, and
        a setting the cluster refuses is then refused here, by name, before
        somebody's first cell rather than during it.
        """
        for key, value in (settings.get("conf") or {}).items():
            said = self.run("spark.conf.set({}, {})".format(scala_string(key), scala_string(value)), START_SECONDS)
            if not said["ok"]:
                self.die("a Spark setting was refused")
                raise RuntimeError("The cluster refused the Spark setting {}: {}".format(key, said.get("error")))
        said = self.run("spark.version", START_SECONDS)
        found = VERSION.search(said.get("printed") or "") if said["ok"] else None
        self.spark_version = found.group(1) if found else None

    # -- plumbing ------------------------------------------------------------

    @staticmethod
    def _read(stream, into):
        for line in stream:
            into.put(line.rstrip("\n"))
        into.put(None)

    def _keep_stderr(self):
        # Spark logs here. Kept, last lines only, because it is the only place
        # a session that will not start says why.
        for line in self.process.stderr:
            self._stderr.append(line.rstrip("\n"))
            del self._stderr[:-40]

    def _next_line(self, timeout):
        try:
            return self._lines.get(timeout=timeout)
        except queue.Empty:
            return False

    def _why_it_did_not_start(self, first):
        if first is False:
            return "The Scala interpreter was still starting after {} seconds.".format(START_SECONDS)
        said = [line for line in self._stderr if line.strip() and not line.startswith("\tat ")]
        tail = " ".join(said[-3:]) if said else "it exited without saying why"
        return "The Scala interpreter did not start: {}".format(tail[:600])

    @property
    def alive(self):
        return self.dead_reason is None and self.process.poll() is None

    # -- cells ---------------------------------------------------------------

    def run(self, code, timeout):
        """Run one cell. Returns `{ok, printed, error}`."""
        self.touched = time.monotonic()
        if not self.alive:
            return {"ok": False, "error": self.dead_reason or "the Scala interpreter stopped", "printed": ""}
        try:
            self.process.stdin.write(base64.b64encode(code.encode("utf-8")).decode("ascii") + "\n")
            self.process.stdin.flush()
        except (BrokenPipeError, OSError):
            self.die("the Scala interpreter stopped")
            return {"ok": False, "error": self.dead_reason, "printed": ""}
        line = self._next_line(timeout)
        if line is False:
            self.die("the cell ran for longer than {} seconds and was stopped".format(timeout))
            return {"ok": False, "error": self.dead_reason, "printed": ""}
        if line is None:
            self.die("the Scala interpreter stopped, which usually means it ran out of memory")
            return {"ok": False, "error": self.dead_reason, "printed": ""}
        _, status, output = (line.split(" ", 2) + ["", ""])[:3]
        try:
            printed = base64.b64decode(output).decode("utf-8", "replace")
        except ValueError:
            printed = ""
        if status == "ok":
            return {"ok": True, "printed": printed, "error": None}
        if status == "incomplete":
            return {
                "ok": False,
                "printed": printed,
                "error": "The cell is incomplete -- a bracket, a brace or a quote is not closed.",
            }
        return {"ok": False, "printed": printed, "error": what_failed(printed)}

    def interrupt(self):
        """
        Cancel what this notebook is running on the cluster. The JVM and its
        values stay: SIGINT is `spark.interruptAll()` in there, and the cell
        fails with Spark's cancellation.

        A cell busy in plain Scala -- a loop, not a Spark job -- does not
        notice, and after the grace period the JVM is ended, as a Python cell
        that will not stop is.
        """
        if not self.alive or not self.running:
            # Idle: nothing to cancel, and nothing signalled (bug-108).
            return False
        with contextlib.suppress(ProcessLookupError):
            os.kill(self.process.pid, signal.SIGINT)
        deadline = time.monotonic() + STOP_GRACE_SECONDS
        while time.monotonic() < deadline:
            if not self.running:
                return True
            time.sleep(0.05)
        self.die("the cell would not stop and the Scala interpreter was ended")
        return True

    def die(self, reason):
        if self.dead_reason is None:
            self.dead_reason = reason
        with contextlib.suppress(Exception):
            self.process.kill()

    def close(self):
        """End it politely -- closing stdin lets it release its Connect session -- then for certain."""
        if self.dead_reason is None:
            self.dead_reason = "ended"
            with contextlib.suppress(Exception):
                self.process.stdin.close()
            with contextlib.suppress(Exception):
                self.process.wait(timeout=5)
        with contextlib.suppress(Exception):
            self.process.kill()
