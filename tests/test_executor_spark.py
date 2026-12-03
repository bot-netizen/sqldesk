"""
Spark in the executor: the handle that waits, and the result that is bounded.

pyspark is not installed here -- it belongs to the Spark build of the executor
image, not to SQLDesk's own. So these use a stand-in with the shape Spark's
DataFrame has, and test the two things that are ours rather than Spark's:

**The session opens on first use and not before.** Opening a notebook attaches
nothing (design §4.4), and a Python cell that only reshapes a dataframe should
not pay for a cluster session it never touches.

**A cluster result is bounded on the way back.** A Spark DataFrame is a plan;
making it a cell's handoff means collecting it, and that is the one moment the
cluster's answer has to fit in one container. Over the bound it is refused,
not truncated -- a notebook that quietly showed the first million rows of a
billion would be worse than one that said no.
"""

import os
import sys
import tempfile
import unittest
from unittest import mock

EXECUTOR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "executor")
if EXECUTOR not in sys.path:
    sys.path.insert(0, EXECUTOR)

import spark as spark_module  # noqa: E402


class FakeFrame:
    """A Spark DataFrame's shape: a plan you can limit and collect."""

    def __init__(self, rows):
        self.rows = rows
        self.limited_to = None

    def limit(self, n):
        self.limited_to = n
        return FakeFrame(self.rows[:n])

    def toPandas(self):  # noqa: N802 -- Spark's own spelling
        import pandas

        return pandas.DataFrame({"n": self.rows})


class TestTheHandle(unittest.TestCase):
    def test_nothing_is_opened_until_something_is_asked_of_it(self):
        handle = spark_module.Handle("sc://cluster:15002")

        self.assertFalse(handle.attached)
        self.assertIn("not attached yet", repr(handle))

    def test_the_first_reach_builds_the_session_and_the_second_reuses_it(self):
        handle = spark_module.Handle("sc://cluster:15002")
        built = mock.Mock(range=mock.Mock(return_value="a frame"))

        with mock.patch.object(handle, "session", wraps=lambda: built) as session:
            self.assertEqual("a frame", handle.range(5))
            self.assertEqual("a frame", handle.range(5))

        self.assertEqual(2, session.call_count, "each reach goes through the session")

    def test_it_forwards_whatever_this_version_of_spark_has(self):
        """
        Not a copy of Spark's API: a cell gets whatever the installed version
        offers, and this file does not have to track it.
        """
        handle = spark_module.Handle("sc://cluster:15002")
        handle._built = mock.Mock(something_new_in_spark_5=lambda: "yes")

        self.assertEqual("yes", handle.something_new_in_spark_5())

    def test_stopping_lets_the_session_go(self):
        handle = spark_module.Handle("sc://cluster:15002")
        session = mock.Mock()
        handle._built = session

        handle.stop()

        session.stop.assert_called_once()
        self.assertFalse(handle.attached)

    def test_its_repr_never_shows_the_token(self):
        """A repr is what a cell prints, and the connection string carries the token."""
        handle = spark_module.handle_for({"remote": "sc://cluster:15002", "token": "s3cret", "use_tls": True})

        self.assertNotIn("s3cret", repr(handle))
        self.assertIn("sc://cluster:15002", repr(handle))

    def test_connecting_asks_the_server_its_version_once(self):
        handle = spark_module.Handle("sc://cluster:15002")
        built = FakeSession(version="4.0.1")

        with mock.patch.object(spark_module, "open_session", return_value=built) as opened:
            self.assertEqual("4.0.1", handle.connect())
            handle.range(3)

        opened.assert_called_once()
        self.assertTrue(handle.attached)


class FakeConf:
    def __init__(self, refuse=()):
        self.refuse = refuse
        self.set_to = {}

    def set(self, key, value):
        if key in self.refuse:
            raise Exception("[CANNOT_MODIFY_CONFIG] Cannot modify the value of the Spark config: {}".format(key))
        self.set_to[key] = value


class FakeSession:
    """What a Spark Connect session is to `check`: a version, conf, SQL and stop."""

    def __init__(self, version="4.0.1", refuse=(), sql_error=None):
        self.version = version
        self.conf = FakeConf(refuse)
        self.sql_error = sql_error
        self.stopped = False

    def sql(self, text):
        if self.sql_error:
            raise self.sql_error
        return mock.Mock(collect=lambda: [(1,)])

    def range(self, n):
        return FakeFrame(list(range(n)))

    def stop(self):
        self.stopped = True


class FakeBuilder:
    """`SparkSession.builder`: remembers the connection string, hands back a session or raises."""

    def __init__(self, session=None, error=None):
        self.session = session or FakeSession()
        self.error = error
        self.remotes = []

    def remote(self, connection):
        self.remotes.append(connection)
        return self

    def getOrCreate(self):  # noqa: N802 -- Spark's own spelling
        if self.error:
            raise self.error
        return self.session


class TestTheConnectionString(unittest.TestCase):
    def test_an_address_alone_is_left_alone(self):
        self.assertEqual("sc://c:15002", spark_module.connection_string({"remote": "sc://c:15002"}))

    def test_tls_and_the_token_are_its_parameters(self):
        self.assertEqual(
            "sc://c:15002/;use_ssl=true;token=t",
            spark_module.connection_string({"remote": "sc://c:15002/", "use_tls": True, "token": "t"}),
        )

    def test_parameters_already_in_the_address_are_kept(self):
        self.assertEqual(
            "sc://c:15002/;user_id=me;use_ssl=true",
            spark_module.connection_string({"remote": "sc://c:15002/;user_id=me", "use_tls": True}),
        )

    def test_what_is_shown_has_no_parameters_and_so_no_token(self):
        self.assertEqual("sc://c:15002", spark_module.address("sc://c:15002/;token=s3cret"))

    def test_an_address_that_is_not_spark_connect_is_refused(self):
        self.assertIsNotNone(spark_module.settings_problem({"remote": "http://c:15002"}))
        self.assertIsNotNone(spark_module.settings_problem({"remote": "sc://"}))
        self.assertIsNone(spark_module.settings_problem({"remote": "sc://c:15002"}))


class TestWhatAFailureIsCalled(unittest.TestCase):
    """
    gRPC says a refused connection inside a paragraph about subchannels; the
    page has a chip. These are the facts the chip says, found in the paragraph.
    """

    GRPC_REFUSED = (
        "<_MultiThreadedRendezvous of RPC that terminated with:\n\tstatus = StatusCode.UNAVAILABLE\n\t"
        'details = "failed to connect to all addresses; last error: UNKNOWN: ipv4:10.0.0.9:15002: '
        'Failed to connect to remote host: Connection refused"\n>'
    )

    def said(self, text, token=None):
        return spark_module.said_by(Exception(text), "sc://spark-connect:15002", token)

    def test_a_refused_connection(self):
        self.assertEqual("sc://spark-connect:15002 refused the connection", self.said(self.GRPC_REFUSED))

    def test_a_host_that_does_not_exist(self):
        self.assertIn("no such host", self.said("DNS resolution failed for spark-connect:15002"))

    def test_a_token_the_server_will_not_take(self):
        self.assertIn("did not accept the token", self.said("StatusCode.UNAUTHENTICATED"))

    def test_tls_against_a_server_without_it_says_what_to_switch(self):
        self.assertIn("turn Use TLS off", self.said("SSL handshake failed: WRONG_VERSION_NUMBER"))

    def test_anything_else_keeps_its_first_line_and_never_the_token(self):
        said = self.said("Something odd with token s3cret\nand a second line", token="s3cret")

        self.assertIn("Something odd", said)
        self.assertNotIn("s3cret", said)
        self.assertNotIn("second line", said)


class TestTestConnection(unittest.TestCase):
    """`check`, against a stand-in for Spark Connect's builder."""

    SETTINGS = {"remote": "sc://spark-connect:15002", "token": None, "use_tls": False, "conf": {}}

    def check(self, builder, client="4.0.1", scala_image=True, **settings):
        return spark_module.check(dict(self.SETTINGS, **settings), scala_image, builder=builder, client=client)

    def test_a_matching_cluster_passes_every_line(self):
        answer = self.check(FakeBuilder(FakeSession("4.0.1")))

        self.assertTrue(answer["ok"], answer)
        self.assertEqual("Connected", answer["message"])
        self.assertEqual("4.0.1", answer["spark_version"])
        texts = [one["text"] for one in answer["checks"]]
        self.assertTrue(texts[0].startswith("The server answered in"))
        self.assertEqual("Spark 4.0.1 on the cluster and in SQLDesk's interpreter: they match", texts[1])
        self.assertTrue(texts[2].startswith("Ran SELECT 1 in"))
        self.assertEqual("Scala cells can run (Spark 4 or later)", texts[3])
        self.assertTrue(all(one["ok"] for one in answer["checks"]))

    def test_a_different_release_fails_and_names_both_versions(self):
        answer = self.check(FakeBuilder(FakeSession("3.5.3")), client="4.0.1")

        self.assertFalse(answer["ok"])
        self.assertIn("3.5.3", answer["message"])
        self.assertIn("4.0.1", answer["message"])
        self.assertIn("SPARK_VERSION=3.5.3", answer["message"])

    def test_a_patch_release_apart_is_the_same_release_and_passes(self):
        answer = self.check(FakeBuilder(FakeSession("4.0.0")), client="4.0.1")

        self.assertTrue(answer["ok"], answer)
        self.assertIn("the same 4.0 release", answer["checks"][1]["text"])

    def test_spark_3_is_a_cluster_for_python_and_says_why_not_scala(self):
        answer = self.check(FakeBuilder(FakeSession("3.5.3")), client="3.5.3")

        self.assertTrue(answer["ok"], "a Spark 3 cluster failed the test only because Scala needs 4")
        self.assertFalse(answer["checks"][-1]["ok"])
        self.assertIn("Spark 4 or later", answer["checks"][-1]["text"])

    def test_without_the_scala_image_scala_says_so(self):
        answer = self.check(FakeBuilder(FakeSession("4.0.1")), scala_image=False)

        self.assertTrue(answer["ok"])
        self.assertIn("Dockerfile.executor-scala", answer["checks"][-1]["text"])

    def test_a_cluster_that_refuses_the_connection_is_one_line_saying_so(self):
        builder = FakeBuilder(error=Exception(TestWhatAFailureIsCalled.GRPC_REFUSED))

        answer = self.check(builder)

        self.assertFalse(answer["ok"])
        self.assertEqual("sc://spark-connect:15002 refused the connection", answer["message"])
        self.assertEqual([{"ok": False, "text": answer["message"]}], answer["checks"])

    def test_tls_and_the_token_reach_the_client_and_not_the_answer(self):
        builder = FakeBuilder(error=Exception("bad token s3cret"))

        answer = self.check(builder, token="s3cret", use_tls=True)

        self.assertEqual(["sc://spark-connect:15002/;use_ssl=true;token=s3cret"], builder.remotes)
        self.assertNotIn("s3cret", str(answer))

    def test_its_spark_settings_are_set_and_one_refused_is_named(self):
        session = FakeSession("4.0.1", refuse=("spark.sql.catalogImplementation",))
        conf = {"spark.sql.shuffle.partitions": "64", "spark.sql.catalogImplementation": "hive"}

        answer = self.check(FakeBuilder(session), conf=conf)

        self.assertEqual("64", session.conf.set_to["spark.sql.shuffle.partitions"])
        self.assertFalse(answer["ok"])
        self.assertIn("spark.sql.catalogImplementation", answer["message"])

    def test_settings_that_all_apply_are_a_line_of_their_own(self):
        answer = self.check(FakeBuilder(FakeSession()), conf={"spark.sql.shuffle.partitions": "64"})

        self.assertTrue(answer["ok"])
        self.assertIn("1 Spark setting accepted", [one["text"] for one in answer["checks"]])

    def test_a_failing_select_fails_the_test(self):
        answer = self.check(FakeBuilder(FakeSession(sql_error=Exception("no executors"))))

        self.assertFalse(answer["ok"])
        self.assertIn("SELECT 1 failed", answer["message"])

    def test_the_session_it_opened_is_let_go(self):
        session = FakeSession()

        self.check(FakeBuilder(session))

        self.assertTrue(session.stopped)


class TestOpeningASession(unittest.TestCase):
    def test_each_setting_is_set_and_a_refused_one_is_named(self):
        session = FakeSession(refuse=("spark.static",))

        with self.assertRaises(spark_module.SettingRefused) as caught:
            spark_module.open_session("sc://c:1", {"spark.ok": "1", "spark.static": "x"}, FakeBuilder(session))

        self.assertEqual("1", session.conf.set_to["spark.ok"])
        self.assertIn("spark.static", str(caught.exception))


class TestRecognisingAFrame(unittest.TestCase):
    def test_a_spark_frame_is_recognised_by_what_it_can_do(self):
        self.assertTrue(spark_module.is_a_spark_frame(FakeFrame([1, 2])))

    def test_a_pandas_frame_is_not_mistaken_for_one(self):
        """
        pandas has `toPandas`-adjacent habits and would be collected twice if
        this were sloppy. `iloc` is the tell.
        """
        import pandas

        self.assertFalse(spark_module.is_a_spark_frame(pandas.DataFrame({"a": [1]})))

    def test_an_ordinary_value_is_not(self):
        for value in (None, 42, "a string", [1, 2, 3], {"a": 1}):
            with self.subTest(value=value):
                self.assertFalse(spark_module.is_a_spark_frame(value))


class TestComingHome(unittest.TestCase):
    def test_a_result_within_the_bound_comes_back_whole(self):
        frame = FakeFrame(list(range(10)))

        collected = spark_module.collect(frame, limit=100)

        self.assertEqual(10, len(collected))

    def test_one_more_than_the_limit_is_fetched_so_the_two_cases_differ(self):
        """
        How "exactly the limit" is told from "more than we will carry", without
        counting the whole dataset on the cluster first.
        """
        frame = FakeFrame(list(range(5)))

        spark_module.collect(frame, limit=5)

        self.assertEqual(6, frame.limited_to, "with only `limit` rows asked for, a full result looks like a short one")

    def test_exactly_the_limit_is_allowed(self):
        frame = FakeFrame(list(range(5)))

        self.assertEqual(5, len(spark_module.collect(frame, limit=5)))

    def test_more_than_the_limit_is_refused_with_what_to_do_instead(self):
        frame = FakeFrame(list(range(50)))

        with self.assertRaises(spark_module.TooMuchToCollect) as caught:
            spark_module.collect(frame, limit=5)

        said = str(caught.exception)
        self.assertIn("5", said)
        self.assertIn("Aggregate", said, "a refusal that does not say what to do is a dead end")


class TestWhatACellSees(unittest.TestCase):
    """The namespace, which is where all of this meets somebody's code."""

    def run_cell(self, code, configured):
        import runner

        namespace = {"__name__": "__notebook__", "__builtins__": __builtins__}
        if configured:
            namespace["spark"] = spark_module.handle_for({"remote": "sc://cluster:15002"})
        return runner.run_cell(namespace, code, None)

    def test_on_local_python_spark_is_not_there_at_all(self):
        """
        Absent rather than a handle that fails on every attribute: a NameError
        naming `spark` is clearer than a connection error from a cell that
        should never have had one.
        """
        answer = self.run_cell("spark", configured=False)

        self.assertFalse(answer["ok"])
        self.assertIn("NameError", answer["error"])

    def test_a_failure_keeps_its_traceback_from_the_cell_down(self):
        """
        Which line of the cell failed, and what it called; not the runner's
        own frames, which mean nothing to the person reading it.
        """
        answer = self.run_cell("x = 1\nrows = {}['regoin']", configured=False)

        self.assertFalse(answer["ok"])
        self.assertEqual(answer["error"], "KeyError: 'regoin'")
        trace = answer["traceback"]
        self.assertTrue(trace.startswith("Traceback (most recent call last):"), trace)
        self.assertIn('File "<cell>", line 2', trace)
        self.assertNotIn("runner.py", trace)
        self.assertEqual(trace.strip().splitlines()[-1], "KeyError: 'regoin'")

    def test_a_spark_frame_named_like_the_cell_is_handed_on_and_said_to_be_one(self):
        """Compute.dc.html's `daily`: assigned on the cluster, read below by name."""
        import runner

        namespace = {"__name__": "__notebook__", "__builtins__": __builtins__, "FakeFrame": FakeFrame}
        with tempfile.TemporaryDirectory() as where:
            out = os.path.join(where, "out.parquet")
            answer = runner.run_cell(namespace, "daily = FakeFrame([1, 2, 3])\nprint('three')", out, "daily")

            self.assertTrue(answer["ok"], answer)
            self.assertEqual(out, answer["frame"])
            self.assertTrue(os.path.exists(out))
        self.assertTrue(answer["spark_frame"])
        self.assertEqual("three\n", answer["stdout"])

    def test_without_its_name_the_same_cell_hands_on_nothing(self):
        import runner

        namespace = {"__name__": "__notebook__", "__builtins__": __builtins__, "FakeFrame": FakeFrame}
        with tempfile.TemporaryDirectory() as where:
            answer = runner.run_cell(namespace, "daily = FakeFrame([1])", os.path.join(where, "out.parquet"))

        self.assertIsNone(answer["frame"])
        self.assertFalse(answer["spark_frame"])

    def test_a_syntax_error_has_no_traceback_to_keep(self):
        answer = self.run_cell("SELECT 1", configured=False)

        self.assertFalse(answer["ok"])
        self.assertTrue(answer["error"].startswith("SyntaxError"), answer)

    def test_with_a_cluster_it_is_there_and_still_unopened(self):
        answer = self.run_cell("repr(spark)", configured=True)

        self.assertTrue(answer["ok"], answer)
        self.assertIn("not attached yet", answer["value"])
