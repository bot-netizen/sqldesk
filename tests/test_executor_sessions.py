"""
The executor's sessions as a notebook's compute: each on its own cluster, each
with its own idle time, and each remembered for a while after it ends.

**The cluster is the notebook's, given per session.** There is no
install-wide Spark any more: a notebook on Local Python gets no `spark`, and
one on a Spark Connect data source gets that data source's address, token, TLS
and Spark settings, sent when its session starts.

**A session that ended says why.** The page says "after 30 min idle" to
somebody who comes back from lunch, and only the executor knows a session was
reaped -- so it keeps a tombstone.

There is no pyspark in this image, and no JVM: the Python side is tested
around the client (refused without one, failing at start when it cannot
connect, never echoing the token), and the Scala side against the stand-in JVM
in test_executor.py.
"""

import time
from unittest import mock

from tests.test_executor import ExecutorTestCase, ScalaTestCase


class TestAScalaSessionOnItsCluster(ScalaTestCase):
    SPARK = {"remote": "sc://cluster:15002", "token": "s3cret", "use_tls": True, "conf": {}}

    def test_the_jvm_is_given_the_clusters_connection_string(self):
        session = self.session(spark=self.SPARK)

        said = self.running(session, "remote")

        self.assertEqual("val r: String = sc://cluster:15002/;use_ssl=true;token=s3cret", said["printed"])

    def test_its_version_is_asked_once_it_has_started(self):
        self.assertEqual("4.0.1", self.session(spark=self.SPARK).spark_version)

    def test_the_data_sources_spark_settings_are_set_before_any_cell(self):
        session = self.session(spark=dict(self.SPARK, conf={"spark.sql.shuffle.partitions": "64"}))

        history = self.running(session, "history")["printed"].splitlines()

        self.assertEqual('spark.conf.set("spark.sql.shuffle.partitions", "64")', history[0])

    def test_a_setting_the_cluster_refuses_stops_it_starting_and_is_named(self):
        with self.assertRaises(RuntimeError) as raised:
            self.session(spark=dict(self.SPARK, conf={"spark.static": "x"}))

        self.assertIn("spark.static", str(raised.exception))


class TestSessionsOnACluster(ExecutorTestCase):
    SPARK = {"remote": "sc://cluster:15002", "token": "s3cret", "use_tls": False, "conf": {}}

    def test_without_a_spark_client_the_session_is_refused_with_what_to_run(self):
        with mock.patch.object(self.service.spark, "has_client", return_value=False):
            answer = self.client.post("/sessions", json={"spark": self.SPARK}, headers=self.headers)

        self.assertEqual(501, answer.status_code)
        self.assertIn("WITH_SPARK", answer.get_json()["message"])

    def test_an_address_that_is_not_spark_connect_is_refused(self):
        answer = self.client.post(
            "/sessions", json={"spark": dict(self.SPARK, remote="http://x")}, headers=self.headers
        )

        self.assertEqual(400, answer.status_code)

    def test_a_cluster_it_cannot_connect_to_fails_the_start_naming_the_address_not_the_token(self):
        """
        The child really starts and really tries: with no pyspark here the
        connect fails at once, which is the path a refused connection takes.
        """
        with mock.patch.object(self.service.spark, "has_client", return_value=True):
            answer = self.client.post("/sessions", json={"spark": self.SPARK}, headers=self.headers)

        self.assertEqual(502, answer.status_code, answer.get_data(as_text=True))
        said = answer.get_json()["message"]
        self.assertIn("sc://cluster:15002", said)
        self.assertNotIn("s3cret", said)
        self.assertEqual({}, self.service._sessions, "a session that never connected was kept")

    def test_on_local_python_a_cell_has_no_spark(self):
        self.start()

        self.assertIn("NameError", self.cell("spark")["error"])


class TestWhatASessionSaysAboutItself(ExecutorTestCase):
    def test_a_live_one_says_it_is_ready_and_how_big_it_is(self):
        self.start()

        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        self.assertEqual(200, answer.status_code)
        said = answer.get_json()
        self.assertEqual("ready", said["state"])
        self.assertGreater(said["memory_mb"], 10, "a Python process is tens of megabytes resident")
        self.assertEqual(self.service.IDLE_SECONDS, said["idle_seconds"])

    def test_one_given_its_own_idle_time_is_ended_after_it_and_says_so_afterwards(self):
        made = self.client.post("/sessions", json={"idle_seconds": 1}, headers=self.headers)
        session_id = made.get_json()["id"]
        time.sleep(1.5)

        answer = self.client.get("/sessions/{}".format(session_id), headers=self.headers)

        self.assertEqual(404, answer.status_code)
        self.assertEqual("idle", answer.get_json()["ended"]["reason"])

    def test_the_idle_clock_starts_when_a_cell_ends_not_when_it_began(self):
        made = self.client.post("/sessions", json={"idle_seconds": 2}, headers=self.headers)
        self.session_id = made.get_json()["id"]

        self.assertTrue(self.cell("import time; time.sleep(3)")["ok"])
        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        self.assertEqual(200, answer.status_code, "a session was reaped as idle right after a long cell")

    def test_ending_one_remembers_why(self):
        self.start()

        self.client.delete("/sessions/{}?reason=switched".format(self.session_id), headers=self.headers)
        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        self.assertEqual("switched", answer.get_json()["ended"]["reason"])

    def test_a_reason_it_does_not_know_is_just_stopped(self):
        self.start()

        self.client.delete("/sessions/{}?reason=whatever".format(self.session_id), headers=self.headers)
        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        self.assertEqual("stopped", answer.get_json()["ended"]["reason"])

    def test_one_that_died_says_how(self):
        self.start()
        self.cell("import os; os._exit(1)")

        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        ended = answer.get_json()["ended"]
        self.assertEqual("died", ended["reason"])
        self.assertIn("stopped", ended["error"])

    def test_old_tombstones_are_forgotten(self):
        self.start()
        self.client.delete("/sessions/{}".format(self.session_id), headers=self.headers)
        self.service._ended[self.session_id]["at"] -= self.service.TOMBSTONE_SECONDS + 1

        answer = self.client.get("/sessions/{}".format(self.session_id), headers=self.headers)

        self.assertNotIn("ended", answer.get_json())

    def test_one_never_heard_of_is_a_plain_404(self):
        answer = self.client.get("/sessions/{}".format("0" * 32), headers=self.headers)

        self.assertEqual(404, answer.status_code)
        self.assertNotIn("ended", answer.get_json())


class TestTestingAConnection(ExecutorTestCase):
    SPARK = {"remote": "sc://cluster:15002", "token": "s3cret", "use_tls": False, "conf": {}}

    def ask(self, spark=None):
        return self.client.post("/spark/test", json={"spark": spark or self.SPARK}, headers=self.headers)

    def test_it_needs_the_token_like_everything_else(self):
        self.assertEqual(401, self.client.post("/spark/test", json={"spark": self.SPARK}).status_code)

    def test_without_a_spark_client_it_says_what_to_run(self):
        with mock.patch.object(self.service.spark, "has_client", return_value=False):
            said = self.ask().get_json()

        self.assertFalse(said["ok"])
        self.assertIn("WITH_SPARK", said["message"])
        self.assertEqual([{"ok": False, "text": said["message"]}], said["checks"])

    def test_it_runs_in_a_process_of_its_own_and_reports_what_failed(self):
        with mock.patch.object(self.service.spark, "has_client", return_value=True):
            said = self.ask().get_json()

        self.assertFalse(said["ok"])
        self.assertIn("sc://cluster:15002", said["message"])
        self.assertNotIn("s3cret", str(said))

    def test_a_cluster_that_never_answers_is_given_up_on(self):
        with mock.patch.object(self.service.spark, "has_client", return_value=True), mock.patch.object(
            self.service, "_in_a_child", return_value=None
        ):
            said = self.ask().get_json()

        self.assertFalse(said["ok"])
        self.assertIn("did not answer within", said["message"])

    def test_the_child_is_killed_when_it_says_nothing_in_time(self):
        import runner

        started = time.monotonic()
        # `serve` waits for a request that never comes: a cluster that does not answer.
        self.assertIsNone(self.service._in_a_child(runner.serve, ({},), 1))
        self.assertLess(time.monotonic() - started, 10)


class TestScalaNeedsACluster(ExecutorTestCase):
    def test_a_scala_session_without_one_is_refused(self):
        import scala_session

        with mock.patch.object(scala_session, "configured", return_value=True):
            answer = self.client.post("/scala/sessions", json={}, headers=self.headers)

        self.assertEqual(400, answer.status_code)
        self.assertIn("Spark cluster", answer.get_json()["message"])
