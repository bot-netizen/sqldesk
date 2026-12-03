"""
Scala cells through the executor's Scala interpreter, on the notebook's Spark
Connect data source.

SQLDesk's side only: what is asked of the executor -- the notebook's own
cluster, sent when its session starts -- and how its answers are read, and
that knowing whether the executor has Scala costs a notebook page nothing.
The interpreter itself is tested in tests/test_executor.py and
tests/test_executor_sessions.py, and against a real Connect server on
minikube.
"""
from unittest import mock

from sqldesk import models, redis_connection
from sqldesk.models import db
from sqldesk.notebooks import interpreter, scala, scala_code, scala_connect, sessions
from sqldesk.notebooks import run as runner
from sqldesk.query_runner import spark_connect
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


def answer(status, body=None):
    found = mock.Mock()
    found.status_code = status
    found.json.return_value = body if body is not None else {}
    return found


class Configured:
    """Settings for an install with an executor, with Scala or without, or none."""

    def __init__(self, test, executor=False, scala_on_executor=False):
        patch = mock.patch("sqldesk.settings.NOTEBOOK_EXECUTOR_URL", "http://executor:5000" if executor else "")
        patch.start()
        test.addCleanup(patch.stop)
        redis_connection.delete(interpreter.CLUSTER_KEY)
        test.addCleanup(redis_connection.delete, interpreter.CLUSTER_KEY)
        if executor:
            interpreter._remember_cluster({"spark": scala_on_executor, "scala": scala_on_executor})


def a_cluster(factory, **options):
    settings = {"url": "sc://spark-connect:15002", "token": "s3cret", "use_tls": False, "idle_minutes": 45}
    settings.update(options)
    return factory.create_data_source(
        name="Analytics cluster",
        type="spark_connect",
        options=ConfigurationContainer(settings, spark_connect.SparkConnect.configuration_schema()),
        group=factory.default_group,
    )


class TestWhatRunsIt(BaseTestCase):
    def test_the_executors_scala_when_it_has_it(self):
        Configured(self, executor=True, scala_on_executor=True)
        self.assertIsInstance(scala.talker(), scala_connect.Connect)

    def test_an_executor_without_scala_says_which_image_has_it(self):
        Configured(self, executor=True, scala_on_executor=False)
        with self.assertRaises(scala_code.NoCluster) as raised:
            scala.talker()
        self.assertIn("Dockerfile.executor-scala", str(raised.exception))
        self.assertFalse(scala.available())

    def test_no_executor_is_no_scala(self):
        Configured(self)
        self.assertFalse(scala.available())

    def test_a_scala_cell_is_runnable_on_a_notebook_whose_compute_is_a_cluster(self):
        Configured(self, executor=True, scala_on_executor=True)
        cluster = a_cluster(self.factory)
        notebook = models.Notebook(
            org=self.factory.org, user=self.factory.user, name="Lake", options={"compute": cluster.id}
        )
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

    def test_scala_spark_and_the_idle_time_come_from_one_ping(self):
        with mock.patch.object(
            interpreter.Interpreter,
            "_call",
            return_value=answer(200, {"spark": True, "scala": True, "idle_seconds": 900}),
        ) as called:
            self.assertTrue(interpreter.Interpreter().runs_scala())
            self.assertTrue(interpreter.Interpreter().reaches_a_cluster())
            self.assertEqual(900, interpreter.executor_idle_seconds())
        self.assertEqual(1, called.call_count)

    def test_an_executor_from_before_scala_has_none(self):
        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True})):
            self.assertFalse(interpreter.Interpreter().runs_scala())
            self.assertTrue(interpreter.Interpreter().reaches_a_cluster())

    def test_an_unanswered_ping_is_remembered_only_briefly(self):
        """
        Found on minikube: an executor busy starting a JVM missed one ping,
        and Scala cells were refused for the next five minutes.
        """
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=OSError("timed out")):
            self.assertFalse(interpreter.Interpreter().runs_scala())

        self.assertLessEqual(redis_connection.ttl(interpreter.CLUSTER_KEY), interpreter.UNANSWERED_TTL)

    def test_an_unanswered_ping_is_not_said_to_be_a_missing_image(self):
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=OSError("timed out")):
            self.assertEqual(scala.UNANSWERED, scala.why_not())

    def test_an_executor_that_answered_without_scala_is_said_to_have_none(self):
        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True})):
            self.assertEqual(scala.NO_SCALA, scala.why_not())

    def test_an_executor_with_scala_has_no_reason_not_to(self):
        with mock.patch.object(
            interpreter.Interpreter, "_call", return_value=answer(200, {"spark": True, "scala": True})
        ):
            self.assertIsNone(scala.why_not())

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
        self.cluster = a_cluster(self.factory, spark_conf="spark.sql.shuffle.partitions=64")
        self.notebook = models.Notebook(
            org=self.factory.org, user=self.factory.user, name="Lake", options={"compute": self.cluster.id}
        )
        db.session.add(self.notebook)
        db.session.flush()

    def calls(self, *answers):
        return mock.patch.object(interpreter.Interpreter, "_call", side_effect=list(answers))

    def test_a_session_is_started_on_the_notebooks_cluster_once_and_remembered(self):
        started = answer(201, {"id": "abc", "spark_version": "4.0.1", "idle_seconds": 2700})
        with self.calls(started) as called:
            self.assertEqual("abc", scala_connect.Connect().session_for(self.notebook))
            self.assertEqual("abc", scala_connect.Connect().session_for(self.notebook))
        self.assertEqual(1, called.call_count)
        self.assertEqual(("POST", "/scala/sessions"), called.call_args[0][:2])
        self.assertEqual(
            {
                "spark": {
                    "remote": "sc://spark-connect:15002",
                    "token": "s3cret",
                    "use_tls": False,
                    "conf": {"spark.sql.shuffle.partitions": "64"},
                },
                "idle_seconds": 2700,
            },
            called.call_args[1]["json"],
        )
        self.assertTrue(scala_connect.Connect().attached(self.notebook))
        self.assertEqual(sessions.READY, sessions.describe(self.notebook)["state"])

    def test_on_local_python_there_is_no_cluster_to_start_one_on(self):
        self.notebook.options = {}
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            with self.assertRaises(scala_code.NoCluster) as raised:
                scala_connect.Connect().session_for(self.notebook)
        self.assertIn("Local Python", str(raised.exception))

    def test_an_executor_that_cannot_start_one_says_why_and_the_session_says_failed(self):
        with self.calls(answer(502, {"message": "sc://spark-connect:15002 refused the connection"})):
            with self.assertRaises(scala_code.NoCluster) as raised:
                scala_connect.Connect().session_for(self.notebook)
        self.assertIn("refused the connection", str(raised.exception))
        said = sessions.describe(self.notebook)
        self.assertEqual(sessions.FAILED, said["state"])
        self.assertIn("refused the connection", said["error"])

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

    def test_stop_reaches_the_session_and_detach_ends_it_saying_why(self):
        redis_connection.setex(scala_connect.SESSION_KEY.format(self.notebook.id), 60, "abc")
        with self.calls(answer(200, {"stopped": True, "alive": True}), answer(200, {"ended": "abc"})) as called:
            self.assertTrue(scala.stop(self.notebook))
            self.assertTrue(scala.detach(self.notebook, reason="switched"))
        paths = [each[0][:2] for each in called.call_args_list]
        self.assertEqual([("POST", "/scala/sessions/abc/stop"), ("DELETE", "/scala/sessions/abc")], paths)
        self.assertEqual({"reason": "switched"}, called.call_args_list[1][1]["params"])
        self.assertFalse(scala_connect.Connect().attached(self.notebook))

    def test_stop_with_no_session_asks_nothing(self):
        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            self.assertFalse(scala.stop(self.notebook))
