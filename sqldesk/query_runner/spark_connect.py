"""
A Spark cluster, as the place a notebook's code runs -- never as a place a
query goes.

Design §4.7 decided that a cluster is a `DataSource` with a flag rather than a
model of its own, for what that buys without writing it again: encrypted
configuration, group permissions, Test connection and a settings page. The
cost is that everything which runs queries has to leave it alone, and
`compute_only` is how it is told to: the query editor and SQL cells do not
offer it, a saved query cannot be put on it, MCP does not list it, and it gets
no query pool. A notebook chooses it as its compute (`notebook.options
["compute"]`), and then Python cells there get `spark` and Scala cells run.

**Test connection goes through the executor**, because that is the network
path that matters. SQLDesk's own pods never talk to the cluster -- the
executor does, from behind `notebooks.spark.egress` -- so a test made from the
web server would pass on a network where no cell could ever run, and say
nothing about the one check that most often fails: the Spark in SQLDesk's
interpreter being a different version from the cluster's.

**Storage is the cluster's business.** S3, Ceph, HDFS and Hive are read in
code, on the cluster, with the credentials the cluster already has. Nothing
here stores a storage key, and Test connection does not try to reach storage:
what a cluster can read is its own setup.
"""

import logging

from sqldesk.query_runner import BaseQueryRunner, register

logger = logging.getLogger(__name__)

TYPE = "spark_connect"

#: How long a session with nothing run in it is kept. It holds the cluster's
#: executors, which is the reason to give them back; one default, changed on
#: the data source.
DEFAULT_IDLE_MINUTES = 30

#: Seconds Test connection waits for the executor's answer. The executor
#: gives up on the cluster before this (EXECUTOR_SPARK_TEST_SECONDS), so it is
#: the one that says why.
TEST_TIMEOUT = 60

#: What a cell is told when somebody points a query at one of these. Written
#: once, because the query path and MCP both say it.
NOT_FOR_QUERIES = (
    "{name} is a Spark cluster for notebooks: choose it as a notebook's compute, at the top of the notebook. "
    "It does not run queries."
)


def url_problem(url):
    """Why this Spark Connect address will not do, or None."""
    url = (url or "").strip()
    if not url:
        return "A Spark Connect address is needed, e.g. sc://spark-connect:15002."
    if not url.startswith("sc://"):
        return "A Spark Connect address starts with sc://, e.g. sc://spark-connect:15002."
    if len(url) <= len("sc://"):
        return "That Spark Connect address has no host in it, e.g. sc://spark-connect:15002."
    return None


def parse_conf(text):
    """
    `(settings, problem)` from the one-per-line `key=value` text.

    Blank lines and `#` comments are allowed, because a list of Spark settings
    is the kind of thing people annotate. A line with no `=` is a problem said
    with its line number, rather than a setting silently dropped.
    """
    found = {}
    for number, raw in enumerate((text or "").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        key, equals, value = line.partition("=")
        key = key.strip()
        if not equals or not key:
            return {}, "Spark settings are one key=value per line; line {} is not: {}".format(number, line[:80])
        found[key] = value.strip()
    return found, None


def idle_minutes(options):
    """The data source's idle stop, in minutes: a positive whole number."""
    try:
        minutes = int(float((options or {}).get("idle_minutes") or DEFAULT_IDLE_MINUTES))
    except (TypeError, ValueError):
        return DEFAULT_IDLE_MINUTES
    return minutes if minutes > 0 else DEFAULT_IDLE_MINUTES


def uses_tls(options):
    """On unless switched off: an absent value is the default, which is on."""
    value = (options or {}).get("use_tls")
    return True if value is None else bool(value)


def options_problem(options):
    """Why these settings cannot be saved, or None. Said on the form."""
    options = options or {}
    problem = url_problem(options.get("url"))
    if problem:
        return problem
    _, problem = parse_conf(options.get("spark_conf"))
    if problem:
        return problem
    raw = options.get("idle_minutes")
    if raw not in (None, ""):
        try:
            if float(raw) <= 0:
                raise ValueError
        except (TypeError, ValueError):
            return "Stop an idle session after a number of minutes, more than none."
    return None


def executor_settings(options):
    """
    What the executor is handed to open a session on this cluster.

    The token goes too: the executor is where the connection is made, and it
    keeps the token only as long as the session it belongs to.
    """
    options = options or {}
    conf, _ = parse_conf(options.get("spark_conf"))
    return {
        "remote": (options.get("url") or "").strip(),
        "token": options.get("token") or None,
        "use_tls": uses_tls(options),
        "conf": conf,
    }


class SparkConnect(BaseQueryRunner):
    should_annotate_query = False
    #: Notebook compute, not a data source queries run on. See the module note.
    compute_only = True

    @classmethod
    def name(cls):
        return "Spark Connect"

    @classmethod
    def type(cls):
        return TYPE

    @classmethod
    def configuration_schema(cls):
        return {
            "type": "object",
            "properties": {
                "url": {"type": "string", "title": "Spark Connect address"},
                "token": {"type": "string", "title": "Token"},
                "idle_minutes": {
                    "type": "number",
                    "title": "Stop an idle session after (minutes)",
                    "default": DEFAULT_IDLE_MINUTES,
                },
                "use_tls": {"type": "boolean", "title": "Use TLS", "default": True},
                # One `key=value` per line. A string, because the form has no
                # other shape for a list somebody types.
                "spark_conf": {"type": "string", "title": "Spark settings for every session"},
            },
            "order": ["url", "token", "idle_minutes", "use_tls", "spark_conf"],
            "required": ["url"],
            "secret": ["token"],
        }

    @classmethod
    def options_problem(cls, options):
        return options_problem(options)

    def run_query(self, query, user):
        return None, NOT_FOR_QUERIES.format(name="This data source")

    def test_connection(self):
        """
        Connect from the executor, and say what was found, check by check.

        Answers rather than raises, unlike other runners: a cluster that is up
        but on the wrong Spark version is not an exception, it is a list with
        one cross in it, and the page shows the list.
        """
        problem = options_problem(self.configuration)
        if problem:
            return _failed(problem)

        # Imported here: the notebooks package reaches models, and models
        # reaches the query runners.
        from sqldesk.notebooks import interpreter

        if not interpreter.configured():
            return _failed(
                "Notebooks' interpreter is not running, and it is what connects to the cluster. "
                "An administrator can turn it on (notebooks.enabled in the chart)."
            )
        try:
            answer = interpreter.Interpreter()._call(
                "POST", "/spark/test", TEST_TIMEOUT, json={"spark": executor_settings(self.configuration)}
            )
        except interpreter.Gone:
            # An executor from before Spark Connect data sources has no such
            # route, and Flask's 404 is all it can say.
            return _failed("SQLDesk's interpreter is older than this SQLDesk. Upgrade the executor image to match.")
        except interpreter.NoInterpreter as e:
            return _failed(str(e))
        if answer.status_code != 200:
            return _failed(interpreter._said(answer, "The interpreter could not test this connection."))

        said = answer.json() or {}
        return {
            "ok": bool(said.get("ok")),
            "message": said.get("message") or ("Connected" if said.get("ok") else "Not connected"),
            "checks": list(said.get("checks") or []),
            "spark_version": said.get("spark_version"),
        }


def _failed(sentence):
    return {"ok": False, "message": sentence, "checks": [{"ok": False, "text": sentence}]}


register(SparkConnect)
