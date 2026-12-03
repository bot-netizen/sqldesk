"""
Scala cells through the executor's Scala interpreter, on Spark Connect.

The executor (Dockerfile.executor-scala) keeps a JVM per notebook: the Scala
compiler's interpreter, with `spark` a Spark Connect session on the cluster.
The Scala is compiled there; what reaches the cluster is the plans its
DataFrames make, and the classes of any lambda or UDF they carry -- so the
cluster runs a Connect server and nothing else of ours.

Which cluster is the notebook's compute: its address, token and settings go
with the request that starts the session. A notebook on Local Python has no
cluster, so no Scala.
"""

import logging

from sqldesk import redis_connection
from sqldesk.notebooks import compute, interpreter, sessions
from sqldesk.notebooks.scala_code import Gone, NoCluster

#: Said to a Scala cell in a notebook whose compute is Local Python.
NEEDS_A_CLUSTER = (
    "Scala cells run on a Spark cluster, and this notebook's compute is Local Python. "
    "Choose a Spark cluster as its compute, at the top of the page."
)

logger = logging.getLogger(__name__)

SESSION_KEY = "notebook:{}:scala"
#: As for a Python session: longer than the executor's idle timeout, so the
#: executor is the one that decides a session is finished.
SESSION_TTL = interpreter.SESSION_TTL

#: A JVM, a compiler and the first call to the cluster. The executor gives up
#: on its own at EXECUTOR_SCALA_START_SECONDS; this is a little longer.
START_TIMEOUT = 150


def configured():
    """
    Whether this install's executor runs Scala -- asked of the executor, and
    remembered with its other answers, so a notebook page load pays nothing.
    """
    if not interpreter.configured():
        return False
    try:
        return interpreter.Interpreter().runs_scala()
    except interpreter.NoInterpreter:
        return False


def answered():
    """
    Whether the executor answered when last asked. False is "we do not know"
    -- it was busy, or down -- which is not the same as "it has no Scala".
    """
    if not interpreter.configured():
        return True
    try:
        return interpreter.Interpreter().capabilities().get("answered", True)
    except interpreter.NoInterpreter:
        return True


class Connect:
    """SQLDesk's side of the executor's Scala sessions."""

    def __init__(self, url=None, token=None):
        try:
            self.executor = interpreter.Interpreter(url, token)
        except interpreter.NoInterpreter as e:
            raise NoCluster(str(e))
        self.timeout = interpreter.RUN_TIMEOUT

    def _call(self, method, path, timeout, **kwargs):
        try:
            return self.executor._call(method, path, timeout, **kwargs)
        except interpreter.Gone:
            raise Gone(path)
        except interpreter.NoInterpreter as e:
            raise NoCluster(str(e))

    # -- sessions ------------------------------------------------------------

    def attached(self, notebook):
        return bool(redis_connection.get(SESSION_KEY.format(notebook.id)))

    def session_for(self, notebook):
        """This notebook's Scala session on its cluster, started if there is none."""
        key = SESSION_KEY.format(notebook.id)
        known = redis_connection.get(key)
        if known:
            redis_connection.expire(key, sessions.key_ttl(sessions.idle_seconds(notebook)))
            return known.decode() if isinstance(known, bytes) else known
        try:
            spec = compute.session_spec(notebook)
        except compute.Unusable as e:
            raise NoCluster(str(e))
        if not spec.get("spark"):
            raise NoCluster(NEEDS_A_CLUSTER)
        return sessions.start(notebook, lambda: self._start(spec), key)

    def _start(self, spec):
        answer = self._call("POST", "/scala/sessions", START_TIMEOUT, json=spec)
        if answer.status_code != 201:
            raise NoCluster(interpreter._said(answer, "The executor could not start a Scala session."))
        return answer.json()

    def detach(self, notebook, reason=None):
        """
        Forget this notebook's session and end its JVM. Its values go with it.
        True if there was one. `reason` as for `Interpreter.detach`.
        """
        key = SESSION_KEY.format(notebook.id)
        known = redis_connection.get(key)
        redis_connection.delete(key)
        if known:
            session_id = known.decode() if isinstance(known, bytes) else known
            try:
                self._call(
                    "DELETE",
                    "/scala/sessions/{}".format(session_id),
                    interpreter.CONNECT_TIMEOUT,
                    params={"reason": reason} if reason else None,
                )
            except (Gone, NoCluster):
                pass
        return bool(known)

    # -- statements ----------------------------------------------------------

    def run(self, session_id, code):
        """Run Scala and wait for it. Returns `{ok, printed, error}`."""
        answer = self._call("POST", "/scala/sessions/{}/run".format(session_id), self.timeout, json={"code": code})
        if answer.status_code == 409:
            return {"ok": False, "error": "This notebook is already running a Scala cell.", "printed": ""}
        if answer.status_code != 200:
            return {"ok": False, "error": interpreter._said(answer, "The Scala cell could not run."), "printed": ""}
        said = answer.json() or {}
        return {"ok": bool(said.get("ok")), "printed": said.get("printed") or "", "error": said.get("error")}

    def stop(self, notebook):
        """
        Cancel what this notebook is running on the cluster. The session and
        its values stay (design §4.6). True if anything was running.
        """
        known = redis_connection.get(SESSION_KEY.format(notebook.id))
        if not known:
            return False
        session_id = known.decode() if isinstance(known, bytes) else known
        try:
            answer = self._call("POST", "/scala/sessions/{}/stop".format(session_id), interpreter.CONNECT_TIMEOUT + 15)
        except (Gone, NoCluster):
            return False
        return bool((answer.json() or {}).get("stopped"))
