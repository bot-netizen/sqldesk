"""
What a query used once it ran, and what that cost at the administrator's prices.

Pure functions over a result's metadata, so no database: what Trino reported
is tested in tests/query_runner/test_trino_values.py, and the worker calling
`price` with the real result in the execution tests.
"""
from types import SimpleNamespace
from unittest import TestCase

from sqldesk import usage

TRINO = {"cpu_ms": 2 * 3600 * 1000, "bytes_read": 2 * 1024**4, "rows_read": 600, "complete": True}


def source(**options):
    return SimpleNamespace(name="Lake", options=options)


def result(**metadata):
    return {"columns": [], "rows": [], "metadata": metadata}


class TestPricing(TestCase):
    def test_no_price_set_no_money(self):
        data = usage.price(source(), result(usage=dict(TRINO)))
        self.assertNotIn("price", data["metadata"])

    def test_cpu_hours_at_the_price_per_cpu_hour(self):
        data = usage.price(source(price_per_cpu_hour=0.5), result(usage=dict(TRINO)))
        self.assertAlmostEqual(1.0, data["metadata"]["price"]["amount"])
        self.assertEqual(["cpu"], data["metadata"]["price"]["for"])

    def test_both_prices_add_up(self):
        data = usage.price(source(price_per_cpu_hour=0.5, price_per_tb_read=5), result(usage=dict(TRINO)))
        self.assertAlmostEqual(11.0, data["metadata"]["price"]["amount"])
        self.assertEqual("$", data["metadata"]["price"]["currency"])

    def test_bigquerys_bytes_scanned_are_priced_per_tb(self):
        data = usage.price(source(price_per_tb_read=6.25, price_currency="CAD "), result(data_scanned=1024**4 // 2))
        self.assertAlmostEqual(3.125, data["metadata"]["price"]["amount"])
        self.assertEqual("CAD", data["metadata"]["price"]["currency"])

    def test_a_price_for_something_the_engine_did_not_report_is_no_price_not_zero(self):
        data = usage.price(source(price_per_cpu_hour=0.5), result(data_scanned=1024**4))
        self.assertNotIn("price", data["metadata"])

    def test_a_result_with_no_account_is_left_alone(self):
        data = {"columns": [], "rows": []}
        self.assertEqual({"columns": [], "rows": []}, usage.price(source(price_per_cpu_hour=1), data))

    def test_a_price_that_is_not_a_positive_number_is_unset(self):
        for bad in ("cheap", -1, 0, float("nan")):
            data = usage.price(source(price_per_cpu_hour=bad), result(usage=dict(TRINO)))
            self.assertNotIn("price", data["metadata"], bad)


class TestFromTrino(TestCase):
    def test_what_trino_does_not_say_is_left_out_not_zero(self):
        used = usage.from_trino({"cpuTimeMillis": 5, "processedBytes": float("nan"), "nodes": -1})
        self.assertEqual({"cpu_ms": 5, "engine": "trino", "complete": True}, used)

    def test_no_stats_no_usage(self):
        self.assertIsNone(usage.from_trino(None))
        self.assertIsNone(usage.from_trino({"state": "FINISHED"}))


class TestTheLineAModelReads(TestCase):
    def test_it_says_cpu_what_was_read_and_the_money(self):
        metadata = {"usage": dict(TRINO, peak_memory_bytes=1024**3), "price": {"amount": 1.234, "currency": "$"}}
        self.assertEqual(
            "Used: CPU 2 h 0 m, read 2.0 TB (600 rows), peak memory 1.0 GB, about $1.23 at this data source's prices.",
            usage.describe(metadata),
        )

    def test_a_tiny_amount_is_not_rounded_to_free(self):
        metadata = {"usage": {"cpu_ms": 850}, "price": {"amount": 0.0004, "currency": "$"}}
        self.assertEqual("Used: CPU 850 ms, less than $0.01 at this data source's prices.", usage.describe(metadata))

    def test_a_currency_code_is_spaced_and_a_symbol_is_not(self):
        said = usage.describe({"usage": {"cpu_ms": 5000}, "price": {"amount": 0.5, "currency": "CAD"}})
        self.assertIn("about CAD 0.50", said)

    def test_rows_read_with_no_bytes_says_the_rows_not_zero_bytes(self):
        # Found live: Trino's tpch connector generates its data and reports
        # 6,001,215 rows and 0 bytes for lineitem.
        said = usage.describe({"usage": {"cpu_ms": 2800, "bytes_read": 0, "rows_read": 6001215}})
        self.assertEqual("Used: CPU 2.8 s, read 6,001,215 rows.", said)

    def test_cut_short_is_said(self):
        self.assertIn("until the rest was cancelled", usage.describe({"usage": {"cpu_ms": 61000, "complete": False}}))

    def test_nothing_reported_nothing_said(self):
        self.assertIsNone(usage.describe({}))
        self.assertIsNone(usage.describe(None))


class TestTheSwitch(TestCase):
    def test_on_unless_turned_off(self):
        self.assertTrue(usage.shown(source()))
        self.assertTrue(usage.shown(source(show_usage=True)))
        self.assertFalse(usage.shown(source(show_usage=False)))
        self.assertFalse(usage.shown(source(show_usage="false")))

    def test_on_a_result_is_priced(self):
        data = usage.account(source(price_per_cpu_hour=0.5), result(usage=dict(TRINO)))
        self.assertIn("price", data["metadata"])

    def test_off_takes_every_figure_off_the_result_before_it_is_stored(self):
        data = result(usage=dict(TRINO), data_scanned=5)
        data = usage.account(source(show_usage=False, price_per_cpu_hour=0.5), data)
        self.assertNotIn("metadata", data)

    def test_off_leaves_what_a_runner_put_there_for_other_reasons(self):
        data = usage.account(source(show_usage=False), result(usage=dict(TRINO), other="kept"))
        self.assertEqual({"other": "kept"}, data["metadata"])
