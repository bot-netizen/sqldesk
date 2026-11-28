"""
Scala cells, on a Spark cluster, through Apache Livy.

Scala only ever runs on a cluster here -- design §4.5: "nobody wants a JVM in
our image" -- so a Scala cell is code handed to the cluster's own interpreter.
Spark Connect, which Python cells use, cannot take source code at all: it is
a protocol for plans, not for Scala. Livy is the REST service that can, and
it is what EMR, YARN and most Kubernetes Spark set-ups already run.

**One Livy session per notebook**, its id in Redis like a Python session's, so
any web or worker process can find it. A session takes as long as Spark takes
to start -- tens of seconds -- so opening a notebook never creates one; the
first Scala cell run does (§4.4).

**What goes in**: the earlier cells a Scala cell names, as DataFrames of the
same name, built on the cluster from their rows -- capped, because they travel
as code. **What comes out**: if the cell's last value is a DataFrame, its rows
(capped likewise), which become this cell's result for later cells to read;
anything else is text.

The worker talks to Livy, never the cluster's data: a Scala cell reads what the
cluster can read, with the cluster's own credentials, which is what a cluster
is for -- and none of SQLDesk's data source credentials go anywhere near it.
"""

import json
import logging
import re
import time

import requests

from sqldesk import redis_connection, settings

logger = logging.getLogger(__name__)

SESSION_KEY = "notebook:{}:livy"
#: A little longer than a Livy session's usual idle timeout, so Livy is the
#: one that decides a session is finished.
SESSION_TTL = 3600

#: The marks a cell's result is printed between, so it can be read back out
#: of whatever else the cell printed.
SCHEMA_MARK = "<<SQLDESK-SCHEMA>>"
ROW_MARK = "<<SQLDESK-ROW>>"

#: `top: org.apache.spark.sql.DataFrame = [k: string, n: bigint]` -- how the
#: Scala interpreter reports a value it bound, for the last line that is one.
BOUND_FRAME = re.compile(
    r"^(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*org\.apache\.spark\.sql\.(?:DataFrame|Dataset\[[^\n=]+\])\s*=",
    re.MULTILINE,
)

#: Spark's types, as SQLDesk names them for a result's columns.
SPARK_TYPES = {
    "long": "integer",
    "integer": "integer",
    "short": "integer",
    "byte": "integer",
    "double": "float",
    "float": "float",
    "boolean": "boolean",
    "date": "date",
    "timestamp": "datetime",
    "timestamp_ntz": "datetime",
}


class NoCluster(Exception):
    """Scala cells are not configured here, or Livy cannot be reached."""


class Gone(Exception):
    """The session this notebook was using no longer exists."""


def configured():
    return bool(settings.NOTEBOOK_LIVY_URL)


def _column_type(spark_type):
    if isinstance(spark_type, str):
        if spark_type.startswith("decimal"):
            return "float"
        return SPARK_TYPES.get(spark_type, "string")
    return "string"


def scala_string(text):
    """
    `text` as a Scala string literal.

    JSON's escaping is Scala's for everything a JSON line contains -- quotes,
    backslashes, control characters -- so the literal is JSON's own, written
    without escaping anything that is not ASCII.
    """
    return json.dumps(text, ensure_ascii=False)


def frame_code(name, columns, rows):
    """
    Scala that makes `name` a DataFrame of these rows, on the cluster.

    From JSON lines, so Spark works out the types the way it would for a file
    -- and so a value with a quote in it is just data.
    """
    names = [column["name"] for column in columns]
    lines = [json.dumps({key: row.get(key) for key in names}, default=str, ensure_ascii=False) for row in rows]
    if not lines:
        # An empty frame still has its columns, all strings.
        schema = ", ".join("StructField({}, StringType)".format(scala_string(n)) for n in names)
        return (
            "import org.apache.spark.sql.types._\n"
            "val {name} = spark.createDataFrame(spark.sparkContext.emptyRDD[org.apache.spark.sql.Row], "
            "StructType(Seq({schema})))"
        ).format(name=name, schema=schema)
    body = ",\n  ".join(scala_string(line) for line in lines)
    return (
        "val {name} = spark.read.json(spark.createDataset(Seq(\n  {body}\n))(org.apache.spark.sql.Encoders.STRING))"
    ).format(name=name, body=body)


def result_code(name, limit):
    """Scala that prints a DataFrame's schema and first rows between the marks."""
    return (
        "{{\n"
        "  val __sqldesk_out = {name}.limit({limit})\n"
        '  println("{schema}" + __sqldesk_out.schema.json)\n'
        '  __sqldesk_out.toJSON.collect().foreach(row => println("{row}" + row))\n'
        "}}"
    ).format(name=name, limit=int(limit), schema=SCHEMA_MARK, row=ROW_MARK)


def last_frame(printed):
    """The name of the last DataFrame the cell's code produced, or None."""
    found = BOUND_FRAME.findall(printed or "")
    return found[-1] if found else None


def read_result(printed):
    """
    `(columns, rows)` from what `result_code` printed, or None if it printed
    no schema -- a cell whose last value was not a DataFrame after all.
    """
    schema = None
    rows = []
    for line in (printed or "").splitlines():
        if line.startswith(SCHEMA_MARK):
            schema = json.loads(line[len(SCHEMA_MARK) :])
        elif line.startswith(ROW_MARK):
            rows.append(json.loads(line[len(ROW_MARK) :]))
    if schema is None:
        return None
    columns = [
        {"name": field["name"], "friendly_name": field["name"], "type": _column_type(field.get("type"))}
        for field in schema.get("fields", [])
    ]
    return columns, rows


class Livy:
    """SQLDesk's side of a Livy server."""

    def __init__(self, url=None, timeout=None):
        self.url = (url or settings.NOTEBOOK_LIVY_URL or "").rstrip("/")
        if not self.url:
            raise NoCluster("Scala cells need a Spark cluster with Livy, and this install has none configured.")
        self.timeout = timeout or settings.NOTEBOOK_LIVY_TIMEOUT
        self.http = requests.Session()
        # Livy asks for this header on every write, against cross-site requests.
        self.http.headers.update({"X-Requested-By": "sqldesk", "Content-Type": "application/json"})
        if settings.NOTEBOOK_LIVY_AUTH:
            user, _, password = settings.NOTEBOOK_LIVY_AUTH.partition(":")
            self.http.auth = (user, password)

    def _call(self, method, path, body=None, timeout=30):
        try:
            answer = self.http.request(
                method, self.url + path, data=json.dumps(body) if body is not None else None, timeout=timeout
            )
        except requests.RequestException as e:
            raise NoCluster("Livy at {} did not answer: {}".format(self.url, e))
        if answer.status_code == 404:
            raise Gone(path)
        if answer.status_code >= 400:
            raise NoCluster("Livy said {}: {}".format(answer.status_code, (answer.text or "")[:300]))
        return answer.json() if answer.text else {}

    # -- sessions ------------------------------------------------------------

    def attached(self, notebook):
        return bool(redis_connection.get(SESSION_KEY.format(notebook.id)))

    def session_for(self, notebook):
        """This notebook's Livy session, started and ready, made if there is none."""
        key = SESSION_KEY.format(notebook.id)
        known = redis_connection.get(key)
        if known:
            session_id = int(known)
            try:
                state = self._call("GET", "/sessions/{}".format(session_id)).get("state")
            except Gone:
                state = None
            if state in ("idle", "busy", "starting"):
                redis_connection.expire(key, SESSION_TTL)
                return self._ready(session_id)
            redis_connection.delete(key)

        made = self._call(
            "POST",
            "/sessions",
            {"kind": "spark", "name": "sqldesk-notebook-{}-{}".format(notebook.id, int(time.time()))},
        )
        session_id = int(made["id"])
        redis_connection.set(key, session_id, ex=SESSION_TTL)
        return self._ready(session_id)

    def _ready(self, session_id):
        """Wait for a session to finish starting -- Spark takes tens of seconds."""
        deadline = time.time() + settings.NOTEBOOK_LIVY_START_TIMEOUT
        while True:
            state = self._call("GET", "/sessions/{}".format(session_id)).get("state")
            if state in ("idle", "busy"):
                return session_id
            if state in ("dead", "error", "killed", "shutting_down", "success"):
                raise NoCluster(
                    "The Spark session ended as it started ({}). The cluster's Livy log says why.".format(state)
                )
            if time.time() > deadline:
                raise NoCluster(
                    "The Spark session was still starting after {} seconds.".format(
                        settings.NOTEBOOK_LIVY_START_TIMEOUT
                    )
                )
            time.sleep(1)

    def detach(self, notebook):
        """Forget this notebook's session, and close it on the cluster."""
        key = SESSION_KEY.format(notebook.id)
        known = redis_connection.get(key)
        redis_connection.delete(key)
        if known:
            try:
                self._call("DELETE", "/sessions/{}".format(int(known)))
            except (Gone, NoCluster):
                pass

    # -- statements ----------------------------------------------------------

    def run(self, session_id, code):
        """
        Run Scala code and wait for it. Returns `{ok, printed, error}`.

        `printed` is the interpreter's own output: what the code printed and
        the values it bound, as a Scala REPL shows them.
        """
        statement = self._call("POST", "/sessions/{}/statements".format(session_id), {"code": code, "kind": "spark"})
        statement_id = statement["id"]
        deadline = time.time() + self.timeout
        while statement.get("state") not in ("available", "error", "cancelled"):
            if time.time() > deadline:
                self.cancel(session_id, statement_id)
                return {"ok": False, "error": "Stopped after {} seconds.".format(self.timeout), "printed": ""}
            time.sleep(0.5)
            statement = self._call("GET", "/sessions/{}/statements/{}".format(session_id, statement_id))
        output = statement.get("output") or {}
        if statement.get("state") == "cancelled":
            return {"ok": False, "error": "Cancelled.", "printed": ""}
        if output.get("status") == "error":
            said = "{}: {}".format(output.get("ename") or "Error", output.get("evalue") or "").strip(": ")
            return {"ok": False, "error": said, "printed": "\n".join(output.get("traceback") or [])}
        data = output.get("data") or {}
        return {"ok": True, "printed": data.get("text/plain") or "", "error": None}

    def stop(self, notebook):
        """
        Cancel whatever is running in this notebook's session. The session and
        its values stay (design §4.6). True if anything was running.
        """
        known = redis_connection.get(SESSION_KEY.format(notebook.id))
        if not known:
            return False
        try:
            listed = self._call("GET", "/sessions/{}/statements".format(int(known)))
        except (Gone, NoCluster):
            return False
        running = [s["id"] for s in listed.get("statements") or [] if s.get("state") in ("waiting", "running")]
        for statement_id in running:
            self.cancel(int(known), statement_id)
        return bool(running)

    def cancel(self, session_id, statement_id):
        try:
            self._call("POST", "/sessions/{}/statements/{}/cancel".format(session_id, statement_id), {})
        except (Gone, NoCluster):
            pass
