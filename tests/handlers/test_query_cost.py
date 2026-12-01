"""
A query's cost before it runs, when somebody asks -- and only then.

The editor's "Estimate cost first" box calls `/api/query_results/estimate`;
the answer is the engine's, worked out on a worker, and kept a few minutes so
the run that follows can be weighed in its pool without asking again.
"""
from unittest import mock

from sqldesk import costs, models
from sqldesk.tasks.queries import estimate as estimating
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


class FinishedJob:
    def __init__(self, result):
        self.id = "job-1"
        self.result = result
        self.is_finished = True
        self.is_failed = False


class EstimateTestCase(BaseTestCase):
    def setUp(self):
        super().setUp()
        self.source = self.factory.create_data_source(name="Warehouse", type="pg", group=self.factory.default_group)
        # Offered by its administrator: off until then (see TestOfferedPerSource).
        self.source.options = ConfigurationContainer({"dbname": "x", "estimate_cost": True})
        self.enqueued = []

    def ask(self, query, answer=None, data_source=None, user=None, parameters=None):
        def enqueue(func, *args, **kwargs):
            self.enqueued.append(args)
            return FinishedJob(answer)

        with mock.patch("sqldesk.tasks.Queue.enqueue", side_effect=enqueue), mock.patch(
            "sqldesk.tasks.Job.fetch", side_effect=lambda job_id: FinishedJob(answer)
        ):
            return self.make_request(
                "post",
                "/api/query_results/estimate",
                data={
                    "data_source_id": (data_source or self.source).id,
                    "query": query,
                    "parameters": parameters or {},
                },
                user=user,
            )


class TestAskingForAnEstimate(EstimateTestCase):
    def test_the_engines_answer_comes_back(self):
        answer = costs.Estimate(5e9, costs.BYTES, rows=10).to_dict()
        rv = self.ask("select * from orders", answer=answer)

        self.assertEqual(200, rv.status_code)
        self.assertEqual("4.7 GB scanned", rv.json["estimate"]["described"])

    def test_with_its_parameters_applied_first(self):
        self.ask("select * from orders where id = {{ id }}", parameters={"id": 7})

        self.assertEqual("select * from orders where id = 7", self.enqueued[0][0])

    def test_no_answer_is_said_rather_than_refused(self):
        rv = self.ask("select 1", answer=None)

        self.assertEqual(200, rv.status_code)
        self.assertIsNone(rv.json["estimate"])
        self.assertIn("did not give an estimate", rv.json["reason"])

    def test_an_engine_with_no_estimate_is_not_sent_to_a_worker(self):
        mysql = self.factory.create_data_source(name="Shop", type="mysql", group=self.factory.default_group)
        rv = self.ask("select 1", data_source=mysql)

        self.assertIsNone(rv.json["estimate"])
        self.assertIn("gives no estimate", rv.json["reason"])
        self.assertEqual([], self.enqueued)

    def test_a_second_statement_is_never_put_behind_explain(self):
        # EXPLAIN goes in front of the text as written: the second statement
        # would run, not be planned, and the person may yet say no.
        rv = self.ask("select 1; drop table orders")

        self.assertIsNone(rv.json["estimate"])
        self.assertIn("Only one read statement", rv.json["reason"])
        self.assertEqual([], self.enqueued)

    def test_someone_who_may_only_view_the_source_cannot_ask(self):
        group = self.factory.create_group()
        viewer = self.factory.create_user(group_ids=[group.id])
        models.db.session.add(models.DataSourceGroup(group=group, data_source=self.source, view_only=True))
        models.db.session.commit()

        rv = self.ask("select 1", user=viewer)

        self.assertEqual(403, rv.status_code)
        self.assertEqual([], self.enqueued)


class TestTheJob(EstimateTestCase):
    def test_it_asks_the_engine_and_keeps_the_answer_for_the_run(self):
        plan = {"rows": [{"QUERY PLAN": [{"Plan": {"Total Cost": 321.0, "Plan Rows": 5}}]}]}
        with mock.patch.object(type(self.source.query_runner), "run_query", return_value=(plan, None)) as run:
            found = estimating.estimate_query("select 1", self.source.id, self.factory.user.id)

        self.assertIn("EXPLAIN (FORMAT JSON) select 1", run.call_args[0][0])
        self.assertEqual(321.0, found["amount"])
        # A plan cost is not data read: shown, not priced.
        self.assertIsNone(found["priced"])
        self.assertEqual(321.0, estimating.remembered(self.source.id, "select 1").amount)
        self.assertIsNone(estimating.remembered(self.source.id, "select 2"))

    def test_an_estimate_of_data_read_is_priced_at_the_sources_price(self):
        trino = self.factory.create_data_source(
            name="Trino",
            type="trino",
            options=ConfigurationContainer(
                {"host": "trino", "price_per_tb_read": 5, "price_currency": "CAD", "estimate_cost": True}
            ),
        )
        models.db.session.commit()
        with mock.patch("sqldesk.costs.estimate", return_value=costs.Estimate(1.2 * 1024**4, costs.BYTES)):
            found = estimating.estimate_query("select 1", trino.id, self.factory.user.id)

        self.assertEqual("CAD 6.00", found["priced"])

    def test_an_engine_that_failed_is_no_answer(self):
        with mock.patch.object(type(self.source.query_runner), "run_query", side_effect=RuntimeError("down")):
            self.assertIsNone(estimating.estimate_query("select 1", self.source.id, self.factory.user.id))


class TestOfferedPerSource(EstimateTestCase):
    def test_off_on_a_source_until_an_administrator_offers_it(self):
        fresh = self.factory.create_data_source(name="Lake", type="pg", group=self.factory.default_group)
        rv = self.ask("select * from orders", data_source=fresh)

        self.assertEqual(200, rv.status_code)
        self.assertIsNone(rv.json["estimate"])
        self.assertIn("off for Lake", rv.json["reason"])
        self.assertEqual([], self.enqueued)

    def test_the_editor_is_told_where_it_is_offered(self):
        fresh = self.factory.create_data_source(name="Lake", type="pg", group=self.factory.default_group)
        self.assertTrue(self.source.to_dict()["estimate_cost"])
        self.assertFalse(fresh.to_dict()["estimate_cost"])

    def test_never_on_an_engine_with_no_estimate_whatever_is_set(self):
        shop = self.factory.create_data_source(name="Shop", type="mysql", group=self.factory.default_group)
        shop.options = ConfigurationContainer({"db": "x", "estimate_cost": True})
        self.assertFalse(costs.offered(shop))


class TestTheLimitsOnADataSource(BaseTestCase):
    def setUp(self):
        super().setUp()
        self.admin = self.factory.create_admin()
        self.source = self.factory.data_source
        self.path = "/api/data_sources/{}".format(self.source.id)

    def save(self, **extra):
        data = {"name": self.source.name, "type": "pg", "options": {"dbname": "db"}}
        data.update(extra)
        return self.make_request("post", self.path, data=data, user=self.admin)

    def test_they_are_set_apart_from_the_connection(self):
        rv = self.save(limits={"query_slots": 4, "ask_ai_above": 5})

        self.assertEqual(200, rv.status_code)
        source = models.DataSource.query.get(self.source.id)
        self.assertEqual(4, source.limits["query_slots"])
        self.assertEqual(5, source.limits["ask_ai_above"])

    def test_saving_the_connection_form_keeps_them(self):
        # `options` is replaced wholesale by the form: without care, every
        # save of the connection quietly dropped the pool's budget.
        self.save(limits={"query_slots": 4})
        self.save()

        self.assertEqual(4, models.DataSource.query.get(self.source.id).limits["query_slots"])

    def test_an_empty_value_clears_one(self):
        self.save(limits={"query_slots": 4})
        self.save(limits={"query_slots": ""})

        self.assertIsNone(models.DataSource.query.get(self.source.id).limits["query_slots"])

    def test_one_that_is_not_a_number_is_refused(self):
        self.assertEqual(400, self.save(limits={"query_slots": "lots"}).status_code)
        self.assertEqual(400, self.save(limits={"ask_ai_above": -1}).status_code)

    def test_an_administrator_offers_estimates_and_takes_them_back(self):
        self.assertEqual(200, self.save(limits={"estimate_cost": True}).status_code)
        self.assertTrue(costs.offered(models.DataSource.query.get(self.source.id)))

        self.save(limits={"estimate_cost": False})
        source = models.DataSource.query.get(self.source.id)
        self.assertFalse(costs.offered(source))
        # Off is the default, so it is kept as nothing rather than as False.
        self.assertIsNone(source.limits["estimate_cost"])

    def test_estimate_cost_is_true_or_false(self):
        self.assertEqual(400, self.save(limits={"estimate_cost": "sometimes"}).status_code)

    def test_prices_are_numbers_and_the_currency_a_symbol(self):
        rv = self.save(limits={"price_per_cpu_hour": 0.42, "price_per_tb_read": 6.25, "price_currency": "CAD"})
        self.assertEqual(200, rv.status_code)
        limits = models.DataSource.query.get(self.source.id).limits
        self.assertEqual(
            (0.42, 6.25, "CAD"), (limits["price_per_cpu_hour"], limits["price_per_tb_read"], limits["price_currency"])
        )
        self.assertEqual(400, self.save(limits={"price_per_tb_read": "cheap"}).status_code)
        self.assertEqual(400, self.save(limits={"price_currency": "Canadian dollars"}).status_code)

    def test_an_administrator_hides_what_runs_used_and_shows_it_again(self):
        self.assertTrue(self.source.to_dict()["show_usage"])

        self.assertEqual(200, self.save(limits={"show_usage": False}).status_code)
        source = models.DataSource.query.get(self.source.id)
        self.assertFalse(source.to_dict()["show_usage"])
        self.assertIs(False, source.limits["show_usage"])

        self.save(limits={"show_usage": True})
        source = models.DataSource.query.get(self.source.id)
        self.assertTrue(source.to_dict()["show_usage"])
        # On is the default, so it is kept as nothing.
        self.assertIsNone(source.limits["show_usage"])
        self.assertEqual(400, self.save(limits={"show_usage": "maybe"}).status_code)

    def test_the_pool_switch_is_true_or_false_and_kept_either_way(self):
        self.assertEqual(200, self.save(limits={"pool_enabled": False}).status_code)
        self.assertIs(False, models.DataSource.query.get(self.source.id).limits["pool_enabled"])
        self.save(limits={"pool_enabled": True})
        self.assertIs(True, models.DataSource.query.get(self.source.id).limits["pool_enabled"])
        self.assertEqual(400, self.save(limits={"pool_enabled": "yes"}).status_code)

    def test_the_form_is_told_what_the_engine_reports_a_run_used(self):
        rv = self.make_request("get", "/api/data_sources/{}".format(self.source.id), user=self.admin)
        # Postgres keeps no account a query can be priced by.
        self.assertEqual([], rv.json["usage_reported"])

    def test_the_editor_is_told_what_the_engine_estimates_in(self):
        rv = self.make_request("get", "/api/data_sources", user=self.admin)
        mine = [ds for ds in rv.json if ds["id"] == self.source.id][0]
        self.assertEqual("cost", mine["cost_unit"])


class TestTheInstallsQueryPools(BaseTestCase):
    """Settings -> General: whether new data sources start with a pool, and turning them all on."""

    def setUp(self):
        super().setUp()
        self.admin = self.factory.create_admin()

    def new_source(self):
        rv = self.make_request(
            "post",
            "/api/data_sources",
            data={"name": "Fresh", "type": "pg", "options": {"dbname": "x"}},
            user=self.admin,
        )
        self.assertEqual(200, rv.status_code, rv.json)
        return models.DataSource.query.get(rv.json["id"])

    def test_a_new_source_has_no_pool_unless_the_install_says_so(self):
        self.assertIsNone(self.new_source().limits["pool_enabled"])

    def test_with_the_install_setting_a_new_source_starts_with_a_pool_that_follows_the_default(self):
        from sqldesk import pools

        self.factory.org.set_setting("query_pools_for_new_sources", True)
        self.factory.org.set_setting("query_pool_default_slots", 6)
        models.db.session.commit()
        pools.forget_config()

        source = self.new_source()
        self.assertIs(True, source.limits["pool_enabled"])
        # No size of its own: it follows the default, now and after a change.
        self.assertIsNone(source.limits["query_slots"])
        self.assertEqual(6, pools.budget(pools.pool_for(source), source))

    def test_turning_them_all_on_leaves_a_sized_pool_alone(self):
        sized = self.factory.create_data_source(
            name="Sized", options=ConfigurationContainer({"dbname": "x", "pool_enabled": True, "query_slots": 3})
        )
        off = self.factory.create_data_source(
            name="Off", options=ConfigurationContainer({"dbname": "x", "pool_enabled": False})
        )
        models.db.session.commit()

        rv = self.make_request("post", "/api/admin/query_pools/turn_on", user=self.admin, org=False)

        self.assertEqual(200, rv.status_code)
        self.assertIn(off.id, rv.json["turned_on"])
        self.assertNotIn(sized.id, rv.json["turned_on"])
        self.assertEqual(3, models.DataSource.query.get(sized.id).limits["query_slots"])
        off = models.DataSource.query.get(off.id)
        self.assertIs(True, off.limits["pool_enabled"])
        self.assertIsNone(off.limits["query_slots"])


class TestSharedPoolsOnTheAdminPage(BaseTestCase):
    """Made, resized and removed on Admin -> Query Pools; no redeploy."""

    def setUp(self):
        super().setUp()
        self.admin = self.factory.create_admin()
        models.db.session.commit()

    def tearDown(self):
        from sqldesk import pools

        pools.forget_config()
        super().tearDown()

    def post(self, path, data=None):
        return self.make_request("post", path, data=data or {}, user=self.admin, org=False)

    def test_one_is_made_and_listed(self):
        rv = self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 6})
        self.assertEqual(200, rv.status_code)

        listed = self.make_request("get", "/api/admin/query_pools/shared", user=self.admin, org=False).json
        self.assertIn({"name": "warehouse", "slots": 6, "set_in": "app", "data_sources": []}, listed["pools"])
        self.assertEqual(8, listed["default_slots"])

    def test_a_name_is_checked_and_not_taken_twice(self):
        refused = self.post("/api/admin/query_pools/shared", {"name": "ds:4", "slots": 2})
        self.assertEqual(400, refused.status_code)
        # A sentence the page can show, not an HTML error page.
        self.assertIn("name", refused.json["message"])
        self.assertEqual(400, self.post("/api/admin/query_pools/shared", {"name": "a b", "slots": 2}).status_code)
        self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 6})
        self.assertEqual(
            409, self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 2}).status_code
        )

    def test_a_data_source_may_name_only_a_pool_that_exists(self):
        rv = self.make_request(
            "post",
            "/api/data_sources/{}".format(self.factory.data_source.id),
            data={"name": "x", "type": "pg", "options": {"dbname": "x"}, "limits": {"query_pool": "typo"}},
            user=self.admin,
        )
        self.assertEqual(400, rv.status_code)

        self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 6})
        rv = self.make_request(
            "post",
            "/api/data_sources/{}".format(self.factory.data_source.id),
            data={"name": "x", "type": "pg", "options": {"dbname": "x"}, "limits": {"query_pool": "warehouse"}},
            user=self.admin,
        )
        self.assertEqual(200, rv.status_code)

    def test_resized_here_without_a_redeploy(self):
        from sqldesk import pools

        self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 6})
        self.assertEqual(
            200, self.post("/api/admin/query_pools/resize", {"pool": "warehouse", "slots": 3}).status_code
        )
        self.assertEqual(3, pools.budget("warehouse"))

    def test_a_sources_own_pool_is_resized_here_too_and_switched_on(self):
        source = self.factory.data_source
        rv = self.post("/api/admin/query_pools/resize", {"pool": "ds:{}".format(source.id), "slots": 4})
        self.assertEqual(200, rv.status_code)
        limits = models.DataSource.query.get(source.id).limits
        self.assertIs(True, limits["pool_enabled"])
        self.assertEqual(4, limits["query_slots"])

    def test_the_deployments_pools_are_read_only(self):
        from sqldesk import settings

        with mock.patch.object(settings, "QUERY_POOLS", {"vendor-api": 2}):
            rv = self.post("/api/admin/query_pools/resize", {"pool": "vendor-api", "slots": 5})
        self.assertEqual(400, rv.status_code)

    def test_one_in_use_is_deleted_only_with_its_sources_moved_back(self):
        self.post("/api/admin/query_pools/shared", {"name": "warehouse", "slots": 6})
        source = self.factory.data_source
        source.options["query_pool"] = "warehouse"
        models.db.session.add(source)
        models.db.session.commit()

        rv = self.make_request("delete", "/api/admin/query_pools/shared/warehouse", user=self.admin, org=False)
        self.assertEqual(400, rv.status_code)
        self.assertIn(source.name, rv.json["message"])

        # Said on the page first, then deleted with its sources moved back
        # to pools of their own.
        rv = self.make_request(
            "delete", "/api/admin/query_pools/shared/warehouse?move_sources=true", user=self.admin, org=False
        )
        self.assertEqual(200, rv.status_code)
        self.assertEqual([source.id], [moved["id"] for moved in rv.json["moved"]])
        self.assertIsNone(models.DataSource.query.get(source.id).limits["query_pool"])

    def test_the_guarantees_are_listed_and_changed_here(self):
        listed = self.make_request("get", "/api/admin/query_pools/shared", user=self.admin, org=False).json
        self.assertEqual("default", listed["guarantees_set_in"])
        self.assertEqual(
            [("interactive", 50), ("scheduled", 25), ("notebook", 10), ("mcp", 0)],
            [(g["kind"], g["percent"]) for g in listed["guarantees"]],
        )

        rv = self.post(
            "/api/admin/query_pools/guarantees", {"interactive": 60, "scheduled": 20, "notebook": 10, "mcp": 5}
        )
        self.assertEqual(200, rv.status_code)
        listed = self.make_request("get", "/api/admin/query_pools/shared", user=self.admin, org=False).json
        self.assertEqual("app", listed["guarantees_set_in"])
        self.assertEqual(5, listed["guarantees"][3]["percent"])

    def test_guarantees_add_up_to_at_most_all_of_a_pool(self):
        rv = self.post("/api/admin/query_pools/guarantees", {"interactive": 80, "scheduled": 30})
        self.assertEqual(400, rv.status_code)
        self.assertIn("110%", rv.json["message"])

    def test_a_pool_is_given_its_own_sharing_and_put_back_on_the_default(self):
        from sqldesk import pools

        rv = self.post(
            "/api/admin/query_pools/guarantees",
            {"pool": "ds:{}".format(self.factory.data_source.id), "interactive": 30, "mcp": 50},
        )
        self.assertEqual(200, rv.status_code)
        made, set_in = pools.guarantees("ds:{}".format(self.factory.data_source.id))
        self.assertEqual(("pool", 50), (set_in, made["mcp"]))
        self.assertEqual("default", pools.guarantees()[1])
        # Listed for the pages, so they can draw the split before a save.
        listed = self.make_request("get", "/api/admin/query_pools/shared", user=self.admin, org=False).json
        self.assertEqual(
            {"kind": "mcp", "percent": 50}, listed["by_pool"]["ds:{}".format(self.factory.data_source.id)][3]
        )

        self.post(
            "/api/admin/query_pools/guarantees", {"pool": "ds:{}".format(self.factory.data_source.id), "reset": True}
        )
        self.assertEqual("default", pools.guarantees("ds:{}".format(self.factory.data_source.id))[1])

    def test_a_pool_nothing_uses_yet_is_listed_with_the_rest(self):
        self.post("/api/admin/query_pools/shared", {"name": "fresh", "slots": 4})

        listed = self.make_request("get", "/api/admin/query_pools", user=self.admin, org=False).json["pools"]
        fresh = [pool for pool in listed if pool["name"] == "fresh"]
        self.assertEqual(1, len(fresh))
        self.assertEqual((4, [], "app"), (fresh[0]["limit"], fresh[0]["data_sources"], fresh[0]["set_in"]))

    def test_a_sources_own_pool_is_switched_off_here(self):
        source = self.factory.data_source
        self.post("/api/admin/query_pools/resize", {"pool": "ds:{}".format(source.id), "slots": 4})

        rv = self.post("/api/admin/query_pools/turn_off", {"pool": "ds:{}".format(source.id)})
        self.assertEqual(200, rv.status_code)
        self.assertIs(False, models.DataSource.query.get(source.id).limits["pool_enabled"])
        self.assertEqual(400, self.post("/api/admin/query_pools/turn_off", {"pool": "warehouse"}).status_code)

