"""
What a query used, once it has run -- and what that cost, where somebody said.

The other half of `sqldesk.costs`. An estimate is the engine's guess before a
run, and costs a round trip; this is the engine's own account afterwards, and
costs nothing, because the engines that keep one hand it back with the
result:

- **Trino** reports, on every response of its protocol, the CPU time its
  workers spent, the rows and bytes its table scans read, its peak memory,
  and how long the query queued and ran. The last response carries the
  totals. (`query_runner/trino.py` puts them on the result.)
- **BigQuery, Athena, Azure Data Explorer, CloudWatch** report the bytes
  they scanned, as `data_scanned` -- which the page has long shown.

An engine that keeps no such account is not asked for one: a second query
after every query, to find out what the first one cost, is the very thing an
estimate's opt-in exists to avoid.

**Money is the administrator's to state, never ours to guess.** A data source
may carry a price per CPU hour and a price per TB read -- whatever their
contract says, a Starburst credit or a BigQuery on-demand rate turned into
that unit. With one set, a result says roughly what it cost at that price.
With none, it shows what was used and no money at all, because a figure we
invented would be read as a bill.
"""

import logging
import math

logger = logging.getLogger(__name__)

#: Options on a data source, beside its pool and cost settings.
#: Whether a run's usage is shown -- on unless an administrator turns it off,
#: because it costs nothing: the engine sends it with the result.
SHOW_OPTION = "show_usage"
PRICE_PER_CPU_HOUR = "price_per_cpu_hour"
PRICE_PER_TB = "price_per_tb_read"
CURRENCY = "price_currency"
DEFAULT_CURRENCY = "$"

#: A TB here is 1024^4 bytes -- the TiB BigQuery and Athena bill by.
TB = 1024**4
CPU_HOUR_MS = 3600 * 1000

#: What an engine's account can contain, for the page to know what to offer.
CPU = "cpu"
BYTES = "bytes"


def from_trino(stats, query_id=None, complete=True):
    """
    The usage Trino reported, from `cursor.stats` after the last page.

    `complete` is False when the result was cut short and the rest cancelled:
    the figures are then what was spent until the cancel, and the page says
    so rather than presenting a partial account as the whole of it.
    """
    if not isinstance(stats, dict):
        return None

    def number(key):
        value = stats.get(key)
        return value if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0 else None

    found = {
        "cpu_ms": number("cpuTimeMillis"),
        "wall_ms": number("wallTimeMillis"),
        "elapsed_ms": number("elapsedTimeMillis"),
        "queued_ms": number("queuedTimeMillis"),
        # What the table scans took in -- Trino's own "input" figure, which is
        # what its web UI shows. Physical bytes are kept beside it: for a file
        # format that skips what it can, they are what storage was asked for.
        "rows_read": number("processedRows"),
        "bytes_read": number("processedBytes"),
        "physical_bytes": number("physicalInputBytes"),
        "peak_memory_bytes": number("peakMemoryBytes"),
        "spilled_bytes": number("spilledBytes"),
        "nodes": number("nodes"),
    }
    found = {key: value for key, value in found.items() if value is not None}
    if not found:
        return None
    found["engine"] = "trino"
    if query_id:
        found["engine_query_id"] = query_id
    found["complete"] = bool(complete)
    return found


def _number(option):
    try:
        value = float(option)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def prices(source):
    """`(per_cpu_hour, per_tb, currency)` as an administrator set them; None where unset."""
    options = source.options or {}
    currency = str(options.get(CURRENCY) or "").strip()[:8] or DEFAULT_CURRENCY
    return _number(options.get(PRICE_PER_CPU_HOUR)), _number(options.get(PRICE_PER_TB)), currency


def bytes_read(metadata):
    usage = metadata.get("usage") or {}
    for value in (usage.get("bytes_read"), metadata.get("data_scanned")):
        if isinstance(value, (int, float)) and value >= 0:
            return value
    return None


def shown(source):
    """Whether this source's results say what they used. On until turned off."""
    value = (source.options or {}).get(SHOW_OPTION)
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no", "off")
    return value is not False


def account(source, data):
    """
    What the worker does with a result's usage before it is stored: priced
    where the data source shows it, taken off entirely where it does not --
    so a source an administrator turned it off on says nothing about it,
    on the page or to an agent. Changes `data` in place and returns it.
    """
    if not isinstance(data, dict):
        return data
    try:
        showing = shown(source)
    except Exception:
        logger.warning("could not read show_usage on %s", getattr(source, "name", "?"), exc_info=True)
        showing = True
    if not showing:
        metadata = data.get("metadata")
        if isinstance(metadata, dict):
            for key in ("usage", "price", "data_scanned"):
                metadata.pop(key, None)
            if not metadata:
                data.pop("metadata", None)
        return data
    return price(source, data)


def price(source, data):
    """
    Put what this result cost on it, at the data source's own prices.

    Only when a price is set and the engine reported what that price is per:
    a price per CPU hour on an engine that reports no CPU says nothing, rather
    than a cost of zero. Both, where both are set and reported, add up -- a
    contract that charges for compute and for scanning charges for both.
    Changes `data` in place and returns it.
    """
    if not isinstance(data, dict):
        return data
    try:
        per_cpu_hour, per_tb, currency = prices(source)
    except Exception:
        logger.warning("could not read the prices of %s", getattr(source, "name", "?"), exc_info=True)
        return data
    if per_cpu_hour is None and per_tb is None:
        return data
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        return data

    amount, parts = 0.0, []
    cpu_ms = (metadata.get("usage") or {}).get("cpu_ms")
    if per_cpu_hour is not None and isinstance(cpu_ms, (int, float)):
        amount += cpu_ms / CPU_HOUR_MS * per_cpu_hour
        parts.append(CPU)
    scanned = bytes_read(metadata)
    if per_tb is not None and scanned is not None:
        amount += scanned / TB * per_tb
        parts.append(BYTES)
    if not parts:
        return data
    metadata["price"] = {"amount": amount, "currency": currency, "for": parts}
    return data


def reported_by(runner_class):
    """What an engine's account holds: CPU, bytes, both, or nothing."""
    return tuple(getattr(runner_class, "usage_reported", ()) or ())


def describe(metadata):
    """One line for a model to read: what the query used, and its price where set."""
    if not isinstance(metadata, dict):
        return None
    usage = metadata.get("usage") or {}
    said = []
    if usage.get("cpu_ms") is not None:
        said.append("CPU {}".format(_duration(usage["cpu_ms"])))
    scanned = bytes_read(metadata)
    rows = usage.get("rows_read")
    if scanned == 0 and rows:
        # Rows with no bytes: a connector that generates its data (Trino's
        # tpch) or reads no column data. "0 bytes" would read as free.
        said.append("read {:,} rows".format(int(rows)))
    elif scanned is not None:
        said.append("read {}{}".format(_size(scanned), " ({:,} rows)".format(int(rows)) if rows is not None else ""))
    if usage.get("peak_memory_bytes") is not None:
        said.append("peak memory {}".format(_size(usage["peak_memory_bytes"])))
    if not said:
        return None
    line = "Used: " + ", ".join(said)
    found = metadata.get("price")
    if isinstance(found, dict) and isinstance(found.get("amount"), (int, float)):
        money = _money(found["amount"], found.get("currency"))
        line += ", {} at this data source's prices".format(money if money.startswith("less") else "about " + money)
    if usage and not usage.get("complete", True):
        line += " (until the rest was cancelled)"
    return line + "."


def _duration(ms):
    seconds = ms / 1000.0
    if seconds < 1:
        return "{:.0f} ms".format(ms)
    if seconds < 60:
        return "{:.1f} s".format(seconds)
    minutes, seconds = divmod(int(round(seconds)), 60)
    if minutes < 60:
        return "{} m {} s".format(minutes, seconds)
    hours, minutes = divmod(minutes, 60)
    return "{} h {} m".format(hours, minutes)


def _size(amount):
    for suffix, size in (("TB", 1024**4), ("GB", 1024**3), ("MB", 1024**2), ("KB", 1024)):
        if amount >= size:
            return "{:.1f} {}".format(amount / size, suffix)
    return "{:,.0f} bytes".format(amount)


def _money(amount, currency):
    currency = (currency or DEFAULT_CURRENCY).strip()
    # "$0.08" but "CAD 0.08": a code is a word, a symbol is not.
    if currency[-1:].isalpha():
        currency += " "
    if 0 < amount < 0.01:
        return "less than {}0.01".format(currency)
    return "{}{:,.2f}".format(currency, amount)
