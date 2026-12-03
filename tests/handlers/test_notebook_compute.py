"""
A notebook's compute and its session, through the API.

**Compute is chosen per notebook, and the cluster's groups decide who may
use it.** Local Python, or one Spark Connect data source. Every cluster is
listed -- the ones the viewer's groups cannot use as well, marked so -- and
choosing one of those is a 403 with the sentence the page shows.

**Switching stops the session**, and the session says why it stopped.

**Reading the session costs a page load nothing.** The notebook carries it
from Redis; only the session endpoint asks the executor, and what the
executor says ended (idle, died) is written back.

The executor is a stand-in: `Interpreter._call` answers as it would.
"""

import time
from unittest import mock

from sqldesk import models, redis_connection
from sqldesk.models import db
from sqldesk.notebooks import compute, interpreter, sessions
from sqldesk.query_runner import spark_connect
from sqldesk.utils.configuration import ConfigurationContainer
from tests.handlers.test_notebooks import NotebookApiTestCase


def answer(status, body=None):
    found = mock.Mock()
    found.status_code = status
    found.json.return_value = body if body is not None else {}
    return found


class ComputeTestCase(NotebookApiTestCase):
    def setUp(self):
        super().setUp()
        patch = mock.patch("sqldesk.settings.NOTEBOOK_EXECUTOR_URL", "http://executor:5000")
        patch.start()
        self.addCleanup(patch.stop)
        # The executor's remembered ping: Local Python's idle time, no Scala.
        interpreter._remember_cluster({"spark": True, "scala": False, "idle_seconds": 900})

    def a_cluster(self, name="Analytics cluster", group=None, view_only=False, **options):
        settings = {"url": "sc://spark-connect:15002", "use_tls": False}
        settings.update(options)
        source = self.factory.create_data_source(
            name=name,
            type="spark_connect",
            options=ConfigurationContainer(settings, spark_connect.SparkConnect.configuration_schema()),
            group=group or self.factory.default_group,
            view_only=view_only,
        )
        db.session.commit()
        return source

    def on(self, notebook, cluster):
        notebook.options = {"compute": cluster.id}
        db.session.add(notebook)
        db.session.commit()
        return notebook

    def get(self, notebook):
        return self.make_request("get", "/api/notebooks/{}".format(notebook.id), user=self.factory.user)

    def choose(self, notebook, wanted, user=None):
        return self.make_request(
            "post", "/api/notebooks/{}".format(notebook.id), data={"compute": wanted}, user=user or self.factory.user
        )

    def session(self, notebook):
        return self.make_request("get", "/api/notebooks/{}/session".format(notebook.id), user=self.factory.user)

    def a_live_session(self, notebook, idle_seconds=1800):
        """What a worker leaves behind once a session has started on `notebook`'s compute."""
        key = interpreter.SESSION_KEY.format(notebook.id)
        sessions.start(notebook, lambda: {"id": "s-1", "spark_version": None, "idle_seconds": idle_seconds}, key)


class TestTheChoices(ComputeTestCase):
    def test_local_python_then_every_cluster_by_name_with_whether_this_person_may_use_it(self):
        elsewhere = models.Group(name="ETL", org=self.factory.org)
        db.session.add(elsewhere)
        etl = self.a_cluster(name="ETL cluster", group=elsewhere)
        analytics = self.a_cluster(name="Analytics cluster")
        compute.remember_spark_version(analytics.id, "4.0.1")
        compute.remember_start(analytics.id, 40)

        choices = self.get(self.a_notebook()).json["compute_choices"]

        self.assertEqual(
            [
                {
                    "data_source_id": None,
                    "kind": "local",
                    "name": "Local Python",
                    "usable": True,
                    "usual_start_seconds": None,
                },
                {
                    "data_source_id": analytics.id,
                    "kind": "spark",
                    "name": "Analytics cluster",
                    "spark_version": "4.0",
                    "usable": True,
                    "usual_start_seconds": 40.0,
                },
                {
                    "data_source_id": etl.id,
                    "kind": "spark",
                    "name": "ETL cluster",
                    "spark_version": None,
                    "usable": False,
                    "usual_start_seconds": None,
                },
            ],
            choices,
        )

    def test_a_view_only_group_cannot_run_code_on_a_cluster(self):
        self.a_cluster(view_only=True)

        choices = self.get(self.a_notebook()).json["compute_choices"]

        self.assertFalse(choices[1]["usable"])

    def test_a_warehouse_is_not_compute(self):
        warehouse = self.factory.data_source
        db.session.commit()

        choices = self.get(self.a_notebook()).json["compute_choices"]

        self.assertEqual([None], [one["data_source_id"] for one in choices], warehouse.name)


class TestChoosingIt(ComputeTestCase):
    def test_a_cluster_becomes_the_notebooks_compute(self):
        cluster = self.a_cluster()
        compute.remember_spark_version(cluster.id, "4.0.1")
        notebook = self.a_notebook()

        chosen = self.choose(notebook, cluster.id)

        self.assertEqual(200, chosen.status_code, chosen.json)
        self.assertEqual(
            {"data_source_id": cluster.id, "kind": "spark", "name": "Analytics cluster", "spark_version": "4.0"},
            chosen.json["compute"],
        )
        self.assertEqual(cluster.id, models.Notebook.query.get(notebook.id).options["compute"])

    def test_null_is_local_python_again(self):
        notebook = self.on(self.a_notebook(), self.a_cluster())

        chosen = self.choose(notebook, None)

        self.assertEqual("local", chosen.json["compute"]["kind"])
        self.assertNotIn("compute", models.Notebook.query.get(notebook.id).options)

    def test_switching_stops_the_session_and_says_so(self):
        cluster = self.a_cluster()
        notebook = self.a_notebook()
        self.a_live_session(notebook)
        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {"ended": "s-1"})) as call:
            chosen = self.choose(notebook, cluster.id)

        deleted = [one for one in call.call_args_list if one[0][0] == "DELETE"]
        self.assertEqual("/sessions/s-1", deleted[0][0][1])
        self.assertEqual({"reason": "switched"}, deleted[0][1]["params"])
        session = chosen.json["session"]
        self.assertEqual("stopped", session["state"])
        self.assertEqual("switched", session["stopped_reason"])
        self.assertIsNotNone(session["stopped_at"])
        self.assertIsNone(redis_connection.get(interpreter.SESSION_KEY.format(notebook.id)))

    def test_choosing_what_it_already_has_stops_nothing(self):
        cluster = self.a_cluster()
        notebook = self.on(self.a_notebook(), cluster)
        self.a_live_session(notebook)

        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            chosen = self.choose(notebook, cluster.id)

        self.assertEqual("ready", chosen.json["session"]["state"])

    def test_a_data_source_that_is_not_spark_connect_is_a_400(self):
        answered = self.choose(self.a_notebook(), self.factory.data_source.id)

        self.assertEqual(400, answered.status_code)

    def test_one_that_does_not_exist_is_a_400(self):
        self.assertEqual(400, self.choose(self.a_notebook(), 98765).status_code)

    def test_one_your_groups_cannot_use_is_a_403_saying_who_can_help(self):
        elsewhere = models.Group(name="ETL", org=self.factory.org)
        db.session.add(elsewhere)
        cluster = self.a_cluster(group=elsewhere)

        answered = self.choose(self.a_notebook(), cluster.id)

        self.assertEqual(403, answered.status_code)
        self.assertEqual(
            "Your groups can't use this one. An admin can add you on its data source page.", answered.json["message"]
        )

    def test_options_sent_whole_keep_the_compute(self):
        cluster = self.a_cluster()
        notebook = self.on(self.a_notebook(), cluster)

        self.make_request(
            "post",
            "/api/notebooks/{}".format(notebook.id),
            data={"options": {"report": True}},
            user=self.factory.user,
        )

        self.assertEqual({"report": True, "compute": cluster.id}, models.Notebook.query.get(notebook.id).options)


class TestRunningCodeOnACluster(ComputeTestCase):
    def test_a_python_cell_on_a_cluster_your_groups_cannot_use_is_a_403(self):
        elsewhere = models.Group(name="ETL", org=self.factory.org)
        db.session.add(elsewhere)
        notebook = self.on(self.a_notebook(), self.a_cluster(group=elsewhere))
        cell = self.a_cell(notebook, kind=models.NotebookCell.PYTHON, source="spark.range(3).toPandas()")

        with mock.patch("sqldesk.handlers.notebooks.run_cell.delay") as delayed:
            answered = self.make_request(
                "post", "/api/notebooks/{}/cells/{}/run".format(notebook.id, cell.id), data={}, user=self.factory.user
            )

        self.assertEqual(403, answered.status_code)
        self.assertEqual(compute.NOT_YOURS, answered.json["message"])
        delayed.assert_not_called()

    def test_on_a_cluster_a_python_cell_needs_no_cell_above_it(self):
        """It can read the cluster's own tables; on Local Python it cannot query."""
        notebook = self.on(self.a_notebook(), self.a_cluster())
        self.a_cell(notebook, kind=models.NotebookCell.PYTHON, source='spark.table("sales").toPandas()')

        cell = self.get(notebook).json["cells"][0]

        self.assertIsNone(cell["cannot_run"])

    def test_a_deleted_cluster_is_said_on_the_cell(self):
        notebook = self.a_notebook()
        notebook.options = {"compute": 98765}
        db.session.commit()
        self.a_cell(notebook, kind=models.NotebookCell.PYTHON, source="1 + 1")

        opened = self.get(notebook).json

        self.assertEqual("no_compute", opened["cells"][0]["cannot_run_code"])
        self.assertEqual("A deleted cluster", opened["compute"]["name"])
        self.assertEqual("failed", opened["session"]["state"])


class TestTheSession(ComputeTestCase):
    def test_while_it_starts_it_says_for_how_long_and_how_long_it_usually_takes(self):
        cluster = self.a_cluster()
        notebook = self.on(self.a_notebook(), cluster)
        compute.remember_start(cluster.id, 40)
        sessions._write(
            notebook.id, {"state": sessions.STARTING, "compute": cluster.id, "started_at": time.time() - 12}, True
        )

        said = self.get(notebook).json["session"]

        self.assertEqual("starting", said["state"])
        self.assertGreaterEqual(said["starting_seconds"], 12)
        self.assertEqual(40.0, said["usual_start_seconds"])
        self.assertEqual(30, said["idle_stop_minutes"], "a cluster's idle time is its data source's")

    def test_a_start_remembers_how_long_it_took_for_that_compute(self):
        cluster = self.a_cluster()
        notebook = self.on(self.a_notebook(), cluster)

        self.a_live_session(notebook)

        self.assertIsNotNone(compute.usual_start(cluster.id))
        self.assertIsNone(compute.usual_start(None), "remembered against Local Python")

    def test_a_running_cell_is_named_with_how_long_it_has_run(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)
        cell = self.a_cell(notebook, name="daily", kind=models.NotebookCell.PYTHON, source="1 + 1")
        sessions.running(notebook, cell)

        said = self.get(notebook).json["session"]

        self.assertEqual("running", said["state"])
        self.assertEqual("daily", said["running_cell"])
        self.assertIsNotNone(said["running_seconds"])

    def test_idle_is_worked_out_without_asking_the_executor(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook, idle_seconds=1800)
        sessions._write(notebook.id, {"touched_at": time.time() - 1801})

        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=AssertionError("asked")):
            said = self.get(notebook).json["session"]

        self.assertEqual("stopped", said["state"])
        self.assertEqual("idle", said["stopped_reason"])
        self.assertEqual(30, said["idle_stop_minutes"])

    def test_the_endpoint_asks_the_executor_for_the_memory_of_a_local_session(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)

        with mock.patch.object(
            interpreter.Interpreter, "_call", return_value=answer(200, {"state": "ready", "memory_mb": 410})
        ) as call:
            said = self.session(notebook).json

        self.assertEqual(("GET", "/sessions/s-1"), call.call_args[0][:2])
        self.assertEqual("ready", said["state"])
        self.assertEqual(410, said["memory_mb"])

    def test_one_the_executor_ended_as_idle_says_so_from_its_tombstone(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)
        ended = {"reason": "idle", "at": time.time() - 60, "error": None}

        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=interpreter.Gone("gone", ended=ended)):
            said = self.session(notebook).json

        self.assertEqual("stopped", said["state"])
        self.assertEqual("idle", said["stopped_reason"])
        self.assertIsNone(redis_connection.get(interpreter.SESSION_KEY.format(notebook.id)))

    def test_one_that_died_is_failed_with_how(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)
        ended = {"reason": "died", "at": time.time(), "error": "the interpreter stopped, which usually means..."}

        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=interpreter.Gone("gone", ended=ended)):
            said = self.session(notebook).json

        self.assertEqual("failed", said["state"])
        self.assertIn("the interpreter stopped", said["error"])
        self.assertEqual("run", said["failed_at"], "it was ready, then died: Stopped unexpectedly")

    def test_a_start_that_failed_says_it_failed_at_the_start(self):
        notebook = self.a_notebook()

        def refused():
            raise interpreter.NoInterpreter("the cluster refused the connection")

        with self.assertRaises(interpreter.NoInterpreter):
            sessions.start(notebook, refused, interpreter.SESSION_KEY.format(notebook.id))
        said = self.get(notebook).json["session"]

        self.assertEqual("failed", said["state"])
        self.assertEqual("start", said["failed_at"], "Couldn't start")

    def test_a_start_that_was_given_up_failed_at_the_start(self):
        notebook = self.a_notebook()
        sessions._write(
            notebook.id,
            {"state": sessions.STARTING, "compute": "", "started_at": time.time() - sessions.START_GIVEN_UP - 1},
            True,
        )

        said = self.get(notebook).json["session"]

        self.assertEqual("failed", said["state"])
        self.assertEqual("start", said["failed_at"])

    def test_a_deleted_cluster_fails_at_the_start(self):
        notebook = self.a_notebook()
        notebook.options = {"compute": 98765}
        db.session.commit()

        said = self.get(notebook).json["session"]

        self.assertEqual("start", said["failed_at"])

    def test_failed_at_is_null_unless_it_failed(self):
        notebook = self.a_notebook()
        self.assertIsNone(self.get(notebook).json["session"]["failed_at"])

        self.a_live_session(notebook)
        self.assertIsNone(self.get(notebook).json["session"]["failed_at"])

        sessions.ended(notebook.id, sessions.STOPPED_BY_HAND)
        self.assertIsNone(self.get(notebook).json["session"]["failed_at"])

    def test_an_executor_that_does_not_answer_leaves_what_is_recorded(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)

        with mock.patch.object(interpreter.Interpreter, "_call", side_effect=interpreter.NoInterpreter("down")):
            said = self.session(notebook).json

        self.assertEqual("ready", said["state"])

    def test_stop_session_says_stopped(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)

        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {})) as call:
            stopped = self.make_request(
                "delete", "/api/notebooks/{}/session".format(notebook.id), user=self.factory.user
            )

        self.assertTrue(stopped.json["detached"])
        self.assertEqual({"reason": "stopped"}, call.call_args[1]["params"])
        self.assertEqual("stopped", stopped.json["session"]["stopped_reason"])

    def test_archiving_the_notebook_stops_it(self):
        notebook = self.a_notebook()
        self.a_live_session(notebook)

        with mock.patch.object(interpreter.Interpreter, "_call", return_value=answer(200, {})) as call:
            self.make_request("delete", "/api/notebooks/{}".format(notebook.id), user=self.factory.user)

        self.assertIn(("DELETE", "/sessions/s-1"), [one[0][:2] for one in call.call_args_list])

    def test_a_tombstone_is_forgotten_after_a_few_hours(self):
        notebook = self.a_notebook()
        sessions.ended(notebook.id, sessions.STOPPED_BY_HAND, at=time.time() - sessions.TOMBSTONE_SECONDS - 1)

        self.assertEqual("none", self.get(notebook).json["session"]["state"])
