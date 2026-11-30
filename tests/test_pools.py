import threading
import time
from unittest import mock

from sqldesk import models, pools, settings
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


class PoolTestCase(BaseTestCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(self.clear)
        self.clear()

    def clear(self):
        from sqldesk import redis_connection

        for key in redis_connection.keys("pool:*"):
            redis_connection.delete(key)


class TestWhichPoolADataSourceDrawsFrom(PoolTestCase):
    """
    A pool is named so that two data sources can be one machine.

    `prod-readonly` and `prod-analytics` are separate rows here and the same
    warehouse. Keying the budget to the data source caps each of them and
    hands the machine twice what it was promised.
    """

    def test_a_data_source_gets_a_pool_of_its_own_by_default(self):
        source = self.factory.create_data_source()

        self.assertEqual("ds:{}".format(source.id), pools.pool_for(source))

    def test_two_sources_naming_one_pool_share_it(self):
        warehouse = self.factory.create_data_source()
        reporting = self.factory.create_data_source()
        warehouse.options["query_pool"] = "snowflake"
        reporting.options["query_pool"] = "snowflake"

        self.assertEqual(pools.pool_for(warehouse), pools.pool_for(reporting))

    def test_a_blank_or_missing_name_falls_back_to_its_own(self):
        source = self.factory.create_data_source()

        for value in (None, "", "   ", 7, []):
            with self.subTest(value=value):
                source.options["query_pool"] = value
                self.assertEqual("ds:{}".format(source.id), pools.pool_for(source))


class TestWhatAPoolIsWorth(PoolTestCase):
    def test_nothing_configured_is_unlimited(self):
        # The default on purpose: upgrading must not cap an install that has
        # run a nightly batch of thirty refreshes for a year.
        source = self.factory.create_data_source()

        self.assertEqual(pools.NO_LIMIT, pools.budget(pools.pool_for(source), source))

    def test_a_named_pool_is_configured_in_one_place(self):
        with mock.patch.object(settings, "QUERY_POOLS", {"snowflake": 8}):
            self.assertEqual(8, pools.budget("snowflake"))

    def test_a_source_can_size_the_pool_it_made_for_itself(self):
        source = self.factory.create_data_source()
        source.options["query_slots"] = 3

        self.assertEqual(3, pools.budget(pools.pool_for(source), source))

    def test_a_source_cannot_resize_a_pool_it_only_shares(self):
        # Otherwise one source quietly changes a budget another relies on.
        source = self.factory.create_data_source()
        source.options["query_pool"] = "snowflake"
        source.options["query_slots"] = 99

        with mock.patch.object(settings, "QUERY_POOLS", {"snowflake": 8}):
            self.assertEqual(8, pools.budget("snowflake", source))

    def test_nor_when_nothing_else_has_configured_that_shared_pool(self):
        # The case the test above misses: with no named setting to answer
        # first, a source's own number must still not reach a pool it merely
        # shares -- or the last source edited silently sets the budget for
        # every other source on that warehouse.
        source = self.factory.create_data_source()
        source.options["query_pool"] = "snowflake"
        source.options["query_slots"] = 99

        with mock.patch.object(settings, "QUERY_POOLS", {}):
            self.assertEqual(settings.QUERY_SLOTS_DEFAULT, pools.budget("snowflake", source))

    def test_the_named_setting_wins_over_the_sources_own(self):
        source = self.factory.create_data_source()
        source.options["query_slots"] = 99

        with mock.patch.object(settings, "QUERY_POOLS", {"ds:{}".format(source.id): 2}):
            self.assertEqual(2, pools.budget(pools.pool_for(source), source))

    def test_an_unreadable_size_falls_back_rather_than_raising(self):
        source = self.factory.create_data_source()

        for value in ("eight", None, [], {}):
            with self.subTest(value=value):
                source.options["query_slots"] = value
                self.assertEqual(
                    settings.QUERY_SLOTS_DEFAULT,
                    pools.budget(pools.pool_for(source), source),
                )

    def test_a_named_pool_set_to_zero_is_stopped(self):
        with mock.patch.object(settings, "QUERY_POOLS", {"snowflake": 0}):
            self.assertEqual(pools.STOPPED, pools.budget("snowflake"))

    def test_a_source_set_to_zero_is_stopped(self):
        # What the data source form has always said 0 does -- and before
        # STOPPED, 0 removed the limit instead.
        source = self.factory.create_data_source()
        source.options["query_slots"] = 0

        self.assertEqual(pools.STOPPED, pools.budget(pools.pool_for(source), source))

    def test_the_install_default_of_zero_stays_unlimited(self):
        # Nobody configured anything: upgrading must still cap nothing.
        source = self.factory.create_data_source()
        with mock.patch.object(settings, "QUERY_SLOTS_DEFAULT", 0):
            self.assertEqual(pools.NO_LIMIT, pools.budget(pools.pool_for(source), source))

    def test_a_negative_size_is_unlimited_rather_than_a_blocked_source(self):
        source = self.factory.create_data_source()
        source.options["query_slots"] = -4

        self.assertEqual(pools.NO_LIMIT, pools.budget(pools.pool_for(source), source))


class TestTakingRoom(PoolTestCase):
    def test_up_to_the_budget_gets_in(self):
        for i in range(3):
            self.assertIsNone(pools.acquire("warehouse", "job-{}".format(i), limit=3))

        self.assertEqual(3, pools.in_use("warehouse"))

    def test_the_one_past_it_is_refused(self):
        for i in range(3):
            pools.acquire("warehouse", "job-{}".format(i), limit=3)

        self.assertIsNotNone(pools.acquire("warehouse", "job-4", limit=3))

    def test_a_refusal_is_a_sentence_somebody_can_act_on(self):
        pools.acquire("warehouse", "job-1", limit=1)

        message = pools.acquire("warehouse", "job-2", limit=1)

        # The numbers and the name, because "it is busy" is not actionable.
        self.assertIn("warehouse", message)
        self.assertIn("1", message)

    def test_an_unlimited_pool_never_refuses(self):
        for i in range(50):
            self.assertIsNone(pools.acquire("warehouse", "job-{}".format(i), limit=pools.NO_LIMIT))

    def test_releasing_makes_room_for_the_next(self):
        pools.acquire("warehouse", "job-1", limit=1)
        self.assertIsNotNone(pools.acquire("warehouse", "job-2", limit=1))

        pools.release("warehouse", "job-1")

        self.assertIsNone(pools.acquire("warehouse", "job-2", limit=1))

    def test_pools_do_not_see_each_other(self):
        pools.acquire("warehouse", "job-1", limit=1)

        self.assertIsNone(pools.acquire("reporting", "job-2", limit=1))

    def test_asking_twice_under_one_holder_takes_one_slot(self):
        # A retried job must not consume a second slot while its first is
        # still counted.
        self.assertIsNone(pools.acquire("warehouse", "job-1", limit=1))
        self.assertIsNone(pools.acquire("warehouse", "job-1", limit=1))

        self.assertEqual(1, pools.in_use("warehouse"))


class TestWeight(PoolTestCase):
    """
    A four-terabyte scan and a four-gigabyte one are not the same load.

    Nothing estimates cost yet, so everything weighs one today. The mechanism
    carries weight from the start because it is cheaper than retrofitting it.
    """

    def test_a_heavy_request_takes_more_than_one_slot(self):
        self.assertIsNone(pools.acquire("warehouse", "big", weight=3, limit=4))

        self.assertEqual(3, pools.in_use("warehouse"))

    def test_a_request_that_would_not_fit_is_refused_even_with_room_for_one(self):
        pools.acquire("warehouse", "small", weight=1, limit=4)

        # Two slots free, a request for three.
        self.assertIsNotNone(pools.acquire("warehouse", "big", weight=3, limit=3))

    def test_what_is_already_held_is_counted_by_weight_and_not_by_holder(self):
        # One holder occupying three of four slots. Counting holders instead
        # of weight reads this as "one in use" and lets the next two in on top
        # of a warehouse already carrying three.
        pools.acquire("warehouse", "big", weight=3, limit=4)

        self.assertIsNotNone(pools.acquire("warehouse", "another", weight=2, limit=4))
        self.assertIsNone(pools.acquire("warehouse", "small", weight=1, limit=4))

    def test_a_weight_below_one_still_counts_as_one(self):
        for weight in (0, -5):
            with self.subTest(weight=weight):
                self.clear()
                pools.acquire("warehouse", "job", weight=weight, limit=2)
                self.assertEqual(1, pools.in_use("warehouse"))

    def test_a_request_exactly_filling_the_pool_gets_in(self):
        self.assertIsNone(pools.acquire("warehouse", "big", weight=4, limit=4))


class TestAHolderExpiresOnItsOwn(PoolTestCase):
    """
    Nothing may depend on a worker surviving long enough to release its slot.

    A killed process, a drained node and an OOM all have to end with the slot
    free, or one bad day permanently shrinks a pool.
    """

    def test_an_expired_holder_stops_counting(self):
        pools.acquire("warehouse", "died", limit=1, ttl=10, now=1000)

        self.assertEqual(0, pools.in_use("warehouse", now=1100))

    def test_and_its_room_is_given_to_somebody_else(self):
        pools.acquire("warehouse", "died", limit=1, ttl=10, now=1000)

        self.assertIsNone(pools.acquire("warehouse", "next", limit=1, now=1100))

    def test_a_live_holder_is_not_collected_early(self):
        pools.acquire("warehouse", "running", limit=1, ttl=100, now=1000)

        self.assertEqual(1, pools.in_use("warehouse", now=1050))

    def test_renewing_pushes_the_expiry_out(self):
        pools.acquire("warehouse", "slow", limit=1, ttl=100, now=1000)
        pools.renew("warehouse", "slow", now=1050)

        # Without the renewal it would have gone at 1100.
        self.assertEqual(1, pools.in_use("warehouse", now=1120))

    def test_renewing_keeps_the_weight_it_was_given(self):
        pools.acquire("warehouse", "big", weight=3, limit=4, ttl=100, now=1000)
        pools.renew("warehouse", "big", now=1050)

        self.assertEqual(3, pools.in_use("warehouse", now=1060))

    def test_renewing_something_gone_does_not_bring_it_back(self):
        # A renewal racing a release must not resurrect the slot.
        pools.renew("warehouse", "never-existed")

        self.assertEqual(0, pools.in_use("warehouse"))

    def test_an_unreadable_entry_is_dropped_rather_than_counted_for_ever(self):
        from sqldesk import redis_connection

        redis_connection.hset("pool:warehouse", "corrupt", "not-a-number")

        self.assertEqual(0, pools.in_use("warehouse"))
        self.assertIsNone(pools.acquire("warehouse", "next", limit=1))


class TestRedisBeingUnreachable(PoolTestCase):
    """
    The ceiling is a safety feature, and a safety feature that takes the
    application down with it when its store blinks is worse than none.
    """

    def test_a_pool_that_cannot_be_read_does_not_raise(self):
        with mock.patch("sqldesk.pools.redis_connection") as redis:
            redis.hgetall.side_effect = RuntimeError("redis is away")

            self.assertEqual({}, pools.held("warehouse"))

    def test_a_slot_that_cannot_be_written_does_not_raise(self):
        with mock.patch("sqldesk.pools.redis_connection") as redis:
            redis.set.return_value = True
            redis.hgetall.return_value = {}
            redis.hset.side_effect = RuntimeError("redis is away")

            self.assertIsNone(pools.acquire("warehouse", "job", limit=4))

    def test_a_lock_that_cannot_be_taken_refuses_rather_than_over_admitting(self):
        # Refusing is the safe direction: letting everybody through because
        # the lock is unavailable is a ceiling that does not cap.
        with mock.patch("sqldesk.pools.redis_connection") as redis:
            redis.set.side_effect = RuntimeError("redis is away")

            self.assertIsNotNone(pools.acquire("warehouse", "job", limit=4))


class TestThePoolIsNotTheWorkerCount(PoolTestCase):
    """
    The requirement, in Iqbal's words: a cap "irrespective of workers we
    have". These assert the property rather than the implementation.
    """

    def test_many_independent_callers_share_one_ceiling(self):
        # Stands in for workers in different processes on different nodes:
        # nothing is shared between them but Redis.
        got = [pools.acquire("warehouse", "worker-{}".format(i), limit=3) for i in range(10)]

        self.assertEqual(3, len([one for one in got if one is None]))
        self.assertEqual(7, len([one for one in got if one is not None]))

    def test_the_ceiling_does_not_move_when_callers_come_and_go(self):
        for i in range(3):
            pools.acquire("warehouse", "first-wave-{}".format(i), limit=3)
        for i in range(3):
            pools.release("warehouse", "first-wave-{}".format(i))

        got = [pools.acquire("warehouse", "second-wave-{}".format(i), limit=3) for i in range(10)]

        self.assertEqual(3, len([one for one in got if one is None]))


class TestSharesBetweenKindsOfWork(PoolTestCase):
    """
    A pool divided by what is asking for it.

    A scheduled refresh storm must not stall the dashboard somebody is
    presenting from, and an agent must not be able to stall either.
    """

    def fill(self, pool, feature, count, limit):
        got = []
        for i in range(count):
            got.append(pools.acquire(pool, "{}-{}".format(feature, i), limit=limit, feature=feature))
        return got

    def test_interactive_work_can_fill_the_pool(self):
        # A floor cannot be kept without refusing somebody, and nothing here
        # preempts a running query -- so holding capacity back from the most
        # important kind would idle the pool to protect work that may never
        # arrive.
        got = self.fill("warehouse", "interactive", 8, limit=8)

        self.assertTrue(all(one is None for one in got))

    def test_an_agent_may_never_take_the_last_slot(self):
        # The point of the whole table.
        got = self.fill("warehouse", "mcp", 8, limit=8)
        allowed = len([one for one in got if one is None])

        self.assertGreater(allowed, 0)
        self.assertLess(allowed, 8)

    def test_an_agent_is_held_to_its_ceiling_on_an_empty_pool(self):
        # 25% of 8 is 2, and it may not have a third however quiet the pool.
        got = self.fill("warehouse", "mcp", 4, limit=8)

        self.assertEqual(2, len([one for one in got if one is None]))

    def test_a_refusal_names_the_kind_so_the_numbers_make_sense(self):
        # Being refused at 2 of 8 is baffling until you know the rest is
        # reserved for something else.
        self.fill("warehouse", "mcp", 3, limit=8)
        message = pools.acquire("warehouse", "another", limit=8, feature="mcp")

        self.assertIn("mcp", message)
        self.assertIn("8", message)

    def test_room_is_left_for_a_dashboard_while_an_agent_is_busy(self):
        # The promise: an agent borrowing the pool must leave the interactive
        # floor alone, so opening a dashboard is not queued behind it.
        self.fill("warehouse", "mcp", 4, limit=8)

        self.assertIsNone(pools.acquire("warehouse", "a-person", limit=8, feature="interactive"))

    def test_a_scheduled_storm_leaves_room_for_a_person(self):
        self.fill("warehouse", "scheduled", 8, limit=8)

        self.assertIsNone(pools.acquire("warehouse", "a-person", limit=8, feature="interactive"))

    def test_scheduled_work_is_held_to_its_own_ceiling(self):
        # 50% of 8 is 4.
        got = self.fill("warehouse", "scheduled", 8, limit=8)

        self.assertEqual(4, len([one for one in got if one is None]))

    def test_an_idle_floor_is_lent_downwards_rather_than_wasted(self):
        # Nothing scheduled is running, so its floor is borrowable by the
        # kind above it -- a reserved slot nobody is using is money burning.
        got = self.fill("warehouse", "interactive", 8, limit=8)

        self.assertEqual(8, len([one for one in got if one is None]))

    def test_work_that_named_no_kind_counts_as_interactive(self):
        # A person is the thing most likely to be waiting for it.
        got = [pools.acquire("warehouse", "x-{}".format(i), limit=8) for i in range(8)]

        self.assertTrue(all(one is None for one in got))

    def test_each_kind_is_counted_separately(self):
        pools.acquire("warehouse", "a", limit=8, feature="mcp")
        pools.acquire("warehouse", "b", limit=8, feature="interactive")

        counted = pools.in_use_by("warehouse")

        self.assertEqual({"mcp": 1, "interactive": 1}, counted)

    def test_a_renewed_slot_keeps_the_kind_it_was_taken_for(self):
        # Otherwise a long agent query quietly becomes interactive work and
        # stops being held to the agent ceiling.
        pools.acquire("warehouse", "a", limit=8, feature="mcp", ttl=100, now=1000)
        pools.renew("warehouse", "a", now=1050)

        self.assertEqual({"mcp": 1}, pools.in_use_by("warehouse", now=1060))

    def test_an_unlimited_pool_ignores_the_table_entirely(self):
        # Nothing to divide.
        got = self.fill("warehouse", "mcp", 20, limit=pools.NO_LIMIT)

        self.assertTrue(all(one is None for one in got))


class TestTheCeilingAndTheReservationAreSeparateRules(PoolTestCase):
    """
    Two rules bound how much a kind may take, and with the built-in table at
    a pool of eight they happen to give the same answer -- so a test there
    cannot say which one did the work. These tables separate them.
    """

    def fill(self, feature, count, limit, table):
        with mock.patch.object(settings, "QUERY_POOL_SHARES", table):
            return [
                pools.acquire("warehouse", "{}-{}".format(feature, i), limit=limit, feature=feature)
                for i in range(count)
            ]

    def test_a_ceiling_binds_even_when_nothing_is_reserved_above(self):
        # Nothing has a floor, so the whole pool is borrowable -- and the
        # agent still stops at its own ceiling of a quarter.
        got = self.fill("mcp", 8, limit=8, table={"interactive": (0, 100), "mcp": (0, 25)})

        self.assertEqual(2, len([one for one in got if one is None]))

    def test_a_reservation_binds_even_when_the_ceiling_is_the_whole_pool(self):
        # The agent may have everything as far as its own ceiling cares, and
        # must still leave the interactive floor alone.
        got = self.fill("mcp", 8, limit=8, table={"interactive": (50, 100), "mcp": (0, 100)})

        self.assertEqual(4, len([one for one in got if one is None]))

    def test_the_tighter_of_the_two_is_what_applies(self):
        # Ceiling says 6 of 8, the floor above says 4 are spoken for.
        got = self.fill("mcp", 8, limit=8, table={"interactive": (50, 100), "mcp": (0, 75)})

        self.assertEqual(4, len([one for one in got if one is None]))

    def test_a_floor_already_in_use_is_not_reserved_twice(self):
        # Interactive is holding 2 of its 4-slot floor, so 2 remain reserved
        # and the agent may have the other 4.
        with mock.patch.object(settings, "QUERY_POOL_SHARES", {"interactive": (50, 100), "mcp": (0, 100)}):
            for i in range(2):
                pools.acquire("warehouse", "person-{}".format(i), limit=8, feature="interactive")
            got = [pools.acquire("warehouse", "agent-{}".format(i), limit=8, feature="mcp") for i in range(8)]

        self.assertEqual(4, len([one for one in got if one is None]))


class TestWhatIsHoldingEachPool(PoolTestCase):
    """
    "3 of 8 slots on Warehouse" -- the question asked while a query waits,
    which until now had an answer only in Redis.
    """

    def setUp(self):
        super().setUp()
        self.source = self.factory.create_data_source(
            name="Warehouse", options=ConfigurationContainer({"dbname": "x", "query_slots": 8})
        )
        self.pool = pools.pool_for(self.source)

    def test_the_budget_what_is_held_and_by_whom(self):
        pools.acquire(self.pool, "job-a", weight=2, owner="ana", limit=8, feature="interactive")
        pools.acquire(self.pool, "job-b", weight=1, owner="bot", limit=8, feature="mcp")

        mine = [p for p in pools.overview([self.source]) if p["name"] == self.pool][0]

        self.assertEqual(8, mine["limit"])
        self.assertEqual(3, mine["in_use"])
        self.assertEqual(2, mine["features"]["interactive"]["in_use"])
        self.assertEqual(1, mine["features"]["mcp"]["in_use"])
        self.assertEqual(2, mine["features"]["mcp"]["ceiling"])
        self.assertEqual(["job-a", "job-b"], [h["holder"] for h in mine["holders"]])
        self.assertEqual("ana", mine["holders"][0]["owner"])
        self.assertEqual([{"id": self.source.id, "name": "Warehouse", "paused": False}], mine["data_sources"])

    def test_two_sources_on_one_pool_are_one_entry(self):
        other = self.factory.create_data_source(
            name="Warehouse (analytics)", options=ConfigurationContainer({"dbname": "x", "query_pool": "shared"})
        )
        again = self.factory.create_data_source(
            name="Warehouse (readonly)", options=ConfigurationContainer({"dbname": "x", "query_pool": "shared"})
        )

        shared = [p for p in pools.overview([other, again]) if p["name"] == "shared"]
        self.assertEqual(1, len(shared))
        self.assertEqual(2, len(shared[0]["data_sources"]))

    def test_an_unlimited_pool_says_so_rather_than_zero(self):
        unlimited = self.factory.create_data_source(name="Toy")
        with mock.patch("sqldesk.settings.QUERY_SLOTS_DEFAULT", 0):
            entry = pools.overview([unlimited])[0]
        self.assertIsNone(entry["limit"])

    def test_the_admin_page_reads_it(self):
        pools.acquire(self.pool, "job-a", weight=1, owner="ana", limit=8)
        admin = self.factory.create_admin()
        models.db.session.commit()

        rv = self.make_request(
            "get", "/api/admin/query_pools?data_source_id={}".format(self.source.id), user=admin, org=False
        )

        self.assertEqual(200, rv.status_code)
        self.assertEqual([self.pool], [p["name"] for p in rv.json["pools"]])
        self.assertEqual(1, rv.json["pools"][0]["in_use"])

    def test_and_only_an_admin(self):
        rv = self.make_request("get", "/api/admin/query_pools", user=self.factory.user, org=False)
        self.assertEqual(403, rv.status_code)


def expiry(pool, holder):
    from sqldesk import redis_connection

    value = redis_connection.hget("pool:{}".format(pool), holder)
    return float((value.decode() if isinstance(value, bytes) else value).split(":")[0])


class TestAStoppedPool(PoolTestCase):
    """A pool set to 0: the kill switch for a warehouse in trouble."""

    def test_it_takes_nothing_new_and_says_why(self):
        refusal = pools.acquire("warehouse", "job-1", limit=pools.STOPPED)

        self.assertIn("set its query slots to 0", refusal)
        self.assertEqual({}, pools.held("warehouse"))

    def test_take_refuses_at_once_rather_than_waiting(self):
        started = time.monotonic()
        refusal = pools.take("warehouse", "job-1", limit=pools.STOPPED, wait=30)

        self.assertIn("Nothing new runs on warehouse", refusal)
        self.assertLess(time.monotonic() - started, 1)

    def test_what_was_already_running_keeps_its_slot(self):
        # A stop takes nothing back: nothing here preempts a running query.
        pools.acquire("warehouse", "job-1", limit=4)
        pools.acquire("warehouse", "job-2", limit=pools.STOPPED)

        self.assertEqual(["job-1"], list(pools.held("warehouse")))

    def test_the_page_shows_it_stopped_and_never_unlimited(self):
        source = self.factory.create_data_source(
            name="Warehouse", options=ConfigurationContainer({"dbname": "x", "query_slots": 0})
        )
        entry = pools.overview([source])[0]

        self.assertTrue(entry["stopped"])
        self.assertEqual(0, entry["limit"])
        self.assertIsNone(entry["features"]["interactive"]["floor"])

    def test_an_unlimited_pool_is_not_stopped(self):
        source = self.factory.create_data_source(name="Toy")
        with mock.patch.object(settings, "QUERY_SLOTS_DEFAULT", 0):
            entry = pools.overview([source])[0]

        self.assertFalse(entry["stopped"])
        self.assertIsNone(entry["limit"])


class TestTakingAndKeepingASlot(PoolTestCase):
    """`take` and `keep`: how a query and a notebook cell both hold a slot."""

    def test_an_unlimited_pool_records_nothing(self):
        self.assertIsNone(pools.take("warehouse", "job-1", limit=pools.NO_LIMIT))
        self.assertEqual({}, pools.held("warehouse"))

    def test_room_is_taken_at_once_under_the_kind_asked_for(self):
        self.assertIsNone(pools.take("warehouse", "job-1", limit=4, feature=pools.NOTEBOOK))
        self.assertEqual(pools.NOTEBOOK, pools.held("warehouse")["job-1"][1])

    def test_a_full_pool_is_waited_on_briefly_then_refused(self):
        pools.acquire("warehouse", "job-1", limit=1)

        started = time.monotonic()
        refusal = pools.take("warehouse", "job-2", limit=1, wait=0.6)

        self.assertIn("1 of 1 slots on warehouse", refusal)
        self.assertGreaterEqual(time.monotonic() - started, 0.5)

    def test_room_freed_during_the_wait_is_taken(self):
        pools.acquire("warehouse", "job-1", limit=1)
        timer = threading.Timer(0.3, pools.release, args=("warehouse", "job-1"))
        timer.start()
        self.addCleanup(timer.cancel)

        self.assertIsNone(pools.take("warehouse", "job-2", limit=1, wait=3))
        self.assertEqual(["job-2"], list(pools.held("warehouse")))

    def test_a_kept_slot_is_renewed_while_the_work_runs(self):
        with mock.patch.object(settings, "QUERY_SLOT_TTL_SECONDS", 3):
            pools.acquire("warehouse", "job-1", limit=2)
            first = expiry("warehouse", "job-1")
            stop = pools.keep("warehouse", "job-1", 2)
            try:
                deadline = time.monotonic() + 4
                while expiry("warehouse", "job-1") <= first and time.monotonic() < deadline:
                    time.sleep(0.1)
            finally:
                stop.set()

        self.assertGreater(expiry("warehouse", "job-1"), first)

    def test_nothing_is_kept_for_a_pool_with_no_slots_to_hold(self):
        for limit in (pools.NO_LIMIT, pools.STOPPED):
            with self.subTest(limit=limit):
                self.assertTrue(pools.keep("warehouse", "job-1", limit).is_set())


class TestTheSwitchOnADataSource(PoolTestCase):
    """The administrator's per-source switch: off is no limit, whatever else is configured."""

    def test_off_is_no_limit_even_with_slots_of_its_own(self):
        source = self.factory.create_data_source()
        source.options["query_slots"] = 3
        source.options[pools.ENABLED_OPTION] = False

        self.assertEqual(pools.NO_LIMIT, pools.budget(pools.pool_for(source), source))

    def test_off_wins_over_a_shared_pool_too(self):
        source = self.factory.create_data_source()
        source.options["query_pool"] = "snowflake"
        source.options[pools.ENABLED_OPTION] = False

        with mock.patch.object(settings, "QUERY_POOLS", {"snowflake": 8}):
            self.assertEqual(pools.NO_LIMIT, pools.budget("snowflake", source))

    def test_on_uses_its_own_slots(self):
        source = self.factory.create_data_source()
        source.options[pools.ENABLED_OPTION] = True
        source.options["query_slots"] = 5

        self.assertEqual(5, pools.budget(pools.pool_for(source), source))

    def test_on_with_no_slots_starts_at_the_default(self):
        source = self.factory.create_data_source()
        source.options[pools.ENABLED_OPTION] = True

        with mock.patch.object(settings, "QUERY_SLOTS_DEFAULT", 0):
            self.assertEqual(pools.DEFAULT_SLOTS, pools.budget(pools.pool_for(source), source))

    def test_unset_is_read_as_before_the_switch(self):
        source = self.factory.create_data_source()
        source.options["query_slots"] = 3

        self.assertEqual(3, pools.budget(pools.pool_for(source), source))

    def test_on_with_no_slots_follows_the_default_on_settings(self):
        # One default, on Settings -> General: change it, and every pool that
        # is on with no size of its own changes with it.
        source = self.factory.create_data_source()
        source.options[pools.ENABLED_OPTION] = True
        self.factory.org.set_setting("query_pool_default_slots", 5)
        models.db.session.commit()
        pools.forget_config()

        self.assertEqual(5, pools.budget(pools.pool_for(source), source))

        self.factory.org.set_setting("query_pool_default_slots", 12)
        models.db.session.commit()
        pools.forget_config()
        self.assertEqual(12, pools.budget(pools.pool_for(source), source))


class TestSharedPoolsMadeInTheApp(PoolTestCase):
    """A shared pool made on Admin -> Query Pools: sized there, no redeploy, read from a cache."""

    def tearDown(self):
        pools.forget_config()
        super().tearDown()

    def test_a_source_naming_it_gets_its_size(self):
        source = self.factory.create_data_source()
        source.options["query_pool"] = "warehouse"
        source.options[pools.ENABLED_OPTION] = True
        pools.set_shared(self.factory.org, "warehouse", 6)
        models.db.session.commit()

        self.assertEqual(6, pools.budget("warehouse", source))
        self.assertEqual(6, pools.budget("warehouse"))
        self.assertEqual("app", pools.pool_kind("warehouse"))

    def test_zero_stops_it(self):
        pools.set_shared(self.factory.org, "warehouse", 0)
        models.db.session.commit()

        self.assertEqual(pools.STOPPED, pools.budget("warehouse"))

    def test_the_deployment_wins_and_is_read_only(self):
        pools.set_shared(self.factory.org, "warehouse", 6)
        models.db.session.commit()

        with mock.patch.object(settings, "QUERY_POOLS", {"warehouse": 3}):
            self.assertEqual(3, pools.budget("warehouse"))
            self.assertEqual("deployment", pools.pool_kind("warehouse"))

    def test_the_size_is_read_from_redis_and_rebuilt_when_missing(self):
        pools.set_shared(self.factory.org, "warehouse", 6)
        models.db.session.commit()
        self.assertEqual(6, pools.budget("warehouse"))

        with mock.patch.object(pools, "_config_from_db") as rebuilt:
            pools.budget("warehouse")
        rebuilt.assert_not_called()

        pools.forget_config()
        self.assertEqual(6, pools.budget("warehouse"))

    def test_a_name_nobody_made_follows_the_default_when_the_source_is_on(self):
        source = self.factory.create_data_source()
        source.options["query_pool"] = "nobody-made-this"
        source.options[pools.ENABLED_OPTION] = True

        self.assertEqual(pools.DEFAULT_SLOTS, pools.budget("nobody-made-this", source))
        self.assertEqual("undefined", pools.pool_kind("nobody-made-this"))


class TestTheLastHour(PoolTestCase):
    """Refusals counted once a query, and a sample a minute of what each pool holds. Redis only."""

    # PoolTestCase.clear drops every "pool:*" key, the samples and counts included.

    def test_a_query_refused_after_waiting_counts_once(self):
        pools.acquire("warehouse", "job-1", limit=1)
        pools.take("warehouse", "job-2", limit=1, wait=0.6)  # tries several times while it waits

        _, refused = pools.history("warehouse")
        self.assertEqual(1, sum(refused))
        self.assertEqual(1, refused[-1])

    def test_a_stopped_pool_counts_its_refusals(self):
        pools.take("vertica", "job-1", limit=pools.STOPPED)
        pools.take("vertica", "job-2", limit=pools.STOPPED)

        self.assertEqual(2, sum(pools.history("vertica")[1]))

    def test_the_minutes_sample_records_what_each_kind_holds(self):
        now = 1_800_000_000.0
        pools.acquire("warehouse", "job-1", weight=2, limit=8, feature="interactive", now=now)
        pools.acquire("warehouse", "job-2", weight=1, limit=8, feature="mcp", now=now)

        self.assertEqual(1, pools.sample_pools(now=now))
        usage, refused = pools.history("warehouse", now=now)

        self.assertEqual(pools.HISTORY_MINUTES, len(usage))
        self.assertEqual({"interactive": 2, "mcp": 1}, usage[-1])
        self.assertEqual({}, usage[0])
        self.assertEqual(pools.HISTORY_MINUTES, len(refused))

    def test_an_hour_on_the_oldest_minute_has_rolled_off(self):
        start = 1_800_000_000.0
        pools.acquire("warehouse", "job-1", limit=8, now=start)
        pools.sample_pools(now=start)

        usage, _ = pools.history("warehouse", now=start + 60 * pools.HISTORY_MINUTES)
        self.assertTrue(all(minute == {} for minute in usage))

    def test_a_pool_nobody_used_this_hour_is_not_sampled(self):
        start = 1_800_000_000.0
        pools.acquire("warehouse", "job-1", limit=8, now=start)

        self.assertEqual(0, pools.sample_pools(now=start + 60 * pools.HISTORY_MINUTES + 5))

    def test_the_overview_carries_the_hour_only_where_something_is_counted(self):
        limited = self.factory.create_data_source(
            name="Warehouse", options=ConfigurationContainer({"dbname": "x", "query_slots": 4})
        )
        unlimited = self.factory.create_data_source(name="Toy")
        with mock.patch.object(settings, "QUERY_SLOTS_DEFAULT", 0):
            found = {p["name"]: p for p in pools.overview([limited, unlimited])}

        mine = found[pools.pool_for(limited)]
        self.assertEqual(pools.HISTORY_MINUTES, len(mine["history"]))
        self.assertEqual(0, mine["refused_last_hour"])
        toy = found[pools.pool_for(unlimited)]
        self.assertIsNone(toy["history"])
        self.assertIsNone(toy["refused"])


class TestGuaranteesSetInTheApp(PoolTestCase):
    """One percentage per kind of work, for every pool; free slots go to whoever asks, in priority order."""

    def tearDown(self):
        pools.forget_config()
        super().tearDown()

    def guarantee(self, **made):
        pools.set_guarantees(self.factory.org, dict(pools.GUARANTEES, **made))
        models.db.session.commit()

    def fill(self, feature, count, limit=8):
        return len(
            [
                1
                for i in range(count)
                if pools.acquire("warehouse", "{}-{}".format(feature, i), limit=limit, feature=feature) is None
            ]
        )

    def test_the_defaults_keep_an_agent_to_what_nobody_above_needs(self):
        # 8 slots: people are guaranteed 4 and schedules 2, so an agent on an
        # idle pool may have the other 2.
        self.assertEqual(2, self.fill("mcp", 8))

    def test_a_kind_with_more_guaranteed_above_it_gets_less(self):
        self.guarantee(interactive=75, scheduled=25)
        self.assertEqual(0, self.fill("mcp", 8))

    def test_with_nothing_guaranteed_any_kind_may_use_every_free_slot(self):
        self.guarantee(interactive=0, scheduled=0, notebook=0, mcp=0)
        self.assertEqual(8, self.fill("mcp", 8))

    def test_people_may_use_what_lower_kinds_are_guaranteed(self):
        # Priority: a guarantee is held back only from the kinds below it.
        self.guarantee(interactive=0, scheduled=50)
        self.assertEqual(8, self.fill("interactive", 8))

    def test_a_deployment_table_wins_and_says_so(self):
        self.guarantee(interactive=10)
        with mock.patch.object(settings, "QUERY_POOL_SHARES", {"interactive": (60, 100), "mcp": (0, 25)}):
            made, set_in = pools.guarantees()
        self.assertEqual("deployment", set_in)
        self.assertEqual(60, made["interactive"])

    def test_a_pool_may_be_shared_its_own_way(self):
        # A pool for agents: AI clients guaranteed half of it, and the
        # default left alone for every other pool.
        pools.set_guarantees(self.factory.org, dict(interactive=20, scheduled=10, notebook=0, mcp=50), pool="agents")
        models.db.session.commit()

        # People are guaranteed 1 of 8 here (20%), schedules none: an agent
        # may have the other 7 -- where the default pool lets it have 2.
        got = [pools.acquire("agents", "a-{}".format(i), limit=8, feature="mcp") for i in range(8)]
        self.assertEqual(7, len([one for one in got if one is None]))
        self.assertEqual("pool", pools.guarantees("agents")[1])
        self.assertEqual(2, self.fill("mcp", 8))

    def test_putting_a_pool_back_on_the_default(self):
        pools.set_guarantees(self.factory.org, dict(interactive=0, scheduled=0, notebook=0, mcp=100), pool="agents")
        pools.set_guarantees(self.factory.org, None, pool="agents")
        models.db.session.commit()

        self.assertEqual("default", pools.guarantees("agents")[1])
