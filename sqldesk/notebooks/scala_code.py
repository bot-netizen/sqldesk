"""
What a Scala cell's code and output look like, whoever runs it.

One thing runs a Scala cell: the executor's Scala interpreter, holding a
Spark Connect session on the notebook's cluster (`scala_connect`). Kept apart
from it because this is the half that needs no executor -- the code that sends
a cell its inputs, and the reading of what comes back -- and is tested on its
own.
"""

import json
import re

#: The marks a cell's result is printed between, so it can be read back out
#: of whatever else the cell printed.
SCHEMA_MARK = "<<SQLDESK-SCHEMA>>"
ROW_MARK = "<<SQLDESK-ROW>>"

#: How a Scala interpreter reports a value it bound, for the last line that is
#: a DataFrame. Scala 2.13, which the Spark Connect interpreter is, says `val
#: top: org.apache.spark.sql.DataFrame = [k: string]`; Scala 2.12's REPL left
#: the `val` off, and both are read.
BOUND_FRAME = re.compile(
    r"^(?:(?:lazy\s+)?va[lr]\s+)?(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*"
    r"org\.apache\.spark\.sql\.(?:connect\.|classic\.)?(?:DataFrame|Dataset\[[^\n=]+\])\s*=",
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
    """Scala cells have nowhere to run here, or it cannot be reached. Carries the sentence."""


class Gone(Exception):
    """The session this notebook was using no longer exists."""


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
        # From an empty list rather than an empty RDD: Spark Connect has no
        # SparkContext, and this is the form both kinds of session accept.
        return (
            "import org.apache.spark.sql.types._\n"
            "val {name} = spark.createDataFrame(java.util.Collections.emptyList[org.apache.spark.sql.Row](), "
            "StructType(Seq({schema})))"
        ).format(name=name, schema=schema)
    # Not one literal per row: a Seq literal is one method in the class the
    # interpreter compiles, and the JVM refuses a method over 64 KB -- about
    # 8,000 rows. Nor one literal for everything: a string constant is capped
    # at 65,535 bytes. So the lines, joined, cut into literals under that cap,
    # and put back together over there.
    body = ",\n  ".join(scala_string(piece) for piece in _pieces("\n".join(lines)))
    return (
        'val {name} = spark.read.json(spark.createDataset(Seq(\n  {body}\n).mkString.split("\\n").toSeq)'
        "(org.apache.spark.sql.Encoders.STRING))"
    ).format(name=name, body=body)


#: Characters per string literal. A class file holds a constant in at most
#: 65,535 bytes of modified UTF-8, where one character can take six.
PIECE_CHARACTERS = 10000


def _pieces(text):
    """`text` in pieces small enough to be string constants, in order."""
    return [text[at : at + PIECE_CHARACTERS] for at in range(0, len(text), PIECE_CHARACTERS)] or [""]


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
