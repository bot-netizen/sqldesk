"""
What a query will cost, before a model runs it -- and what to do about it.

A model exploring a warehouse writes queries nobody reviewed. Most are cheap;
the expensive ones are expensive in a way that shows up on a bill or on
somebody else's dashboard, and by the time either happens the model has moved
on. Two lines can be drawn, both against **the engine's own** estimate
(`sqldesk.costs`), never a guess from the SQL:

- **A ceiling**, install-wide (`SQLDESK_MCP_MAX_QUERY_COST`, `..._BYTES`):
  past it the query is refused, whoever asks.
- **A question**, per data source (`ask_ai_above`, money at its price per TB
  read, so only on engines that estimate bytes): past it the model is
  handed the estimate and a token, told to ask its person, and the query runs
  only when it comes back with the token. Iqbal's words: "every MCP ask should
  analyze and ask user if he is okay with cost if it is crazy high."

With neither set, nothing is estimated at all: an EXPLAIN in front of every
agent query is a cost nobody chose. Every engine without an estimate is
unaffected -- refusing on a number we had to invent would be worse than not
refusing.
"""

from sqldesk import costs, settings

#: Kept for callers that ask which engines are estimated.
PLAN_COST_TYPES = costs.PLAN_COST_TYPES
BYTES_TYPES = costs.DRY_RUN_TYPES | costs.IO_PLAN_TYPES


class Estimate(costs.Estimate):
    """What the engine said, against the ceiling and the line where to ask."""

    def __init__(self, amount, unit, ceiling, rows=None, confirm_above=0, rows_read=None, line=None, priced=None):
        super().__init__(amount, unit, rows=rows, rows_read=rows_read)
        self.ceiling = ceiling
        self.confirm_above = confirm_above
        #: The line as the administrator set it, in money, for the question.
        self.line = line
        #: The estimate in money at the source's price, "CAD 6.12", where there is one.
        self.priced = priced

    @property
    def over(self):
        return self.ceiling > 0 and self.amount > self.ceiling

    @property
    def asks(self):
        """Past the data source's line: run only once the person has said yes."""
        return self.confirm_above > 0 and self.amount > self.confirm_above

    def refusal(self):
        """
        Why this query was not run, in words a model can act on.

        It says the figure and the ceiling, so the next thing the model writes
        can be narrower rather than another guess -- and it says which unit,
        because a model told "too expensive" has nothing to aim at.
        """
        return (
            "Not run: the engine estimates {} and the limit for AI clients is {}. "
            "Narrow it -- fewer columns, a shorter period, or an aggregate instead of rows -- "
            "and ask again. `explain_query` shows the plan.".format(self.described, self.described_ceiling)
        )

    def question(self, source_name, token):
        """
        What the model is told when the person must decide.

        Phrased for the model to pass on, with the figure, the line, and the
        exact way to say yes -- and the instruction not to say it on their
        behalf, which a token cannot enforce but can make unmistakable.
        """
        if self.rows_read:
            rows = ", reading about {},".format(_rows(self.rows_read))
        else:
            rows = ", returning about {},".format(_rows(self.rows)) if self.rows else ""
        figure = self.described
        if self.priced:
            # "about CAD 6.00", but never "about less than CAD 0.01".
            figure = "{} ({}{})".format(
                self.described, "" if self.priced.startswith("less") else "about ", self.priced
            )
        return (
            "Not run yet: {source} estimates {figure}{rows} for this query, above the {line} a query this data "
            "source asks a person about. Ask the user whether to run it, telling them that figure. Only if "
            "they say yes, call run_query again with the same sql and data_source and "
            '"confirm": "{token}". Do not confirm on their behalf. To avoid the question, narrow the '
            "query -- fewer columns, a shorter period, or an aggregate instead of rows."
        ).format(
            source=source_name,
            figure=figure,
            rows=rows,
            line=self.line or costs.describe(self.confirm_above, self.unit),
            token=token,
        )

    @property
    def described_ceiling(self):
        return costs.describe(self.ceiling, self.unit)


def _rows(count):
    return "{:,} {}".format(count, "row" if count == 1 else "rows")


def ceiling_for(source):
    """The ceiling in this engine's own unit, or 0 for no ceiling."""
    unit = costs.unit_for(source)
    if unit == costs.COST:
        return settings.MCP_MAX_QUERY_COST
    if unit == costs.BYTES:
        return settings.MCP_MAX_QUERY_BYTES
    return 0


def estimate(source, sql, run):
    """
    Ask the engine what this will cost. Returns an `Estimate` or None.

    `run` is how to run SQL -- passed in rather than reached for, because the
    caller is the one that knows to do it on a worker rather than in the web
    process.

    None means "no answer", and no answer must never be a refusal. An engine
    that has no estimate, no line drawn, an EXPLAIN that failed because the SQL
    is wrong: all end here, and in all of them the right next step is to let
    the query run and fail on its own terms.
    """
    ceiling = ceiling_for(source)
    confirm = costs.confirm_above(source)
    if ceiling <= 0 and confirm <= 0:
        return None
    found = costs.estimate(source, sql, run)
    if found is None:
        return None
    return Estimate(
        found.amount,
        found.unit,
        ceiling,
        rows=found.rows,
        confirm_above=confirm,
        rows_read=found.rows_read,
        line=costs.confirm_line(source) if confirm else None,
        priced=_priced(source, found) if confirm else None,
    )


def _priced(source, found):
    from sqldesk import usage

    _, per_tb, currency = usage.prices(source)
    if found.unit != costs.BYTES or not per_tb:
        return None
    return usage._money(found.amount / usage.TB * per_tb, currency)
