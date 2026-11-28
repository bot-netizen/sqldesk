"""
What a query will cost, from the engine's own planner -- `sqldesk.costs`.

Every engine is read the way its EXPLAIN actually prints, and every way of
not getting an answer ends in None rather than a refusal.
"""
import json
from unittest import mock

from sqldesk import costs
from sqldesk.utils.configuration import ConfigurationContainer
from tests import BaseTestCase


def answer(*rows):
    return {"rows": list(rows)}, None


class CostsTestCase(BaseTestCase):
    def source(self, kind, **options):
        return self.factory.create_data_source(
            name="Warehouse", type=kind, options=ConfigurationContainer(dict({"dbname": "test"}, **options))
        )


class TestTrino(CostsTestCase):
    """`EXPLAIN (TYPE IO, FORMAT JSON)`: what each table read is expected to return."""

    PLAN = """{
      "inputTableColumnInfos" : [ {
        "table" : { "catalog" : "tpch", "schemaTable" : { "schema" : "sf1", "table" : "orders" } },
        "estimate" : { "outputRowCount" : 1500000.0, "outputSizeInBytes" : 1.5E8, "cpuCost" : 1.5E8 }
      }, {
        "table" : { "catalog" : "tpch", "schemaTable" : { "schema" : "sf1", "table" : "customer" } },
        "estimate" : { "outputRowCount" : 150000.0, "outputSizeInBytes" : 2.5E7, "cpuCost" : 2.5E7 }
      } ],
      "estimate" : { "outputRowCount" : 1500000.0, "outputSizeInBytes" : 2.0E8, "cpuCost" : NaN }
    }"""

    def test_bytes_are_the_tables_read_added_up(self):
        asked = []
        found = costs.estimate(
            self.source("trino"), "select 1", lambda sql: asked.append(sql) or answer({"Query Plan": self.PLAN})
        )

        self.assertEqual("EXPLAIN (TYPE IO, FORMAT JSON) select 1", asked[0])
        self.assertEqual(costs.BYTES, found.unit)
        self.assertEqual(1.75e8, found.amount)
        self.assertEqual(1_500_000, found.rows)
        self.assertEqual(1_650_000, found.rows_read)
        self.assertEqual("166.9 MB scanned", found.described)

    def test_a_table_with_no_statistics_is_left_out_not_counted_as_nothing(self):
        plan = self.PLAN.replace("2.5E7", "NaN")
        found = costs.estimate(self.source("trino"), "select 1", lambda sql: answer({"Query Plan": plan}))

        self.assertEqual(1.5e8, found.amount)

    def test_zero_bytes_with_no_row_count_is_not_knowing_not_free(self):
        # count(*) reads no columns, so Trino says 0 bytes whatever the table;
        # with no row count beside it, that is not an estimate.
        plan = (
            '{"inputTableColumnInfos": [{"estimate": {"outputRowCount": "NaN", "outputSizeInBytes": 0.0}}],'
            ' "estimate": {"outputRowCount": 1.0}}'
        )
        plan = plan.replace('"NaN"', "NaN")
        self.assertIsNone(costs.estimate(self.source("trino"), "select 1", lambda sql: answer({"Query Plan": plan})))

    def test_no_statistics_anywhere_is_no_estimate(self):
        plan = self.PLAN.replace("1.5E8", "NaN").replace("2.5E7", "NaN")
        self.assertIsNone(costs.estimate(self.source("trino"), "select 1", lambda sql: answer({"Query Plan": plan})))

    def test_an_explain_that_failed_is_no_estimate(self):
        self.assertIsNone(
            costs.estimate(self.source("trino"), "select", lambda sql: (None, "line 1:7: mismatched input"))
        )


class TestVertica(CostsTestCase):
    """Plain `EXPLAIN`: lines of text, numbers abbreviated, the root step first."""

    LINES = [
        " QUERY PLAN DESCRIPTION: ",
        " ------------------------------",
        " EXPLAIN SELECT count(*) FROM big GROUP BY k;",
        " Access Path:",
        " +-GROUPBY HASH (LOCAL RESEGMENT GROUPS) [Cost: 74K, Rows: 1M (NO STATISTICS)] (PATH ID: 1)",
        " | +---> STORAGE ACCESS for big [Cost: 12K, Rows: 10M (NO STATISTICS)] (PATH ID: 2)",
    ]

    def test_the_root_step_is_the_query(self):
        found = costs.estimate(
            self.source("vertica"), "select 1", lambda sql: answer(*[{"QUERY PLAN": line} for line in self.LINES])
        )

        self.assertEqual(costs.COST, found.unit)
        self.assertEqual(74_000, found.amount)
        self.assertEqual(1_000_000, found.rows)

    def test_a_plan_with_no_step_is_no_estimate(self):
        self.assertIsNone(costs.estimate(self.source("vertica"), "x", lambda sql: answer({"QUERY PLAN": "nothing"})))


class TestPostgres(CostsTestCase):
    def test_cost_and_rows_from_the_top_of_the_plan(self):
        plan = [{"Plan": {"Total Cost": 1234.5, "Plan Rows": 99}}]
        found = costs.estimate(self.source("pg"), "select 1", lambda sql: answer({"QUERY PLAN": json.dumps(plan)}))

        self.assertEqual(1234.5, found.amount)
        self.assertEqual(99, found.rows)
        self.assertEqual("a plan cost of 1,234", found.described)


class TestEnginesWithoutAnEstimate(CostsTestCase):
    def test_are_not_asked(self):
        asked = []
        self.assertIsNone(costs.estimate(self.source("mysql"), "select 1", lambda sql: asked.append(sql)))
        self.assertEqual([], asked)
        self.assertIsNone(costs.unit_for(self.source("mysql")))

    def test_and_a_runner_that_raised_is_no_estimate(self):
        def broken(sql):
            raise RuntimeError("connection refused")

        self.assertIsNone(costs.estimate(self.source("pg"), "select 1", broken))


class TestTheLines(CostsTestCase):
    def test_asking_is_off_unless_a_data_source_sets_it(self):
        self.assertEqual(0, costs.confirm_above(self.source("trino")))
        self.assertEqual(5e11, costs.confirm_above(self.source("trino", confirm_cost_above=5e11)))

    def test_an_engine_without_estimates_never_asks(self):
        self.assertEqual(0, costs.confirm_above(self.source("mysql", confirm_cost_above=1)))

    def test_a_setting_that_is_not_a_number_is_none(self):
        self.assertEqual(0, costs.confirm_above(self.source("trino", confirm_cost_above="lots")))
        self.assertEqual(0, costs.cost_per_slot(self.source("trino", cost_per_slot=-5)))


class TestWeight(CostsTestCase):
    def test_one_slot_per_unit_of_estimate_rounded_up(self):
        self.assertEqual(3, costs.weight(costs.Estimate(250, costs.BYTES), 100, 8))

    def test_never_less_than_one(self):
        self.assertEqual(1, costs.weight(costs.Estimate(1, costs.BYTES), 100, 8))

    def test_never_more_than_the_whole_pool(self):
        # Or a query past the budget could never run at all.
        self.assertEqual(8, costs.weight(costs.Estimate(10_000, costs.BYTES), 100, 8))

    def test_without_an_estimate_or_a_rate_a_query_is_one(self):
        self.assertEqual(1, costs.weight(None, 100, 8))
        self.assertEqual(1, costs.weight(costs.Estimate(10_000, costs.BYTES), 0, 8))

    def test_one_carried_in_a_job_is_read_back(self):
        carried = costs.Estimate(5e9, costs.BYTES, rows=10).to_dict()
        self.assertEqual(5e9, costs.Estimate.from_dict(carried).amount)
        self.assertIsNone(costs.Estimate.from_dict({"unit": "dollars", "amount": 1}))
        self.assertIsNone(costs.Estimate.from_dict(None))


class TestConfirmationTokens(CostsTestCase):
    def test_a_token_is_good_for_its_own_query(self):
        token = costs.confirmation_token(1, 2, "select 1", now=1000)
        self.assertTrue(costs.confirmed(token, 1, 2, "select 1", now=1000))

    def test_and_for_nothing_else(self):
        token = costs.confirmation_token(1, 2, "select 1", now=1000)
        self.assertFalse(costs.confirmed(token, 1, 2, "select 2", now=1000))
        self.assertFalse(costs.confirmed(token, 9, 2, "select 1", now=1000))
        self.assertFalse(costs.confirmed(token, 1, 9, "select 1", now=1000))
        self.assertFalse(costs.confirmed(None, 1, 2, "select 1", now=1000))

    def test_it_lapses(self):
        token = costs.confirmation_token(1, 2, "select 1", now=1000)
        window = costs.CONFIRM_WINDOW_SECONDS
        self.assertTrue(costs.confirmed(token, 1, 2, "select 1", now=1000 + window))
        self.assertFalse(costs.confirmed(token, 1, 2, "select 1", now=1000 + 3 * window))

    def test_it_depends_on_the_secret(self):
        token = costs.confirmation_token(1, 2, "select 1", now=1000)
        with mock.patch("sqldesk.settings.SECRET_KEY", "another"):
            self.assertFalse(costs.confirmed(token, 1, 2, "select 1", now=1000))
