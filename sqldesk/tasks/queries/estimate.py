"""
A query's cost before it runs, worked out on a worker when somebody asks.

On a worker for the same reason a query is: the web tier does not touch a
warehouse. And only when asked -- the editor's "Estimate cost first" box, or
MCP's line -- because an EXPLAIN is a round trip to the warehouse that most
runs do not need.

The answer is kept for a few minutes against the data source and the exact
text, so the run that follows can be weighed in its query pool by it without
asking the warehouse a second time.
"""
import json

from sqldesk import costs, models, redis_connection
from sqldesk.utils import gen_query_hash
from sqldesk.worker import get_job_logger

logger = get_job_logger(__name__)

#: How long an estimate is kept for the run it was asked for.
REMEMBER_SECONDS = 15 * 60


def _key(data_source_id, query_text):
    return "query_cost:{}:{}".format(data_source_id, gen_query_hash(query_text))


def remember(data_source_id, query_text, estimate):
    if estimate is None:
        return
    try:
        redis_connection.set(_key(data_source_id, query_text), json.dumps(estimate.to_dict()), ex=REMEMBER_SECONDS)
    except Exception:
        logger.warning("could not keep a query's estimate", exc_info=True)


def remembered(data_source_id, query_text):
    """The estimate asked for this exact text lately, or None. Never asks the warehouse."""
    try:
        raw = redis_connection.get(_key(data_source_id, query_text))
    except Exception:
        return None
    if not raw:
        return None
    try:
        return costs.Estimate.from_dict(json.loads(raw))
    except (TypeError, ValueError):
        return None


def _priced(source):
    """`estimate -> "CAD 0.06" | None`, with the source's prices read now, while it is in the session."""
    from sqldesk import usage

    _, per_tb, currency = usage.prices(source)

    def price(found):
        if found.unit != costs.BYTES or not per_tb:
            return None
        return usage._money(found.amount / usage.TB * per_tb, currency)

    return price


def estimate_query(query_text, data_source_id, user_id):
    """
    The engine's estimate for `query_text`, as a dict, or None for no answer.

    Never raises: an estimate is advice, and the editor runs the query anyway
    when there is none.
    """
    try:
        source = models.DataSource.query.get(data_source_id)
        user = models.User.query.get(user_id) if user_id else None
        if source is None:
            return None
        runner = source.query_runner
        price = _priced(source)
        # Nothing below needs the database, and a transaction left open while
        # the warehouse plans is one Postgres ends after a minute (bug-162).
        models.db.session.close()

        def run(statement):
            return runner.run_query(statement, user)

        found = costs.estimate(source, query_text, run)
        remember(data_source_id, query_text, found)
        if found is None:
            return None
        answer = found.to_dict()
        # What it would cost at this source's price, where the engine
        # estimates the data a query reads and a price is set.
        answer["priced"] = price(found)
        return answer
    except Exception:
        logger.warning("estimating a query on data source %s failed", data_source_id, exc_info=True)
        return None
    finally:
        # Like a query's own job: nothing held across a warehouse's time.
        models.db.session.close()
