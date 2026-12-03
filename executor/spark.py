"""
Spark, when a notebook's compute is a cluster rather than this container.

Spark Connect rather than a submitted job: the cluster runs a Connect server,
this process is a client, and `spark` in a cell is a handle to a session over
there. That keeps the notebook's shape exactly as it is -- a cell runs, its
variables persist, stop still stops -- while the work happens on the cluster.

**Which cluster is the notebook's, not this container's.** A Spark Connect
data source in SQLDesk names it, and a session is opened with its address,
token, TLS and Spark settings (`settings` below). There is no install-wide
cluster: a notebook on Local Python gets no `spark` at all, and two notebooks
can be on two clusters at once.

**A session on a cluster connects when it starts.** Starting is the moment
the page says "Starting · usually about 40 s", and a wrong address fails there
-- where it can say so -- rather than on somebody's first cell.

**A Spark DataFrame is a plan, not rows.** It becomes this cell's handoff by
being collected, which is the one moment the cluster's result has to fit in
this container -- so it is bounded, and a result over the bound is refused
with a sentence rather than silently cut down to size. A notebook that quietly
showed you the first million rows of a billion would be worse than one that
said no.

`settings`, as SQLDesk sends them: `{"remote": "sc://host:15002", "token":
"..." or None, "use_tls": bool, "conf": {"spark.x": "y"}}`.
"""

import logging
import os
import time

logger = logging.getLogger(__name__)

#: Rows a Spark DataFrame may bring back to this container when it becomes a
#: cell's handoff. The whole dataset stays on the cluster; this is the part
#: that crosses, and it is bounded by the memory of one container rather than
#: by the cluster's.
COLLECT_ROWS = int(os.environ.get("EXECUTOR_SPARK_COLLECT_ROWS", "1000000"))

#: The distributions a Spark Connect client comes in: the connect extra of
#: pyspark (Dockerfile.executor), or the pure-Python client (the Scala image).
CLIENTS = ("pyspark", "pyspark-client", "pyspark-connect")


class TooMuchToCollect(Exception):
    """A cluster result too large to bring back. Carries the sentence."""


def client_version():
    """
    The Spark Connect client this image has, as "4.0.1", or None.

    Read from the installed distribution rather than by importing pyspark: a
    health check and a test that never touch the cluster should not pay for
    the import.
    """
    from importlib import metadata

    for name in CLIENTS:
        try:
            return metadata.version(name)
        except metadata.PackageNotFoundError:
            continue
    return None


def has_client():
    return client_version() is not None


NO_CLIENT = (
    "SQLDesk's interpreter has no Spark client, so it cannot reach a cluster. "
    "Run the executor image built with Spark: Dockerfile.executor-scala, or Dockerfile.executor "
    "with --build-arg WITH_SPARK=true, at the cluster's Spark version."
)


def settings_problem(settings):
    """Why these session settings cannot open a session, or None."""
    remote = ((settings or {}).get("remote") or "").strip()
    if not remote.startswith("sc://") or len(remote) <= len("sc://"):
        return "A Spark Connect address starts with sc://, e.g. sc://spark-connect:15002."
    return None


def address(remote):
    """
    The address as it is safe to show: no parameters, so no token.

    `sc://host:15002/;token=...` is a legal way to write one, and whatever
    the address is shown in -- a sentence on a cell, a log line -- is read by
    people who were never given that token.
    """
    return (remote or "").split("/;", 1)[0].rstrip("/")


def connection_string(settings):
    """
    The `sc://` string the Spark Connect client takes: the address with TLS
    and the token added as its parameters.
    """
    remote = (settings.get("remote") or "").strip().rstrip("/")
    extra = []
    if settings.get("use_tls"):
        extra.append("use_ssl=true")
    if settings.get("token"):
        extra.append("token={}".format(settings["token"]))
    if not extra:
        return remote
    return "{}{}{}".format(remote, ";" if "/;" in remote else "/;", ";".join(extra))


def open_session(connection, conf=None, builder=None):
    """
    A Spark Connect session, with the data source's Spark settings set on it.

    Each setting separately, so the one a cluster refuses -- a static setting
    cannot change once the server is up -- is named in the sentence rather than
    lost in a stack trace.
    """
    if builder is None:
        from pyspark.sql import SparkSession

        builder = SparkSession.builder
    session = builder.remote(connection).getOrCreate()
    for key, value in (conf or {}).items():
        try:
            session.conf.set(key, value)
        except Exception as e:
            raise SettingRefused("The cluster refused the Spark setting {}: {}".format(key, _first_line(e)))
    return session


class SettingRefused(Exception):
    """One of the data source's Spark settings was refused. Carries the sentence."""


def said_by(error, shown, token=None):
    """
    What went wrong connecting, as a sentence about the address.

    gRPC reports a refused connection inside a paragraph about rendezvous and
    subchannels. The page says "sc://spark-connect:15002 refused the
    connection" in a chip, so this finds the fact in the paragraph. The token
    is taken out of anything that might have quoted it.
    """
    if isinstance(error, SettingRefused):
        text = str(error)
    else:
        text = str(error) or type(error).__name__
    if token:
        text = text.replace(token, "...")
    if isinstance(error, SettingRefused):
        return text
    lowered = text.lower()
    if "connection refused" in lowered:
        return "{} refused the connection".format(shown)
    if "unauthenticated" in lowered or "permission_denied" in lowered or "invalid token" in lowered:
        return "{} did not accept the token".format(shown)
    if (
        "name or service not known" in lowered
        or "dns resolution failed" in lowered
        or "nodename nor servname" in lowered
        or "could not resolve" in lowered
    ):
        return "{} could not be found: no such host".format(shown)
    if "ssl" in lowered or "handshake" in lowered or "tls" in lowered:
        return "{} did not complete a TLS handshake. If the server does not use TLS, turn Use TLS off.".format(shown)
    if "deadline" in lowered or "timed out" in lowered:
        return "{} did not answer in time".format(shown)
    return "Could not connect to {}: {}".format(shown, _first_line(text))


def _first_line(error):
    lines = [line.strip() for line in str(error).splitlines() if line.strip()]
    return (lines[0] if lines else type(error).__name__)[:300]


class Handle:
    """
    `spark`, as a cell sees it -- the real session, built on first reach.

    Deliberately not a subclass or a copy of anything in pyspark: it forwards
    attribute access and nothing else, so whatever a version of Spark offers is
    what a cell gets, and this file does not have to track it.
    """

    def __init__(self, remote, conf=None, shown=None):
        self._remote = remote
        self._conf = dict(conf or {})
        self._shown = shown or address(remote)
        self._built = None

    def session(self):
        if self._built is None:
            logger.info("opening a Spark Connect session on %s", self._shown)
            self._built = open_session(self._remote, self._conf)
        return self._built

    def connect(self):
        """Open the session now and ask the server its version -- one round trip."""
        return self.session().version

    @property
    def attached(self):
        return self._built is not None

    def stop(self):
        if self._built is not None:
            try:
                self._built.stop()
            finally:
                self._built = None

    def __getattr__(self, name):
        # Only reached for names this object does not have, so the underscored
        # attributes above never come through here and cannot recurse.
        return getattr(self.session(), name)

    def __repr__(self):
        # The address without its parameters: the connection string carries
        # the token, and a repr is what a cell prints.
        return "<spark {} {}>".format(self._shown, "attached" if self.attached else "not attached yet")


def handle_for(settings):
    """`spark` for a session on this cluster."""
    return Handle(connection_string(settings), conf=settings.get("conf"), shown=address(settings.get("remote")))


# -- Test connection ----------------------------------------------------------


def versions_check(cluster, client):
    """
    `(ok, sentence)` comparing the cluster's Spark with this image's client.

    The same release line is enough (4.0.0 against 4.0.1); a different one is
    the mismatch that fails at the first call with a protocol error, so it is
    named here with both versions and what to build.
    """
    if cluster == client:
        return True, "Spark {} on the cluster and in SQLDesk's interpreter: they match".format(cluster)
    if (cluster or "").split(".")[:2] == (client or "").split(".")[:2]:
        return True, "Spark {} on the cluster and {} in SQLDesk's interpreter: the same {} release".format(
            cluster, client, ".".join(cluster.split(".")[:2])
        )
    return False, (
        "Spark {} on the cluster and {} in SQLDesk's interpreter: they differ. Build the executor image at the "
        "cluster's version (--build-arg SPARK_VERSION={})".format(cluster, client, cluster)
    )


def _major(version):
    try:
        return int(str(version).split(".")[0])
    except ValueError:
        return 0


def scala_check(cluster, scala_image):
    if _major(cluster) < 4:
        return False, "Scala cells need Spark 4 or later, and this cluster runs {}. Python cells can use it.".format(
            cluster
        )
    if not scala_image:
        return False, (
            "Scala cells need the executor's Scala image (Dockerfile.executor-scala). Python cells can use "
            "this cluster."
        )
    return True, "Scala cells can run (Spark 4 or later)"


def check(settings, scala_image=False, builder=None, client=None):
    """
    Test connection, from here: what the cluster said, line by line.

    `{"ok", "message", "checks": [{"ok", "text"}], "spark_version"}`. The
    Scala line is information rather than a condition: a Spark 3 cluster is a
    good cluster for Python cells, and failing the test over it would say the
    opposite.
    """
    shown = address(settings.get("remote"))
    token = settings.get("token")
    client = client or client_version()
    started = time.monotonic()
    try:
        session = open_session(connection_string(settings), None, builder)
        version = session.version
    except Exception as e:
        said = said_by(e, shown, token)
        return {"ok": False, "message": said, "checks": [{"ok": False, "text": said}], "spark_version": None}

    checks = [{"ok": True, "text": "The server answered in {:.1f} s".format(time.monotonic() - started)}]
    ok, text = versions_check(version, client)
    checks.append({"ok": ok, "text": text})

    conf = settings.get("conf") or {}
    if conf:
        refused = None
        for key, value in conf.items():
            try:
                session.conf.set(key, value)
            except Exception as e:
                refused = _first_line(str(e).replace(token, "...") if token else e)
                checks.append(
                    {"ok": False, "text": "The cluster refused the Spark setting {}: {}".format(key, refused)}
                )
                break
        if refused is None:
            checks.append(
                {"ok": True, "text": "{} Spark setting{} accepted".format(len(conf), "" if len(conf) == 1 else "s")}
            )

    started = time.monotonic()
    try:
        session.sql("SELECT 1").collect()
        checks.append({"ok": True, "text": "Ran SELECT 1 in {:.1f} s".format(time.monotonic() - started)})
    except Exception as e:
        checks.append({"ok": False, "text": "SELECT 1 failed: {}".format(said_by(e, shown, token))})

    essential = list(checks)
    ok, text = scala_check(version, scala_image)
    checks.append({"ok": ok, "text": text})
    try:
        session.stop()
    except Exception:
        pass

    failed = [one for one in essential if not one["ok"]]
    return {
        "ok": not failed,
        "message": failed[0]["text"] if failed else "Connected",
        "checks": checks,
        "spark_version": version,
    }


def check_in_child(pipe, settings, scala_image):
    """`check`, in a process of its own, answered down the pipe."""
    try:
        pipe.send(check(settings, scala_image))
    except BaseException as e:  # including a KeyboardInterrupt from the parent's kill
        try:
            pipe.send({"ok": False, "message": str(e), "checks": [{"ok": False, "text": str(e)}]})
        except Exception:
            pass


# -- results --------------------------------------------------------------------


def is_a_spark_frame(value):
    """
    Whether this is a Spark DataFrame, without importing pyspark to find out.

    By what it can do rather than what it is: `toPandas` and `limit` together
    are not a combination anything else in a notebook has, and asking this way
    means a container with no pyspark installed answers False instantly rather
    than raising on the import.
    """
    return hasattr(value, "toPandas") and hasattr(value, "limit") and not hasattr(value, "iloc")


def collect(frame, limit=None):
    """
    A Spark DataFrame as pandas, or a refusal saying what to do instead.

    One row over the limit is fetched on purpose: it is how we tell "exactly
    the limit" from "more than we will carry", without counting the whole
    dataset on the cluster first.
    """
    limit = COLLECT_ROWS if limit is None else limit
    collected = frame.limit(limit + 1).toPandas()
    if len(collected) > limit:
        raise TooMuchToCollect(
            "This cell's result has more than {:,} rows, which is the most that can come back from the "
            "cluster. Aggregate or filter it in Spark before returning it.".format(limit)
        )
    return collected
