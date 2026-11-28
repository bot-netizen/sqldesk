"""
Scala cells through the executor's Scala interpreter, on Spark Connect.

SQLDesk's side only: which of Connect and Livy runs a cell, what is asked of
the executor and how its answers are read, and that knowing whether the
executor has Scala costs a notebook page nothing. The interpreter itself is
tested in tests/test_executor.py, and against a real Connect server on
minikube.
"""
from unittest import mock

from sqldesk import models, redis_connection
from sqldesk.models import db
from sqldesk.notebooks import interpreter, livy, scala, scala_code, scala_connect
from sqldesk.notebooks import run as runner
from tests import BaseTestCase


def answer(status, body=None):
    found = mock.Mock()
    found.status_code = status
    found.json.return_value = body if body is not None else {}
    return found


class Configured:
    """Settings for an install with an executor, Livy, both or neither."""

    def __init__(self, test, executor=False, livy_url=False, scala_on_executor=False):
        values = {
            "NOTEBOOK_EXECUTOR_URL": "http://executor:5000" if executor else "",
            "NOTEBOOK_LIVY_URL": "http://livy:8998" if livy_url else "",
        }
        for name, value in values.items():
            patch = mock.patch("sqldesk.settings.{}".format(name), value)
            patch.start()
            test.addCleanup(patch.stop)
        redis_connection.delete(interpreter.CLUSTER_KEY)
        test.addCleanup(redis_connection.delete, interpreter.CLUSTER_KEY)
        if executor:
            interpreter._remember_cluster({"spark": scala_on_executor, "scala": scala_on_executor})


class TestWhichRunsIt(BaseTestCase):
    def test_the_executors_scala_when_it_has_it(self):
        Configured(self, executor=True, livy_url=True, scala_on_executor=True)
        self.assertIsInstance(scala.talker(), scala_connect.Connect)

    def test_livy_when_the_executor_has_no_scala(self):
        Configured(self, executor=True, livy_url=True, scala_on_executor=False)
        self.assertIsInstance(scala.talker(), livy.Livy)

    def test_livy_alone(self):
        Configured(self, livy_url=True)
        self.assertIsInstance(scala.talker(), livy.Livy)

    def test_neither_says_what_would_do(self):
        Configured(self)
        with self.assertRaises(scala_code.NoCluster) as raised:
            scala.talker()
        self.assertIn("Spark Connect", str(raised.exception))
        self.assertIn("Livy", str(raised.exception))
        self.assertFalse(scala.available())

    def test_a_scala_cell_is_runnable_with_connect_and_no_livy(self):
        Configured(self, executor=True, scala_on_executor=True)
        notebook = models.Notebook(org=self.factory.org, user=self.factory.user, name="Lake")
        cell = models.NotebookCell(notebook=notebook, name="n", source="spark.range(3)", position=0, kind="scala")
        db.session.add_all([notebook, cell])
        db.session.flush()

        self.assertTrue(scala.available())
        self.assertIsNone(runner.what_stops_it(cell))

    def test_knowing_costs_a_page_load_nothing(self):
        """bug-119: the answer is the executor's remembered ping, not a call per page."""
        Configured(self, executor=True, scala_on_executor=True)
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            self.assertTrue(scala.available())
            self.assertTrue(scala.available())


class TestTheRememberedPing(BaseTestCase):
    def setUp(self):
        super().setUp()
        Configured(self, executor=True)
        redis_connection.delete(interpreter.CLUSTER_KEY)

    def test_scala_and_spark_come_from_one_ping(self):
        with mock.patch.object(
            interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True, "scala": True})
        ) as called:
            self.assertTrue(interpreter.Interpreter().runs_scala())
            self.assertTrue(interpreter.Interpreter().reaches_a_cluster())
        self.assertEqual(1, called.call_count)

    def test_an_executor_from_before_scala_has_none(self):
        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True})):
            self.assertFalse(interpreter.Interpreter().runs_scala())
            self.assertTrue(interpreter.Interpreter().reaches_a_cluster())

    def test_what_an_older_release_remembered_is_asked_again(self):
        # 0.8.7 kept "1" or "0" under the same key.
        redis_connection.setex(interpreter.CLUSTER_KEY, 60, "1")
        with mock.patch.object(
            interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True, "scala": True})
        ) as called:
            self.assertTrue(interpreter.Interpreter().runs_scala())
        self.assertEqual(1, called.call_count)


class TestTheTalker(BaseTestCase):
    def setUp(self):
        super().setUp()
        Configured(self, executor=True, scala_on_executor=True)
        self.notebook = models.Notebook(org=self.factory.org, user=self.factory.user, name="Lake")
        db.session.add(self.notebook)
        db.session.flush()
        key = scala_connect.SESSION_KEY.format(self.notebook.id)
        redis_connection.delete(key)
        self.addCleanup(redis_connection.delete, key)

    def calls(self, *answers):
        return mock.patch.object(interpreter.Interpreter, "_call", side_effect=list(answers))

    def test_a_session_is_started_once_and_remembered(self):
        with self.calls(answer(201, {"id": "abc"})) as called:
            self.assertEqual("abc", scala_connect.Connect().session_for(self.notebook))
            self.assertEqual("abc", scala_connect.Connect().session_for(self.notebook))
        self.assertEqual(1, called.call_count)
        self.assertEqual(("POST", "/scala/sessions"), called.call_args[0][:2])
        self.assertTrue(scala_connect.Connect().attached(self.notebook))

    def test_an_executor_that_cannot_start_one_says_why(self):
        with self.calls(answer(502, {"message": "The Scala interpreter did not start: connection refused"})):
            with self.assertRaises(scala_code.NoCluster) as raised:
                scala_connect.Connect().session_for(self.notebook)
        self.assertIn("connection refused", str(raised.exception))

    def test_a_cell_is_sent_as_code_and_its_answer_read(self):
        printed = "val top: org.apache.spark.sql.DataFrame = [id: bigint]\n"
        with self.calls(answer(200, {"ok": True, "printed": printed, "error": None})) as called:
            said = scala_connect.Connect().run("abc", "val top = spark.range(3).toDF")
        self.assertEqual({"ok": True, "printed": printed, "error": None}, said)
        self.assertEqual("/scala/sessions/abc/run", called.call_args[0][1])
        self.assertEqual({"code": "val top = spark.range(3).toDF"}, called.call_args[1]["json"])

    def test_a_failed_cell_carries_the_interpreters_sentence(self):
        failed = {"ok": False, "printed": "error: not found: value nope", "error": "error: not found: value nope"}
        with self.calls(answer(200, failed)):
            said = scala_connect.Connect().run("abc", "nope")
        self.assertFalse(said["ok"])
        self.assertEqual("error: not found: value nope", said["error"])

    def test_a_session_the_executor_lost_is_gone_so_the_cell_starts_another(self):
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=interpreter.Gone("finished")):
            with self.assertRaises(scala_code.Gone):
                scala_connect.Connect().run("abc", "spark.range(1)")

    def test_an_executor_that_is_down_is_no_cluster(self):
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=interpreter.NoInterpreter("down")):
            with self.assertRaises(scala_code.NoCluster):
                scala_connect.Connect().session_for(self.notebook)

    def test_stop_reaches_the_session_and_detach_ends_it(self):
        redis_connection.setex(scala_connect.SESSION_KEY.format(self.notebook.id), 60, "abc")
        with self.calls(answer(200, {"stopped": True, "alive": True}), answer(200, {"ended": "abc"})) as called:
            self.assertTrue(scala.stop(self.notebook))
            scala.detach(self.notebook)
        paths = [each[0][:2] for each in called.call_args_list]
        self.assertEqual([("POST", "/scala/sessions/abc/stop"), ("DELETE", "/scala/sessions/abc")], paths)
        self.assertFalse(scala_connect.Connect().attached(self.notebook))

    def test_stop_with_no_session_asks_nothing(self):
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            self.assertFalse(scala.stop(self.notebook))
