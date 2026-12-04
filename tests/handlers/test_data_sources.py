from sqldesk.models import DataSource
from tests import BaseTestCase


class TestDataSourceGetSchema(BaseTestCase):
    def test_a_refresh_job_can_be_polled_by_the_person_who_started_it(self):
        # The job carried no owner, and `/api/jobs/<id>` answers only the
        # owner -- so a refresh started but could never be followed, and the
        # schema browser showed nothing until the scheduled refresh ran.
        admin = self.factory.create_admin()
        rv = self.make_request(
            "get", "/api/data_sources/{}/schema?refresh=1".format(self.factory.data_source.id), user=admin
        )

        self.assertEqual(200, rv.status_code)
        self.assertIn("job", rv.json)
        polled = self.make_request("get", "/api/jobs/{}".format(rv.json["job"]["id"]), user=admin)
        self.assertEqual(200, polled.status_code)

    def test_fails_if_user_doesnt_belong_to_org(self):
        other_user = self.factory.create_user(org=self.factory.create_org())
        response = self.make_request(
            "get",
            "/api/data_sources/{}/schema".format(self.factory.data_source.id),
            user=other_user,
        )
        self.assertEqual(response.status_code, 404)

        other_admin = self.factory.create_admin(org=self.factory.create_org())
        response = self.make_request(
            "get",
            "/api/data_sources/{}/schema".format(self.factory.data_source.id),
            user=other_admin,
        )
        self.assertEqual(response.status_code, 404)


class TestDataSourceListGet(BaseTestCase):
    def test_returns_each_data_source_once(self):
        group = self.factory.create_group()
        self.factory.user.group_ids.append(group.id)
        self.factory.data_source.add_group(group)
        self.factory.data_source.add_group(self.factory.org.default_group)
        response = self.make_request("get", "/api/data_sources", user=self.factory.user)

        self.assertEqual(len(response.json), 1)

    def test_returns_data_sources_ordered_by_name(self):
        # By name, ignoring case, which is what the list endpoint does. This
        # used to check the ids came back in order, which held only while the
        # factory's names ("Test 9", "Test 10") had the same number of digits:
        # a run that had made a few more sources first failed it.
        for name in ("Zebra", "apple", "Mango"):
            self.factory.create_data_source(name=name, group=self.factory.org.default_group)
        response = self.make_request("get", "/api/data_sources", user=self.factory.user)
        names = [datasource["name"] for datasource in response.json]
        self.assertEqual(names, sorted(names, key=str.lower))
        self.assertLess(names.index("apple"), names.index("Mango"))
        self.assertLess(names.index("Mango"), names.index("Zebra"))


class DataSourceTypesTest(BaseTestCase):
    def test_returns_data_for_admin(self):
        admin = self.factory.create_admin()
        rv = self.make_request("get", "/api/data_sources/types", user=admin)
        self.assertEqual(rv.status_code, 200)

    def test_returns_403_for_non_admin(self):
        rv = self.make_request("get", "/api/data_sources/types")
        self.assertEqual(rv.status_code, 403)


class TestDataSourceResourceGet(BaseTestCase):
    def setUp(self):
        super(TestDataSourceResourceGet, self).setUp()
        self.path = "/api/data_sources/{}".format(self.factory.data_source.id)

    def test_returns_all_data_for_admins(self):
        admin = self.factory.create_admin()
        rv = self.make_request("get", self.path, user=admin)
        self.assertEqual(rv.status_code, 200)
        self.assertIn("view_only", rv.json)
        self.assertIn("options", rv.json)

    def test_returns_only_view_only_for_users_without_list_permissions(self):
        group = self.factory.create_group(permissions=[])
        data_source = self.factory.create_data_source(group=group, view_only=True)
        user = self.factory.create_user(group_ids=[group.id])

        rv = self.make_request("get", "/api/data_sources/{}".format(data_source.id), user=user)
        self.assertEqual(rv.status_code, 200)
        self.assertEqual(rv.json, {"view_only": True})

    def test_returns_limited_data_for_non_admin_in_the_default_group(self):
        user = self.factory.create_user()
        self.assertTrue(user.has_permission("list_data_sources"))

        rv = self.make_request("get", self.path, user=user)
        self.assertEqual(rv.status_code, 200)
        self.assertNotIn("options", rv.json)
        self.assertIn("view_only", rv.json)

    def test_returns_403_for_non_admin_in_group_without_permission(self):
        group = self.factory.create_group()
        user = self.factory.create_user(group_ids=[group.id])
        rv = self.make_request("get", self.path, user=user)
        self.assertEqual(rv.status_code, 403)


class TestDataSourceResourcePost(BaseTestCase):
    def setUp(self):
        super(TestDataSourceResourcePost, self).setUp()
        self.path = "/api/data_sources/{}".format(self.factory.data_source.id)

    def test_returns_400_when_configuration_invalid(self):
        admin = self.factory.create_admin()
        rv = self.make_request(
            "post",
            self.path,
            data={"name": "DS 1", "type": "pg", "options": {}},
            user=admin,
        )

        self.assertEqual(rv.status_code, 400)

    def test_updates_data_source(self):
        admin = self.factory.create_admin()
        new_name = "New Name"
        new_options = {"dbname": "newdb"}
        rv = self.make_request(
            "post",
            self.path,
            data={"name": new_name, "type": "pg", "options": new_options},
            user=admin,
        )

        self.assertEqual(rv.status_code, 200)
        data_source = DataSource.query.get(self.factory.data_source.id)

        self.assertEqual(data_source.name, new_name)
        self.assertEqual(data_source.options.to_dict(), new_options)


class TestDataSourceResourceDelete(BaseTestCase):
    def test_deletes_the_data_source(self):
        data_source = self.factory.create_data_source()
        admin = self.factory.create_admin()

        rv = self.make_request("delete", "/api/data_sources/{}".format(data_source.id), user=admin)

        self.assertEqual(204, rv.status_code)
        self.assertIsNone(DataSource.query.get(data_source.id))


class TestDataSourceListResourcePost(BaseTestCase):
    def test_returns_400_when_missing_fields(self):
        admin = self.factory.create_admin()
        rv = self.make_request("post", "/api/data_sources", user=admin)
        self.assertEqual(rv.status_code, 400)

        rv = self.make_request("post", "/api/data_sources", data={"name": "DS 1"}, user=admin)

        self.assertEqual(rv.status_code, 400)

    def test_returns_400_when_configuration_invalid(self):
        admin = self.factory.create_admin()
        rv = self.make_request(
            "post",
            "/api/data_sources",
            data={"name": "DS 1", "type": "pg", "options": {}},
            user=admin,
        )

        self.assertEqual(rv.status_code, 400)

    def test_creates_data_source(self):
        admin = self.factory.create_admin()
        rv = self.make_request(
            "post",
            "/api/data_sources",
            data={"name": "DS 1", "type": "pg", "options": {"dbname": "testdb"}},
            user=admin,
        )

        self.assertEqual(rv.status_code, 200)

        self.assertIsNotNone(DataSource.query.get(rv.json["id"]))


class TestDataSourcePausePost(BaseTestCase):
    def test_pauses_data_source(self):
        admin = self.factory.create_admin()
        rv = self.make_request(
            "post",
            "/api/data_sources/{}/pause".format(self.factory.data_source.id),
            user=admin,
        )
        self.assertEqual(rv.status_code, 200)
        self.assertEqual(DataSource.query.get(self.factory.data_source.id).paused, True)

    def test_pause_sets_reason(self):
        admin = self.factory.create_admin()
        rv = self.make_request(
            "post",
            "/api/data_sources/{}/pause".format(self.factory.data_source.id),
            user=admin,
            data={"reason": "testing"},
        )
        self.assertEqual(rv.status_code, 200)
        self.assertEqual(DataSource.query.get(self.factory.data_source.id).paused, True)
        self.assertEqual(DataSource.query.get(self.factory.data_source.id).pause_reason, "testing")

        rv = self.make_request(
            "post",
            "/api/data_sources/{}/pause?reason=test".format(self.factory.data_source.id),
            user=admin,
        )
        self.assertEqual(DataSource.query.get(self.factory.data_source.id).pause_reason, "test")

    def test_requires_admin(self):
        rv = self.make_request("post", "/api/data_sources/{}/pause".format(self.factory.data_source.id))
        self.assertEqual(rv.status_code, 403)


class TestDataSourcePauseDelete(BaseTestCase):
    def test_resumes_data_source(self):
        admin = self.factory.create_admin()
        self.factory.data_source.pause()
        rv = self.make_request(
            "delete",
            "/api/data_sources/{}/pause".format(self.factory.data_source.id),
            user=admin,
        )
        self.assertEqual(rv.status_code, 200)
        self.assertEqual(DataSource.query.get(self.factory.data_source.id).paused, False)

    def test_requires_admin(self):
        rv = self.make_request("delete", "/api/data_sources/{}/pause".format(self.factory.data_source.id))
        self.assertEqual(rv.status_code, 403)


class TestDataSourceDescription(BaseTestCase):
    """
    Standing guidance about a source -- what to prefer, what is untrusted.
    It reaches every MCP answer, so it has to survive a round trip.
    """

    def setUp(self):
        super(TestDataSourceDescription, self).setUp()
        self.path = "/api/data_sources/{}".format(self.factory.data_source.id)
        self.admin = self.factory.create_admin()

    def _post(self, data):
        payload = {"name": self.factory.data_source.name, "type": "pg", "options": {"dbname": "db"}}
        payload.update(data)
        return self.make_request("post", self.path, data=payload, user=self.admin)

    def test_it_is_saved_and_returned(self):
        self._post({"description": "Finance warehouse. raw_* is untrusted."})

        self.assertEqual(
            "Finance warehouse. raw_* is untrusted.",
            DataSource.query.get(self.factory.data_source.id).description,
        )

    def test_a_save_that_does_not_mention_it_leaves_it_alone(self):
        # The form is saved for all sorts of reasons -- a password rotation,
        # a host change -- and none of them should discard somebody's notes.
        self._post({"description": "Keep me."})
        self._post({})

        self.assertEqual("Keep me.", DataSource.query.get(self.factory.data_source.id).description)

    def test_clearing_it_is_possible(self):
        self._post({"description": "Temporary."})
        self._post({"description": ""})

        self.assertIsNone(DataSource.query.get(self.factory.data_source.id).description)


class _TestJob:
    """A test_connection job as the handler sees it while it waits."""

    def __init__(self, finished=False, failed=False, result=None, lost=False):
        self.is_finished = finished
        self.is_failed = failed
        self.result = result
        self.lost = lost

    def refresh(self):
        if self.lost:
            from rq.exceptions import NoSuchJobError

            raise NoSuchJobError()


class TestDataSourceTestPost(BaseTestCase):
    """
    Test connection waits for a job on a worker. A job that died used to be
    reported as "success" -- it has no result, and only an exception counted
    as failing -- and one that never ran expired from Redis and made the
    request a 500.
    """

    def _test(self, job, clock=None):
        from unittest import mock

        with mock.patch("sqldesk.handlers.data_sources.test_connection.delay", return_value=job), mock.patch(
            "sqldesk.handlers.data_sources.time"
        ) as time:
            time.monotonic.side_effect = clock or iter(range(0, 10000, 30))
            return self.make_request(
                "post",
                "/api/data_sources/{}/test".format(self.factory.data_source.id),
                user=self.factory.create_admin(),
            )

    def test_a_test_that_passes_still_says_success(self):
        answer = self._test(_TestJob(finished=True, result=True))

        self.assertEqual({"message": "success", "ok": True}, answer.json)

    def test_a_test_whose_job_died_is_not_a_success(self):
        answer = self._test(_TestJob(failed=True))

        self.assertEqual(200, answer.status_code)
        self.assertFalse(answer.json["ok"])
        self.assertIn("did not finish", answer.json["message"])

    def test_a_test_that_never_ran_says_so_rather_than_failing_the_request(self):
        answer = self._test(_TestJob(lost=True))

        self.assertEqual(200, answer.status_code)
        self.assertFalse(answer.json["ok"])
        self.assertIn("never ran", answer.json["message"])

    def test_a_test_that_does_not_end_is_given_up_on(self):
        answer = self._test(_TestJob())

        self.assertEqual(200, answer.status_code)
        self.assertFalse(answer.json["ok"])
        self.assertIn("did not finish within", answer.json["message"])

    def test_the_job_outlasts_the_slowest_test_a_runner_bounds_itself_to(self):
        from sqldesk.handlers.data_sources import TEST_WAIT_SECONDS
        from sqldesk.query_runner import spark_connect
        from sqldesk.tasks.general import test_connection

        job = test_connection.delay(self.factory.data_source.id)
        try:
            self.assertGreater(job.timeout, spark_connect.TEST_TIMEOUT)
            self.assertGreater(TEST_WAIT_SECONDS, job.ttl + job.timeout)
        finally:
            job.delete()
