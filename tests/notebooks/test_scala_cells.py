"""
A Scala cell: run on the notebook's Spark cluster, through the executor's
Scala interpreter on Spark Connect -- never in SQLDesk's image.

Driven against a stand-in, because what is checked is SQLDesk's side:
which earlier cells are sent and how, that a DataFrame becomes this cell's
result and anything else is text, that a lost session is started again, and
that a cell says in advance when it cannot run -- including on a notebook
whose compute is Local Python. The Scala itself is checked by shape here and
by a real Spark on minikube.
"""
import json
import shutil
import tempfile
from unittest import mock

from sqldesk import models
from sqldesk.models import db
from sqldesk.notebooks import compute, scala_code
from sqldesk.notebooks import run as runner
from sqldesk.notebooks.store import Store
from sqldesk.query_runner import TYPE_INTEGER, TYPE_STRING, spark_connect
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


def columns(*pairs):
    return [{"name": name, "friendly_name": name, "type": kind} for name, kind in pairs]


class StandIn:
    """A Scala session that records the code it is given and answers in order."""

    def __init__(self, answers=None, gone_first=False):
        self.code = []
        self.answers = list(answers or [{"ok": True, "printed": "res0: Int = 42", "error": None}])
        self.sessions = 0
        self.gone_first = gone_first
        self.detached = 0

    def session_for(self, notebook):
        self.sessions += 1
        return self.sessions

    def detach(self, notebook):
        self.detached += 1

    def run(self, session_id, code):
        if self.gone_first:
            self.gone_first = False
            raise scala_code.Gone("/sessions/1")
        self.code.append(code)
        if code.startswith("val ") and "spark.read.json" in code:
            return {"ok": True, "printed": "", "error": None}
        return self.answers.pop(0) if self.answers else {"ok": True, "printed": "", "error": None}


def literals(code):
    """The string literals a frame's code carries its rows in."""
    body = code.split("Seq(\n  ", 1)[1].split("\n).mkString", 1)[0]
    return body.split(",\n  ")


def sent_back(code):
    """The rows, as the Scala would rebuild them: the pieces joined, split into lines, each read as JSON."""
    text = "".join(json.loads(piece) for piece in literals(code))
    return [json.loads(line) for line in text.split("\n")]


def printed_result(schema_fields, rows):
    lines = [scala_code.SCHEMA_MARK + json.dumps({"type": "struct", "fields": schema_fields})]
    lines += [scala_code.ROW_MARK + json.dumps(row) for row in rows]
    return "\n".join(lines)


class ScalaCellTestCase(BaseTestCase):
    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        for patch in (
            mock.patch("sqldesk.settings.UPLOAD_ROOT", self.root),
            # The executor runs the Scala image: a remembered ping, here.
            mock.patch("sqldesk.notebooks.scala.available", return_value=True),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        # The notebook's compute: a Spark Connect data source its owner's
        # groups may use.
        self.cluster = self.factory.create_data_source(
            name="Analytics cluster",
            type="spark_connect",
            options=ConfigurationContainer(
                {"url": "sc://spark-connect:15002", "use_tls": False},
                spark_connect.SparkConnect.configuration_schema(),
            ),
            group=self.factory.default_group,
        )
        self.notebook = models.Notebook(
            org=self.factory.org, user=self.factory.user, name="Quarter", options={"compute": self.cluster.id}
        )
        db.session.add(self.notebook)
        db.session.flush()

    def cell(self, name, source, position=0, kind=models.NotebookCell.SCALA, data_source=None):
        cell = models.NotebookCell(
            notebook=self.notebook, name=name, source=source, position=position, kind=kind, data_source=data_source
        )
        db.session.add(cell)
        db.session.flush()
        return cell

    def a_sql_cell_that_ran(self, name, rows, position=0):
        cell = self.cell(
            name, "SELECT 1", position=position, kind=models.NotebookCell.SQL, data_source=self.factory.data_source
        )
        store = Store(self.notebook.store_path())
        try:
            store.hand_off(name, columns(("id", TYPE_INTEGER), ("city", TYPE_STRING)), rows)
        finally:
            store.close()
        cell.last_run_at = models.db.func.now()
        cell.options = {"produced": runner.TABLE}
        db.session.add(cell)
        db.session.flush()
        return cell

    def run_cell(self, cell, stand_in):
        return runner.run_scala_cell(cell, self.factory.user, talker_for=lambda: stand_in)


class TestWhatIsSent(ScalaCellTestCase):
    def test_only_the_cells_the_code_names_go_to_the_cluster_as_dataframes(self):
        self.a_sql_cell_that_ran("orders", [{"id": 1, "city": "Toronto"}], position=0)
        self.a_sql_cell_that_ran("refunds", [{"id": 9, "city": "Ottawa"}], position=1)
        cell = self.cell("top", 'orders.groupBy("city").count()', position=2)
        stand_in = StandIn()

        self.run_cell(cell, stand_in)

        sent = [code for code in stand_in.code if "spark.read.json" in code]
        self.assertEqual(1, len(sent))
        self.assertTrue(sent[0].startswith("val orders = spark.read.json("))
        self.assertIn('"{\\"id\\": 1, \\"city\\": \\"Toronto\\"}"', sent[0])
        self.assertEqual('orders.groupBy("city").count()', stand_in.code[-1])

    def test_a_value_with_quotes_and_backslashes_is_just_data(self):
        code = scala_code.frame_code("t", columns(("note", TYPE_STRING)), [{"note": 'say "hi" \\ bye'}])
        # A Scala string literal is JSON's: reading it back gives the JSON line.
        self.assertEqual([{"note": 'say "hi" \\ bye'}], sent_back(code))

    def test_many_rows_go_in_pieces_the_jvm_accepts(self):
        """
        One literal per row is a method over the JVM's 64 KB limit at about
        8,000 rows; one literal for all of them is a constant over 65,535
        bytes. Neither happens, and the rows come back whole and in order.
        """
        rows = [{"id": i, "note": "ünïcode {} \n line".format(i)} for i in range(10000)]
        code = scala_code.frame_code("t", columns(("id", TYPE_INTEGER), ("note", TYPE_STRING)), rows)

        pieces = literals(code)
        self.assertGreater(len(pieces), 1)
        self.assertLess(len(pieces), 200)
        self.assertTrue(all(len(json.loads(piece)) <= scala_code.PIECE_CHARACTERS for piece in pieces))
        self.assertEqual(rows, sent_back(code))

    def test_an_empty_frame_needs_no_spark_context(self):
        # Spark Connect has none; the empty list works on both kinds of session.
        code = scala_code.frame_code("t", columns(("id", TYPE_INTEGER)), [])
        self.assertNotIn("sparkContext", code)
        self.assertIn("java.util.Collections.emptyList[org.apache.spark.sql.Row]()", code)

    def test_an_earlier_cell_too_big_to_send_says_so(self):
        self.a_sql_cell_that_ran("orders", [{"id": i, "city": "x"} for i in range(5)], position=0)
        cell = self.cell("top", "orders.count()", position=1)

        with mock.patch("sqldesk.settings.NOTEBOOK_SCALA_ROWS", 3):
            record = self.run_cell(cell, StandIn())

        self.assertEqual(models.NotebookRun.FAILED, record.state)
        self.assertIn("at most 3", record.error)


class TestWhatComesBack(ScalaCellTestCase):
    def test_a_dataframe_becomes_this_cells_table(self):
        cell = self.cell("top", 'val top = spark.table("sales").groupBy("city").count()')
        stand_in = StandIn(
            answers=[
                {
                    "ok": True,
                    "printed": "top: org.apache.spark.sql.DataFrame = [city: string, count: bigint]",
                    "error": None,
                },
                {
                    "ok": True,
                    "printed": printed_result(
                        [{"name": "city", "type": "string"}, {"name": "count", "type": "long"}],
                        [{"city": "Toronto", "count": 3}],
                    ),
                    "error": None,
                },
            ]
        )

        record = self.run_cell(cell, stand_in)

        self.assertEqual(models.NotebookRun.OK, record.state)
        self.assertIn("val __sqldesk_out = top.limit(", stand_in.code[-1])
        self.assertEqual(runner.TABLE, cell.options["produced"])
        self.assertEqual([{"city": "Toronto", "count": 3}], cell.latest_result.data["rows"])
        self.assertEqual("integer", [c for c in cell.latest_result.data["columns"] if c["name"] == "count"][0]["type"])

    def test_anything_else_is_text(self):
        cell = self.cell("n", "1 + 41")
        record = self.run_cell(cell, StandIn(answers=[{"ok": True, "printed": "res0: Int = 42", "error": None}]))

        self.assertEqual(models.NotebookRun.OK, record.state)
        self.assertEqual(runner.TEXT, cell.options["produced"])
        self.assertEqual([{"output": "res0: Int = 42"}], cell.latest_result.data["rows"])

    def test_a_scala_error_is_the_cells_error(self):
        cell = self.cell("bad", "nope()")
        record = self.run_cell(
            cell, StandIn(answers=[{"ok": False, "printed": "", "error": "error: not found: value nope"}])
        )

        self.assertEqual(models.NotebookRun.FAILED, record.state)
        self.assertIn("not found: value nope", record.error)

    def test_a_lost_session_is_started_again(self):
        cell = self.cell("n", "1 + 41")
        stand_in = StandIn(gone_first=True)

        record = self.run_cell(cell, stand_in)

        self.assertEqual(models.NotebookRun.OK, record.state)
        self.assertEqual(1, stand_in.detached)
        self.assertEqual(2, stand_in.sessions)


class TestWhereTheResultIsKept(ScalaCellTestCase):
    def test_a_notebook_of_scala_alone_files_it_under_its_cluster(self):
        """The cluster's tables are what it read, so the cluster's groups decide who sees it."""
        cell = self.cell("n", 'spark.table("sales").count()')
        self.run_cell(cell, StandIn())

        self.assertEqual(self.cluster.id, cell.latest_result.data_source_id)

    def test_one_that_read_an_earlier_cell_follows_that_cells_lineage(self):
        self.a_sql_cell_that_ran("orders", [{"id": 1, "city": "Toronto"}])
        cell = self.cell("n", "orders.count()", position=1)
        self.run_cell(cell, StandIn())

        self.assertEqual(self.factory.data_source.id, cell.latest_result.data_source_id)


class TestWhenItCannotRun(ScalaCellTestCase):
    def test_without_the_scala_image_it_says_so_before_running(self):
        cell = self.cell("n", "1 + 1")
        with mock.patch("sqldesk.notebooks.scala.available", return_value=False):
            stopped = runner.what_stops_it(cell)

        self.assertEqual(runner.NO_CLUSTER, stopped[0])
        self.assertIn("Dockerfile.executor-scala", stopped[1])

    def test_on_local_python_it_says_to_choose_a_cluster(self):
        self.notebook.options = {}
        cell = self.cell("n", "1 + 1")

        stopped = runner.what_stops_it(cell)

        self.assertEqual(runner.NO_CLUSTER, stopped[0])
        self.assertIn("Choose a Spark cluster as its compute", stopped[1])

    def test_on_a_cluster_older_than_spark_4_it_says_so(self):
        compute.remember_spark_version(self.cluster.id, "3.5.3")
        cell = self.cell("n", "1 + 1")

        stopped = runner.what_stops_it(cell)

        self.assertEqual(runner.NO_CLUSTER, stopped[0])
        self.assertIn("Spark 3.5.3", stopped[1])

    def test_on_a_cluster_since_deleted_it_says_so(self):
        self.notebook.options = {"compute": self.cluster.id + 1000}
        cell = self.cell("n", "1 + 1")

        self.assertEqual(runner.NO_COMPUTE, runner.what_stops_it(cell)[0])

    def test_somebody_whose_groups_cannot_use_the_cluster_is_refused_before_it_starts(self):
        cell = self.cell("n", "1 + 1")
        outsider = self.factory.create_user(group_ids=[])
        stand_in = StandIn()

        with self.assertRaises(runner.CannotRun) as raised:
            runner.run_scala_cell(cell, outsider, talker_for=lambda: stand_in)

        self.assertEqual(compute.NOT_YOURS, str(raised.exception))
        self.assertEqual(0, stand_in.sessions)

    def test_an_empty_cell(self):
        self.assertEqual(runner.EMPTY, runner.what_stops_it(self.cell("n", "  "))[0])

    def test_it_needs_no_cell_above_it(self):
        # It can read the cluster's own tables, unlike a Python cell here.
        self.assertIsNone(runner.what_stops_it(self.cell("n", 'spark.table("sales").count()')))

    def test_a_named_cell_that_never_ran(self):
        self.cell("orders", "SELECT 1", position=0, kind=models.NotebookCell.SQL, data_source=self.factory.data_source)
        cell = self.cell("top", "orders.count()", position=1)
        self.assertEqual(runner.UNRUN_INPUT, runner.what_stops_it(cell)[0])


class TestReadingWhatTheInterpreterPrints(BaseTestCase):
    def test_the_last_dataframe_bound_is_the_result(self):
        printed = (
            "orders: org.apache.spark.sql.DataFrame = [id: bigint]\n"
            "n: Long = 4\n"
            "top: org.apache.spark.sql.Dataset[org.apache.spark.sql.Row] = [city: string]"
        )
        self.assertEqual("top", scala_code.last_frame(printed))
        self.assertIsNone(scala_code.last_frame("res0: Int = 42"))

    def test_scala_2_13_says_val_and_that_is_the_same_frame(self):
        """How the Spark Connect interpreter echoes -- copied from a real run against Spark 4.0.1."""
        printed = (
            "val inputs: org.apache.spark.sql.DataFrame = [a: bigint]\n"
            "class P\n"
            "val ds: org.apache.spark.sql.Dataset[P] = [a: bigint]\n"
            "val res2: String = 0,2,4,6,8"
        )
        self.assertEqual("ds", scala_code.last_frame(printed))
        self.assertIsNone(scala_code.last_frame("val n: Int = 42\nval res1: Long = 3"))

    def test_spark_types_are_named_as_sqldesk_names_them(self):
        found = scala_code.read_result(
            printed_result(
                [
                    {"name": "n", "type": "long"},
                    {"name": "x", "type": "double"},
                    {"name": "d", "type": "decimal(10,2)"},
                    {"name": "when", "type": "timestamp"},
                    {"name": "s", "type": {"type": "array", "elementType": "string"}},
                ],
                [],
            )
        )
        self.assertEqual(["integer", "float", "float", "datetime", "string"], [c["type"] for c in found[0]])

    def test_printing_with_no_schema_is_no_result(self):
        self.assertIsNone(scala_code.read_result("hello"))
