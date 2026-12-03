"""
A Spark Connect data source: notebook compute, never somewhere a query runs.

Two promises worth a test each.

**Nothing that runs queries offers it.** A cluster is a `DataSource` for what
that buys -- encrypted settings, group permissions, Test connection -- and the
price is that every query path has to leave it alone: saving a query on it,
putting it on a SQL cell, MCP and query pools.

**Test connection is the executor's answer, check by check.** The executor is
where cells connect from; a test made anywhere else would pass on a network
where no cell could run. The executor is a stand-in here (`requests` is
patched); what its own checks say is tested in tests/test_executor_spark.py.
"""

from unittest import mock

from sqldesk import models
from sqldesk.models import db
from sqldesk.notebooks import compute
from sqldesk.query_runner import spark_connect
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


def a_cluster(factory, name="Analytics cluster", **options):
    settings = {"url": "sc://spark-connect:15002", "use_tls": False}
    settings.update(options)
    return factory.create_data_source(
        name=name,
        type="spark_connect",
        options=ConfigurationContainer(settings, spark_connect.SparkConnect.configuration_schema()),
    )


class TestItsSettings(BaseTestCase):
    def test_the_fields_come_in_the_order_the_form_shows_them(self):
        schema = spark_connect.SparkConnect.configuration_schema()

        self.assertEqual(["url", "token", "idle_minutes", "use_tls", "spark_conf"], schema["order"])
        self.assertEqual(["url"], schema["required"])
        self.assertEqual(["token"], schema["secret"])
        self.assertEqual(30, schema["properties"]["idle_minutes"]["default"])
        self.assertTrue(schema["properties"]["use_tls"]["default"])

    def test_an_address_that_is_not_spark_connect_says_what_one_looks_like(self):
        for url in ("", "spark-connect:15002", "http://spark-connect:15002", "sc://"):
            with self.subTest(url=url):
                self.assertIn("sc://", spark_connect.options_problem({"url": url}))

        self.assertIsNone(spark_connect.options_problem({"url": "sc://spark-connect:15002"}))

    def test_spark_settings_are_one_per_line_with_comments_and_blanks_allowed(self):
        found, problem = spark_connect.parse_conf(
            "# the cluster's time zone\nspark.sql.session.timeZone=America/Toronto\n\nspark.sql.shuffle.partitions = 64\n"
        )

        self.assertIsNone(problem)
        self.assertEqual(
            {"spark.sql.session.timeZone": "America/Toronto", "spark.sql.shuffle.partitions": "64"}, found
        )

    def test_a_line_that_is_not_a_setting_is_named_by_its_number(self):
        problem = spark_connect.options_problem({"url": "sc://c:15002", "spark_conf": "a=1\nnot a setting"})

        self.assertIn("line 2", problem)

    def test_an_idle_time_of_nothing_is_refused(self):
        self.assertIsNotNone(spark_connect.options_problem({"url": "sc://c:15002", "idle_minutes": 0}))
        self.assertEqual(30, spark_connect.idle_minutes({}))
        self.assertEqual(45, spark_connect.idle_minutes({"idle_minutes": 45}))

    def test_tls_is_on_unless_switched_off(self):
        self.assertTrue(spark_connect.executor_settings({"url": "sc://c:1"})["use_tls"])
        self.assertFalse(spark_connect.executor_settings({"url": "sc://c:1", "use_tls": False})["use_tls"])

    def test_it_runs_no_query(self):
        data, error = spark_connect.SparkConnect({"url": "sc://c:1"}).run_query("SELECT 1", None)

        self.assertIsNone(data)
        self.assertIn("notebook", error)


class _Answer:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body

    def json(self):
        return self._body


class TestTestConnection(BaseTestCase):
    CHECKS = [
        {"ok": True, "text": "The server answered in 0.3 s"},
        {"ok": True, "text": "Spark 4.0.1 on the cluster and in SQLDesk's interpreter: they match"},
        {"ok": True, "text": "Ran SELECT 1 in 1.1 s"},
        {"ok": True, "text": "Scala cells can run (Spark 4 or later)"},
    ]

    def runner(self, **options):
        settings = {"url": "sc://spark-connect:15002", "token": "s3cret", "spark_conf": "spark.a=1"}
        settings.update(options)
        return spark_connect.SparkConnect(settings)

    def test_without_the_executor_it_says_what_connects_to_the_cluster(self):
        with mock.patch("sqldesk.settings.NOTEBOOK_EXECUTOR_URL", ""):
            said = self.runner().test_connection()

        self.assertFalse(said["ok"])
        self.assertIn("interpreter", said["message"])
        self.assertEqual([{"ok": False, "text": said["message"]}], said["checks"])

    def test_it_asks_the_executor_with_everything_a_session_would_be_given(self):
        body = {"ok": True, "message": "Connected", "checks": self.CHECKS, "spark_version": "4.0.1"}
        with mock.patch("sqldesk.settings.NOTEBOOK_EXECUTOR_URL", "http://executor:5000"), mock.patch(
            "requests.request", return_value=_Answer(200, body)
        ) as request:
            said = self.runner().test_connection()

        self.assertEqual(body, said)
        method, url = request.call_args.args
        self.assertEqual(("POST", "http://executor:5000/spark/test"), (method, url))
        self.assertEqual(
            {"remote": "sc://spark-connect:15002", "token": "s3cret", "use_tls": True, "conf": {"spark.a": "1"}},
            request.call_args.kwargs["json"]["spark"],
        )

    def test_an_executor_from_before_this_says_to_upgrade_it(self):
        with mock.patch("sqldesk.settings.NOTEBOOK_EXECUTOR_URL", "http://executor:5000"), mock.patch(
            "requests.request", return_value=_Answer(404, {})
        ):
            said = self.runner().test_connection()

        self.assertFalse(said["ok"])
        self.assertIn("Upgrade the executor", said["message"])

    def test_settings_that_cannot_work_are_said_before_anything_is_asked(self):
        with mock.patch("requests.request") as request:
            said = self.runner(url="http://nope").test_connection()

        self.assertFalse(said["ok"])
        request.assert_not_called()


class _FinishedJob:
    is_finished = True
    is_failed = False

    def __init__(self, result):
        self.result = result


class TestTheDataSourceApi(BaseTestCase):
    def setUp(self):
        super().setUp()
        self.admin = self.factory.create_admin()

    def test_test_connection_answers_with_the_checks(self):
        cluster = a_cluster(self.factory)
        found = {"ok": False, "message": "Spark 3.5.3 ... they differ", "checks": [{"ok": False, "text": "x"}]}
        with mock.patch("sqldesk.handlers.data_sources.test_connection.delay", return_value=_FinishedJob(found)):
            answer = self.make_request("post", "/api/data_sources/{}/test".format(cluster.id), user=self.admin)

        self.assertEqual(
            {"ok": False, "message": "Spark 3.5.3 ... they differ", "checks": [{"ok": False, "text": "x"}]},
            answer.json,
        )

    def test_the_version_it_found_is_remembered_for_the_compute_menu(self):
        cluster = a_cluster(self.factory)
        found = {"ok": True, "message": "Connected", "checks": [], "spark_version": "4.0.1"}
        with mock.patch("sqldesk.handlers.data_sources.test_connection.delay", return_value=_FinishedJob(found)):
            self.make_request("post", "/api/data_sources/{}/test".format(cluster.id), user=self.admin)

        self.assertEqual("4.0.1", compute.spark_version(cluster.id))

    def test_another_kind_of_source_still_answers_as_it_did(self):
        with mock.patch("sqldesk.handlers.data_sources.test_connection.delay", return_value=_FinishedJob(True)):
            answer = self.make_request(
                "post", "/api/data_sources/{}/test".format(self.factory.data_source.id), user=self.admin
            )

        self.assertEqual({"message": "success", "ok": True}, answer.json)

    def test_its_page_says_how_many_notebooks_use_it(self):
        cluster = a_cluster(self.factory)
        other = a_cluster(self.factory, name="ETL cluster")
        for options, archived in (({"compute": cluster.id}, False), ({"compute": cluster.id}, True), ({}, False)):
            db.session.add(
                models.Notebook(org=self.factory.org, user=self.admin, name="n", options=options, is_archived=archived)
            )
        db.session.add(models.Notebook(org=self.factory.org, user=self.admin, name="n", options={"compute": other.id}))
        db.session.commit()

        answer = self.make_request("get", "/api/data_sources/{}".format(cluster.id), user=self.admin)

        self.assertEqual(1, answer.json["used_by_notebooks"], "an archived notebook or another cluster's counted")

    def test_a_warehouse_has_no_such_count(self):
        answer = self.make_request("get", "/api/data_sources/{}".format(self.factory.data_source.id), user=self.admin)

        self.assertNotIn("used_by_notebooks", answer.json)

    def test_the_list_marks_it_as_compute(self):
        warehouse = self.factory.data_source
        a_cluster(self.factory)

        listed = {one["name"]: one for one in self.make_request("get", "/api/data_sources", user=self.admin).json}

        self.assertTrue(listed["Analytics cluster"]["compute_only"])
        self.assertFalse(listed[warehouse.name]["compute_only"])

    def test_an_address_that_is_not_spark_connect_is_refused_with_the_reason(self):
        answer = self.make_request(
            "post",
            "/api/data_sources",
            data={"name": "Bad", "type": "spark_connect", "options": {"url": "spark-connect:15002"}},
            user=self.admin,
        )

        self.assertEqual(400, answer.status_code)
        self.assertIn("sc://", answer.json["message"])

    def test_it_gets_no_query_pool_whatever_new_sources_get(self):
        self.factory.org.set_setting("query_pools_for_new_sources", True)
        db.session.commit()

        made = self.make_request(
            "post",
            "/api/data_sources",
            data={"name": "Cluster", "type": "spark_connect", "options": {"url": "sc://c:15002"}},
            user=self.admin,
        )

        self.assertEqual(200, made.status_code, made.json)
        self.assertNotIn("pool_enabled", models.DataSource.query.get(made.json["id"]).options.to_dict())


class TestNothingThatRunsQueriesOffersIt(BaseTestCase):
    def test_a_query_cannot_be_saved_on_it(self):
        cluster = a_cluster(self.factory)

        answer = self.make_request(
            "post",
            "/api/queries",
            data={"name": "q", "query": "SELECT 1", "data_source_id": cluster.id},
            user=self.factory.create_admin(),
        )

        self.assertEqual(400, answer.status_code)
        self.assertIn("compute", answer.json["message"])

    def test_nor_moved_onto_it(self):
        cluster = a_cluster(self.factory)
        query = self.factory.create_query()

        answer = self.make_request(
            "post",
            "/api/queries/{}".format(query.id),
            data={"data_source_id": cluster.id, "version": query.version},
            user=self.factory.create_admin(),
        )

        self.assertEqual(400, answer.status_code)

    def test_mcp_does_not_list_it(self):
        from sqldesk.mcp import _readable_sources

        warehouse = self.factory.data_source
        cluster = a_cluster(self.factory)

        listed = _readable_sources(self.factory.create_admin(), self.factory.org)

        self.assertNotIn(cluster, listed)
        self.assertIn(warehouse, listed)
