"""
What a query will cost, before it runs -- from the engine's own planner.

Only when somebody asks. An estimate is a second round trip to the warehouse,
so nothing here runs on every query: the editor estimates when its "Estimate
cost first" box is ticked -- a box it shows only on data sources an
administrator has offered it on (`estimate_cost`, off on every source until
then) -- MCP when an administrator has set a threshold for the data source,
and a query pool weighs a query by an estimate it already carries rather than
running one to find out.

A cost model of our own would be a second opinion about a question the engine
answers authoritatively, wrong in ways nobody could predict, and it would have
to be written again for every connector. So the estimate is always the
engine's, and an engine that gives none is simply not estimated:

- **Trino** gives bytes from `EXPLAIN (TYPE IO, FORMAT JSON)`: the size of
  what each table read is expected to return, after the filters it can push
  down.
- **BigQuery** gives bytes from a dry run, which is exactly what it bills.
- **Postgres and its family** give a plan cost from `EXPLAIN (FORMAT JSON)`,
  in units of "a sequential page fetch" -- comparable across queries on one
  database, meaningless across two.
- **Vertica** gives a plan cost and a row count from `EXPLAIN`.

None means "no answer", and no answer is never a refusal: an engine with no
estimate, an EXPLAIN that failed because the SQL is wrong, statistics nobody
gathered. In every one of those the right thing is to let the query run.
"""
import hashlib
import hmac
import json
import logging
import math
import re
import time

from sqldesk import settings

logger = logging.getLogger(__name__)

#: Engines whose `EXPLAIN (FORMAT JSON)` gives a plan cost.
PLAN_COST_TYPES = {"pg", "redshift", "cockroach", "risingwave", "timescaledb", "greenplum"}
#: BigQuery prices by bytes scanned, and a dry run reports them exactly.
DRY_RUN_TYPES = {"bigquery"}
#: Trino's IO plan estimates what each table read returns, in bytes.
IO_PLAN_TYPES = {"trino"}
#: Vertica prints a cost and a row estimate on every step of its plan.
VERTICA_TYPES = {"vertica"}

BYTES = "bytes"
COST = "cost"

#: Options on a data source, beside its connection settings.
CONFIRM_OPTION = "confirm_cost_above"
PER_SLOT_OPTION = "cost_per_slot"
#: Whether the editor offers "Estimate cost first" on this source.
OFFER_OPTION = "estimate_cost"


def unit_for(source):
    """The unit this engine estimates in, or None when it gives no estimate."""
    if source.type in IO_PLAN_TYPES or source.type in DRY_RUN_TYPES:
        return BYTES
    if source.type in PLAN_COST_TYPES or source.type in VERTICA_TYPES:
        return COST
    return None


class Estimate:
    """
    What the engine said.

    Carries the unit with the number, because "4.2 million" means nothing on
    its own and a byte count and a plan cost are not comparable.
    """

    def __init__(self, amount, unit, rows=None, rows_read=None):
        self.amount = float(amount)
        self.unit = unit
        #: Rows the query returns, where the engine says.
        self.rows = rows
        #: Rows it reads from its tables, where the engine says -- the figure
        #: that matters for `count(*)` over a big table, which returns one row
        #: and reads no column data at all.
        self.rows_read = rows_read

    @property
    def described(self):
        return describe(self.amount, self.unit)

    def to_dict(self):
        return {
            "amount": self.amount,
            "unit": self.unit,
            "rows": self.rows,
            "rows_read": self.rows_read,
            "described": self.described,
        }

    @classmethod
    def from_dict(cls, value):
        """One carried in a job's metadata, or None if it is not one."""
        try:
            if value and value.get("unit") in (BYTES, COST):
                return cls(value["amount"], value["unit"], value.get("rows"), value.get("rows_read"))
        except (AttributeError, KeyError, TypeError, ValueError):
            pass
        return None


def describe(amount, unit):
    if unit == BYTES:
        for suffix, size in (("PB", 1024**5), ("TB", 1024**4), ("GB", 1024**3), ("MB", 1024**2)):
            if amount >= size:
                return "{:.1f} {} scanned".format(amount / size, suffix)
        return "{:,.0f} bytes scanned".format(amount)
    return "a plan cost of {:,.0f}".format(amount)


def _number(option):
    try:
        value = float(option)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def offered(source):
    """
    Whether people may ask for an estimate on this source before running.

    The administrator's choice, per data source, and off until they make it:
    an estimate is an EXPLAIN against their warehouse, and on some engines a
    planner that is not free. Never on an engine that gives no estimate.
    """
    if unit_for(source) is None:
        return False
    value = (source.options or {}).get(OFFER_OPTION)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def confirm_above(source):
    """
    Past what estimate an agent must ask its person first, in the engine's unit.

    0 means never ask -- and then MCP does not estimate at all. Set per data
    source by an administrator; there is no default, because a plan cost means
    something only on the database it came from, and an EXPLAIN in front of
    every agent query is a cost nobody chose.
    """
    if unit_for(source) is None:
        return 0
    return _number((source.options or {}).get(CONFIRM_OPTION)) or 0


def cost_per_slot(source):
    """How much estimate one pool slot stands for, or 0 to count every query as one."""
    if unit_for(source) is None:
        return 0
    return _number((source.options or {}).get(PER_SLOT_OPTION)) or 0


def weight(estimate, per_slot, limit):
    """
    How many of a pool's slots a query takes.

    One for every `per_slot` of estimate, never less than one -- a query is at
    least a query -- and never more than the whole pool, or a query past the
    budget could never run at all. A query with no estimate weighs one: it is
    not worth an EXPLAIN to find out.
    """
    if estimate is None or not per_slot or per_slot <= 0:
        return 1
    slots = max(1, int(math.ceil(estimate.amount / per_slot)))
    if limit and limit > 0:
        slots = min(slots, limit)
    return slots


def estimate(source, sql, run):
    """
    Ask the engine what this will cost. Returns an `Estimate` or None.

    `run(statement)` runs SQL and returns `(data, error)` -- passed in, because
    the caller is the one that knows where it may touch the warehouse. The
    caller has already established the SQL is a read: `EXPLAIN` in front of a
    statement that is not would, on some engines, execute it.
    """
    try:
        if source.type in IO_PLAN_TYPES:
            return _trino_io(source, sql, run)
        if source.type in DRY_RUN_TYPES:
            return _dry_run_bytes(source, sql)
        if source.type in PLAN_COST_TYPES:
            return _plan_cost(source, sql, run)
        if source.type in VERTICA_TYPES:
            return _vertica_plan(source, sql, run)
    except Exception:
        # An estimate is advice. Failing to get one is never a reason to stop
        # a query.
        logger.warning("could not estimate a query on %s", source.name, exc_info=True)
    return None


def _rows_of(result):
    data = getattr(result, "data", result)
    if isinstance(data, str):
        data = json.loads(data)
    return (data or {}).get("rows") or []


def _first_value(result):
    rows = _rows_of(result)
    if not rows:
        return None
    return list(rows[0].values())[0]


def _finite(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def _trino_io(source, sql, run):
    """
    Bytes Trino expects to read, from its IO plan.

    The sum over every table the query reads of what that read is estimated to
    return. A table with no statistics is NaN there; if no table has any, there
    is no estimate -- not an estimate of zero.
    """
    result, error = run("EXPLAIN (TYPE IO, FORMAT JSON) {}".format(sql))
    if error or not result:
        logger.debug("no IO plan from %s: %s", source.name, error)
        return None
    plan = _first_value(result)
    if isinstance(plan, str):
        # Trino writes an unknown estimate as a bare NaN, which this accepts.
        plan = json.loads(plan)
    if not isinstance(plan, dict):
        return None
    tables = [(table or {}).get("estimate") or {} for table in plan.get("inputTableColumnInfos") or []]
    known, read = [], []
    for table in tables:
        size, rows_in = _finite(table.get("outputSizeInBytes")), _finite(table.get("outputRowCount"))
        # Zero bytes with no row count is Trino not knowing, not a free read:
        # count(*) reads no column data, so its size is 0 whatever the table.
        # Found against tpch sf100, where it said "0 bytes" for 600M rows.
        if size is None or (size == 0 and rows_in is None):
            continue
        known.append(size)
        if rows_in is not None:
            read.append(rows_in)
    if not known:
        return None
    rows = _finite((plan.get("estimate") or {}).get("outputRowCount"))
    return Estimate(
        sum(known),
        BYTES,
        rows=int(rows) if rows is not None else None,
        rows_read=int(sum(read)) if read else None,
    )


def _plan_cost(source, sql, run):
    """The plan's total cost, from `EXPLAIN (FORMAT JSON)` -- not the text plan, which varies by locale."""
    result, error = run("EXPLAIN (FORMAT JSON) {}".format(sql))
    if error or not result:
        logger.debug("no plan cost for %s: %s", source.name, error)
        return None
    plan = _first_value(result)
    if plan is None:
        return None
    if isinstance(plan, str):
        plan = json.loads(plan)
    if isinstance(plan, list):
        plan = plan[0]
    top = plan["Plan"]
    rows = _finite(top.get("Plan Rows"))
    return Estimate(float(top["Total Cost"]), COST, rows=int(rows) if rows is not None else None)


#: `[Cost: 1K, Rows: 10M (NO STATISTICS)]` on a step of Vertica's plan.
VERTICA_STEP = re.compile(r"\[Cost:\s*([\d.]+)\s*([KMBGT]?)\s*,\s*Rows:\s*([\d.]+)\s*([KMBGT]?)", re.IGNORECASE)
_SCALE = {"": 1, "K": 1e3, "M": 1e6, "B": 1e9, "G": 1e9, "T": 1e12}


def _vertica_plan(source, sql, run):
    """
    The cost and rows on the first step of Vertica's plan, which is the root.

    Vertica prints its plan as lines of text and abbreviates its numbers (`1K`,
    `10M`); the first `[Cost: ..., Rows: ...]` is the whole query's.
    """
    result, error = run("EXPLAIN {}".format(sql))
    if error or not result:
        logger.debug("no plan from %s: %s", source.name, error)
        return None
    for row in _rows_of(result):
        for value in row.values():
            match = VERTICA_STEP.search(str(value))
            if match:
                cost = float(match.group(1)) * _SCALE[match.group(2).upper()]
                rows = float(match.group(3)) * _SCALE[match.group(4).upper()]
                return Estimate(cost, COST, rows=int(rows))
    return None


def _dry_run_bytes(source, sql):
    """Bytes BigQuery says it would scan, through the runner's own client."""
    asker = getattr(source.query_runner, "dry_run_bytes", None)
    if asker is None:
        # A runner that has not been taught: the normal state, said quietly.
        logger.debug("%s has no dry run", source.type)
        return None
    try:
        amount = asker(sql)
    except Exception:
        # A fault, unlike the above: silence would be an estimate that quietly
        # stopped being made.
        logger.warning("a BigQuery dry run failed for %s", source.name, exc_info=True)
        return None
    return Estimate(amount, BYTES) if amount is not None else None


# -- Asking a person, from somewhere that cannot show a dialog --------------

#: How long a confirmation stays good: this window and the one before it.
CONFIRM_WINDOW_SECONDS = 15 * 60


def _signature(user_id, source_id, sql, window):
    digest = hashlib.sha256((sql or "").encode("utf-8")).hexdigest()
    message = "{}:{}:{}:{}".format(user_id, source_id, window, digest).encode("utf-8")
    key = (settings.SECRET_KEY or "").encode("utf-8")
    return hmac.new(key, message, hashlib.sha256).hexdigest()[:32]


def confirmation_token(user_id, source_id, sql, now=None):
    """
    A token naming this query, for this person, on this data source.

    An agent cannot show a dialog, so it is handed this with the estimate and
    told to ask; running the query again with it is the "yes". Bound to the
    exact SQL, so a yes to one query is not a yes to a bigger one, and it
    lapses within half an hour.
    """
    window = int((now if now is not None else time.time()) // CONFIRM_WINDOW_SECONDS)
    return _signature(user_id, source_id, sql, window)


def confirmed(token, user_id, source_id, sql, now=None):
    if not token or not isinstance(token, str):
        return False
    window = int((now if now is not None else time.time()) // CONFIRM_WINDOW_SECONDS)
    return any(hmac.compare_digest(token, _signature(user_id, source_id, sql, w)) for w in (window, window - 1))
