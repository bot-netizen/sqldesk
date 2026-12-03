"""
Running one cell, and saying beforehand when it cannot run.

A SQL cell is one of two things, and which one it is follows from whether it
names a data source:

- **It queries a data source.** The ordinary path: the runner the data source
  already has, under the permissions it already has. The full result becomes
  this cell's handoff; a truncated slice becomes what the page shows.
- **It reads earlier cells.** Then it runs inside the notebook's own store,
  where those cells' handoffs are tables -- and its result never leaves DuckDB,
  because `CREATE TABLE AS` can join two of them without a row passing through
  Python.

It cannot be both. A warehouse has never heard of cell `orders`, and we are not
going to push four million rows into it to pretend otherwise. The refusal says
so in a sentence, before the cell runs, which is the rule from the design: *"a
cell says why it cannot run before it is run"* -- Zeppelin's failure mode is
discovering the limits by hitting them.

Nothing here writes back to a data source. 0.8 is read-and-look.
"""

import logging
import os
import re
import time
from datetime import datetime

from sqldesk import models, settings
from sqldesk.models import db
from sqldesk.notebooks import (
    compute,
    interpreter,
    scala,
    scala_code,
    scala_connect,
    sessions,
)
from sqldesk.notebooks.store import Store, quoted
from sqldesk.utils import gen_query_hash, json_dumps, utcnow

logger = logging.getLogger(__name__)

#: A relation a cell's SQL reads. Only `FROM` and `JOIN`, and only names this
#: notebook actually has -- the same narrowness the `query_results` runner uses
#: for `query_123`, and for the same reason: every other identifier in a
#: statement is a column, an alias or a function, and treating one as a cell
#: reference would invent dependencies that are not there.
RELATION = re.compile(r"(?:from|join)\s+\"?([A-Za-z_][A-Za-z0-9_]*)\"?", re.IGNORECASE)


class CannotRun(Exception):
    """Said to the person, not logged and swallowed. Carries the sentence."""


def references(sql, names):
    """
    Which of `names` this SQL reads, in the order they first appear.

    Case-insensitively, because an unquoted identifier in SQL is, and a cell
    called `Orders` referred to as `orders` means the one the person meant.
    """
    canonical = {name.lower(): name for name in names}
    found = []
    for candidate in RELATION.findall(sql or ""):
        name = canonical.get(candidate.lower())
        if name is not None and name not in found:
            found.append(name)
    return found


#: Said when somebody asks a text cell to run.
TEXT_DOES_NOT_RUN = "A text cell is Markdown for the reader. It does not run."


def earlier(cell, cells):
    """
    The cells above this one that it could read. A cell reads what precedes
    it, never what follows -- and never a text cell, which has no name and
    holds nothing.
    """
    return [
        other
        for other in cells
        if other.position < cell.position and other.id != cell.id and other.kind != models.NotebookCell.TEXT
    ]


def reads(cell, cells):
    """
    The cells this one reads, however its language says so.

    SQL names a relation after FROM or JOIN; Python just uses the variable. The
    two are different enough that one regex for both would either miss half the
    SQL or call every variable a reference. A text cell reads nothing: its
    Markdown may well say "orders", and that is prose.
    """
    if cell.kind == models.NotebookCell.TEXT:
        return []
    above = earlier(cell, cells)
    names = [one.name for one in above]
    if cell.kind in (models.NotebookCell.PYTHON, models.NotebookCell.SCALA):
        # Scala, like Python, names an earlier cell's DataFrame as a value.
        return interpreter.references(cell.source, names)
    return references(cell.source, names)


#: Why a cell cannot run, as a name the page can reason about rather than a
#: sentence it would have to parse.
#:
#: EMPTY is the one that earns this. The sentence comes from the server, so it
#: describes the cell as *saved* -- and a cell saves when the editor loses
#: focus. Without a name to match on, typing SQL into a new cell left Run
#: disabled and "This cell has no SQL in it yet" on screen until you clicked
#: somewhere else, which is a page arguing with what somebody can see.
EMPTY = "empty"
NO_INTERPRETER = "no_interpreter"
NO_CLUSTER = "no_cluster"
CANNOT_QUERY = "cannot_query"
BOTH_SOURCES = "both_sources"
NOTHING_TO_READ = "nothing_to_read"
UNRUN_INPUT = "unrun_input"
TEXT_INPUT = "text_input"
#: The notebook's compute is a cluster that has since been deleted.
NO_COMPUTE = "no_compute"


def why_it_cannot_run(cell, cells=None):
    """
    The sentence to show on the cell, or None if it is runnable.

    Everything here is answerable without touching a data source or an
    interpreter, which is what makes it something the page can show while
    somebody is still typing.
    """
    problem = what_stops_it(cell, cells)
    return problem[1] if problem else None


def what_stops_it(cell, cells=None):
    """`(name, sentence)`, or None. The name is for the page; the sentence is
    for the person."""
    if cell.kind == models.NotebookCell.TEXT:
        # Nothing to say: there is no Run on it to explain.
        return None
    cells = cells if cells is not None else (cell.notebook.cells if cell.notebook else [])
    above = earlier(cell, cells)

    if cell.kind == models.NotebookCell.SCALA:
        return _what_stops_a_scala_cell(cell, above)
    if cell.kind == models.NotebookCell.PYTHON:
        return _what_stops_a_python_cell(cell, above)

    if not (cell.source or "").strip():
        return (EMPTY, "This cell has no SQL in it yet.")

    read = references(cell.source, [one.name for one in above])

    if cell.data_source_id:
        if read:
            return (
                BOTH_SOURCES,
                "This cell queries {}, which has never heard of {}. A cell can read a data source "
                "or earlier cells, not both -- remove the data source to read {}.".format(
                    cell.data_source.name if cell.data_source else "a data source",
                    ", ".join(read),
                    read[0],
                ),
            )
        return None

    if not read:
        names = ", ".join(one.name for one in above)
        return (
            NOTHING_TO_READ,
            (
                "This cell has no data source, so it can only read earlier cells -- and it refers to none. "
                "Pick a data source, or read one of: {}.".format(names)
                if above
                else "This cell has no data source and there is no cell above it to read."
            ),
        )

    never_ran = [name for name in read if _never_ran(above, name)]
    if never_ran:
        return (UNRUN_INPUT, _unrun_sentence(never_ran))
    unusable = _without_a_table(above, read)
    if unusable:
        return (TEXT_INPUT, _no_table_sentence(unusable))
    return None


def _cluster(cell):
    """`(data source or None, refusal or None)`: the notebook's compute, for a code cell."""
    notebook = cell.notebook
    if notebook is None:
        return None, None
    try:
        return compute.source_of(notebook), None
    except compute.Unusable as e:
        return None, (NO_COMPUTE, str(e))


def _what_stops_a_scala_cell(cell, above):
    refused = scala.why_not()
    if refused:
        return (NO_CLUSTER, refused)
    cluster, refusal = _cluster(cell)
    if refusal:
        return refusal
    if cluster is None:
        return (NO_CLUSTER, scala_connect.NEEDS_A_CLUSTER)
    version = compute.spark_version(cluster.id)
    if (compute.major(version) or 4) < 4:
        return (
            NO_CLUSTER,
            "Scala cells need Spark 4 or later, and {} runs Spark {}. Python cells can use it.".format(
                cluster.name, version
            ),
        )
    if not (cell.source or "").strip():
        return (EMPTY, "This cell has no code in it yet.")
    # Unlike Python on Local Python, it may read the cluster's own tables, so
    # it needs no cell above it -- but a cell it names must have a table to
    # send.
    return _what_stops_its_inputs(cell, above)


def _what_stops_a_python_cell(cell, above):
    if not interpreter.configured():
        return (
            NO_INTERPRETER,
            "Python cells need an interpreter, and this install has none configured. "
            "An administrator can turn on the executor, or a SQL cell can do this work.",
        )
    cluster, refusal = _cluster(cell)
    if refusal:
        return refusal
    if not (cell.source or "").strip():
        return (EMPTY, "This cell has no code in it yet.")
    if not above and cluster is None:
        # On a cluster it can: `spark.table(...)` reads the cluster's own.
        return (
            CANNOT_QUERY,
            "A Python cell computes; it cannot query. Put a SQL cell above it to fetch the data.",
        )
    return _what_stops_its_inputs(cell, above)


def _may_run_here(cell, user):
    """
    The notebook's cluster, if this person may run code on it: the data
    source's groups decide, as for a query. Raises CannotRun otherwise.
    """
    try:
        if user is None:
            return compute.source_of(cell.notebook)
        return compute.require_usable(cell.notebook, user)
    except compute.Unusable as e:
        raise CannotRun(str(e))


def _begun(record):
    """
    Committed as soon as it starts, so the page -- anybody's, not only the
    person who pressed Run -- can say the cell is running (`last_run`).
    Every way out after this leaves it ok or failed: `_refused` here, and the
    job's own clean-up (`tasks.notebooks._guarded`) for anything unexpected.
    """
    db.session.add(record)
    db.session.commit()


def _refused(record, sentence, started):
    """A run that began and then could not go on: failed, with the sentence the cell shows."""
    record.state = models.NotebookRun.FAILED
    record.error = sentence
    record.finished_at = utcnow()
    record.runtime = time.monotonic() - started
    db.session.add(record)
    db.session.commit()


def _what_stops_its_inputs(cell, above):
    """For a code cell: every earlier cell it names has run and left a table."""
    read = interpreter.references(cell.source, [one.name for one in above])
    unusable = _without_a_table(above, read)
    if unusable:
        return (TEXT_INPUT, _no_table_sentence(unusable))
    never_ran = [name for name in read if _never_ran(above, name)]
    if never_ran:
        return (UNRUN_INPUT, _unrun_sentence(never_ran))
    return None


def _unrun_sentence(names):
    return "{} {} not run yet, so there is nothing to read from {}.".format(
        ", ".join(names),
        "has" if len(names) == 1 else "have",
        "it" if len(names) == 1 else "them",
    )


def _no_table_sentence(names):
    """
    A cell that ran and produced text rather than a table.

    Worth its own sentence. "Has not run yet" would be a lie, and silence would
    leave somebody re-running a cell that will never give them a relation --
    the Zeppelin failure of finding the limit by hitting it.
    """
    return "{} produced text rather than a table, so there is nothing to read from {}.".format(
        ", ".join(names), "it" if len(names) == 1 else "them"
    )


#: Recorded on a cell when it runs, so the question "is there a relation to
#: read here" is answerable from Postgres rather than by opening the store.
#: What the audit's by-query breakdown is given for a notebook cell. Not an
#: id and not the editor's "adhoc": a cell and the editor are different things
#: and an admin reading the page wants to tell them apart.
NOTEBOOK_CELL = "notebook"

TABLE = "table"
TEXT = "text"
#: A picture: a PNG from matplotlib, or a Plotly spec. On the same footing as
#: text -- it is output, and nothing downstream can read it, because it is not
#: a relation.
FIGURE = "figure"


def _without_a_table(cells, names):
    by_name = {one.name: one for one in cells}
    return [
        name
        for name in names
        if by_name.get(name) is not None
        and by_name[name].last_run_at is not None
        and (by_name[name].options or {}).get("produced") == TEXT
    ]


def _never_ran(cells, name):
    for one in cells:
        if one.name == name:
            return one.last_run_at is None
    return True


def run_sql_cell(cell, user, run_query=None):
    """
    Run one SQL cell: the handoff, the displayed slice, and the record of it.

    `run_query` is the data source call, injectable so a test can run the whole
    path without a warehouse -- and so the queued version in step 3 can wrap it
    in a pool slot without this function learning about queues.

    Returns the `NotebookRun`. Raises `CannotRun` before doing anything if the
    cell is not runnable, which is the same sentence the page was already
    showing.
    """
    notebook = cell.notebook
    cells = notebook.cells
    problem = why_it_cannot_run(cell, cells)
    if problem:
        raise CannotRun(problem)

    above = earlier(cell, cells)
    read = references(cell.source, [one.name for one in above])
    run = models.NotebookRun(
        notebook=notebook,
        cell=cell,
        user=user,
        state=models.NotebookRun.RUNNING,
        inputs=read,
        started_at=utcnow(),
    )
    _begun(run)

    store = Store(notebook.store_path())
    started = time.monotonic()
    try:
        if cell.data_source_id:
            columns, rows, total = _from_a_data_source(cell, user, store, run_query)
        else:
            columns, rows, total = _from_earlier_cells(cell, store)
    except CannotRun as e:
        _refused(run, str(e), started)
        raise
    except Exception as e:
        logger.warning("notebook cell %s failed: %s", cell.id, e)
        run.state = models.NotebookRun.FAILED
        run.error = str(e)
        run.finished_at = utcnow()
        run.runtime = time.monotonic() - started
        db.session.add(run)
        return run
    finally:
        store.close()

    run.runtime = time.monotonic() - started
    # A chain that starts at a code cell on a cluster -- `daily` made from the
    # cluster's own tables -- has no data source to follow, and the frame this
    # read is the cluster's data: kept under the cluster, as that cell's was.
    _record(cell, columns, rows, run.runtime, origin_data_source(cell, cells) or _cluster(cell)[0], TABLE)
    cell.last_run_at = utcnow()
    run.state = models.NotebookRun.OK
    run.rows = total
    run.finished_at = utcnow()
    db.session.add_all([cell, run])
    # So that the caller -- and the page -- sees the result's id rather than
    # None. The commit belongs to the handler, as everywhere else.
    db.session.flush()
    return run


def run_python_cell(cell, user, interpreter_for=None):
    """
    Run one Python cell on the interpreter, and land what comes back.

    The shape is the same as a SQL cell and the differences are all at the
    boundary: the inputs it reads are pushed over as Parquet, the code runs
    somewhere else, and what returns is either a dataframe -- which becomes
    this cell's handoff, so a later cell can read it -- or text, which is only
    ever something to look at.

    `interpreter_for` is injectable so a test can run this path without a
    container, the same reason `run_sql_cell` takes `run_query`.
    """
    notebook = cell.notebook
    cells = notebook.cells
    problem = why_it_cannot_run(cell, cells)
    if problem:
        raise CannotRun(problem)
    cluster = _may_run_here(cell, user)

    read = reads(cell, cells)
    record = models.NotebookRun(
        notebook=notebook,
        cell=cell,
        user=user,
        state=models.NotebookRun.RUNNING,
        inputs=read,
        started_at=utcnow(),
    )
    _begun(record)

    store = Store(notebook.store_path())
    started = time.monotonic()
    try:
        talker = interpreter_for() if interpreter_for else interpreter.Interpreter()
        session_id = talker.session_for(notebook)
        sessions.running(notebook, cell)
        try:
            columns, rows, total, produced, printed = _on_the_interpreter(cell, store, talker, session_id, read)
        except interpreter.Gone:
            # The interpreter reaped the session while nobody was looking --
            # its idle timeout, or a restart. A fresh one with the inputs
            # shipped again is the same notebook, because every input is
            # another cell's output (§4.1) and all of them are still here.
            logger.info("notebook %s lost its session; opening another", notebook.id)
            talker.detach(notebook)
            session_id = talker.session_for(notebook)
            sessions.running(notebook, cell)
            columns, rows, total, produced, printed = _on_the_interpreter(cell, store, talker, session_id, read)
        finally:
            sessions.touch(notebook)
    except interpreter.NoInterpreter as e:
        _refused(record, str(e), started)
        raise CannotRun(str(e))
    except Exception as e:
        logger.warning("notebook cell %s failed on the interpreter: %s", cell.id, e)
        record.state = models.NotebookRun.FAILED
        record.error = str(e)
        record.finished_at = utcnow()
        record.runtime = time.monotonic() - started
        db.session.add(record)
        db.session.flush()
        return record
    finally:
        store.close()

    record.runtime = time.monotonic() - started
    # A cell on a cluster that read only the cluster's own tables has no
    # lineage here: its result is the cluster's data, so it is kept under the
    # cluster's data source, and its groups decide who may see it.
    _record(cell, columns, rows, record.runtime, origin_data_source(cell, cells) or cluster, produced)
    cell.last_run_at = utcnow()
    record.state = models.NotebookRun.OK
    record.rows = total
    record.printed = _capped(printed)
    record.finished_at = utcnow()
    db.session.add_all([cell, record])
    db.session.flush()
    return record


def run_scala_cell(cell, user, talker_for=None):
    """
    Run one Scala cell on the notebook's Spark cluster and land the answer,
    through the executor's Scala interpreter on Spark Connect (`scala.talker`).

    The same shape as a Python cell, at a different boundary: the earlier cells
    it names go over as DataFrames built from their rows, the code runs on the
    cluster, and a DataFrame that comes back becomes this cell's result for
    later cells to read -- anything else is text.

    `talker_for` is injectable so a test can run this path without a cluster.
    """
    notebook = cell.notebook
    cells = notebook.cells
    problem = why_it_cannot_run(cell, cells)
    if problem:
        raise CannotRun(problem)
    cluster = _may_run_here(cell, user)
    # Before anything runs: a result with nowhere to be kept is a cluster's
    # work thrown away.
    filed_under = _filed_under(cell, cells, user, cluster)

    read = reads(cell, cells)
    record = models.NotebookRun(
        notebook=notebook,
        cell=cell,
        user=user,
        state=models.NotebookRun.RUNNING,
        inputs=read,
        started_at=utcnow(),
    )
    _begun(record)

    store = Store(notebook.store_path())
    started = time.monotonic()
    try:
        talker = talker_for() if talker_for else scala.talker()
        session_id = talker.session_for(notebook)
        sessions.running(notebook, cell)
        try:
            columns, rows, total, produced, printed = _on_the_cluster(cell, store, talker, session_id, read)
        except scala_code.Gone:
            # The session was reaped -- an idle timeout, or a restart. The
            # inputs are other cells' outputs and all still here, so a fresh
            # session with them sent again is the same notebook.
            logger.info("notebook %s lost its Spark session; starting another", notebook.id)
            talker.detach(notebook)
            session_id = talker.session_for(notebook)
            sessions.running(notebook, cell)
            columns, rows, total, produced, printed = _on_the_cluster(cell, store, talker, session_id, read)
        finally:
            sessions.touch(notebook)
    except scala_code.NoCluster as e:
        _refused(record, str(e), started)
        raise CannotRun(str(e))
    except Exception as e:
        logger.warning("notebook cell %s failed on the cluster: %s", cell.id, e)
        record.state = models.NotebookRun.FAILED
        record.error = str(e)
        record.finished_at = utcnow()
        record.runtime = time.monotonic() - started
        db.session.add(record)
        db.session.flush()
        return record
    finally:
        store.close()

    record.runtime = time.monotonic() - started
    _record(cell, columns, rows, record.runtime, filed_under, produced)
    cell.last_run_at = utcnow()
    record.state = models.NotebookRun.OK
    record.rows = total
    record.printed = _capped(printed)
    record.finished_at = utcnow()
    db.session.add_all([cell, record])
    db.session.flush()
    return record


def _filed_under(cell, cells, user, cluster=None):
    """
    The data source a Scala cell's result is kept under.

    Its lineage where it has one, as for any cell. But a Scala cell may read
    only the cluster's own tables, so a notebook of nothing else has no data
    source at all -- and `query_results.data_source_id` is NOT NULL, with
    permission on a result read through it. So: the cluster it ran on, whose
    data it is; then any data source in the notebook, then the first this
    person may use. Over-attributing, which is the safe direction: it can only
    narrow who may see the result.
    """
    found = origin_data_source(cell, cells)
    if found is not None:
        return found
    if cluster is not None:
        return cluster
    for one in cells:
        if one.data_source_id:
            return one.data_source
    group_ids = list(getattr(user, "group_ids", None) or [])
    usable = models.DataSource.all(cell.notebook.org, group_ids=group_ids).first() if group_ids else None
    if usable is None:
        raise CannotRun("A cell's result is kept under a data source, and this account can use none.")
    return usable


def _on_the_cluster(cell, store, talker, session_id, read):
    """
    Send what the cell reads, run it, bring a DataFrame back. Safe to repeat,
    which is what a lost session needs.
    """
    limit = settings.NOTEBOOK_SCALA_ROWS
    for name in read:
        if store.row_count(name) > limit:
            raise RuntimeError(
                "{} has {:,} rows, and a Scala cell is sent at most {:,} of an earlier cell. Aggregate it first, "
                "or read the cluster's own tables in this cell.".format(name, store.row_count(name), limit)
            )
        columns, rows = store.select("SELECT * FROM {}".format(quoted(name)))
        sent = talker.run(session_id, scala_code.frame_code(name, columns, rows))
        if not sent.get("ok"):
            raise RuntimeError("Could not send {} to the cluster: {}".format(name, sent.get("error")))

    answer = talker.run(session_id, cell.source)
    if not answer.get("ok"):
        raise RuntimeError(answer.get("error") or "The cell failed on the cluster.")
    printed = (answer.get("printed") or "").rstrip()

    frame = scala_code.last_frame(printed)
    if frame:
        fetched = talker.run(session_id, scala_code.result_code(frame, limit))
        if not fetched.get("ok"):
            raise RuntimeError("The cell ran, but its result could not be read back: {}".format(fetched.get("error")))
        found = scala_code.read_result(fetched.get("printed"))
        if found:
            columns, rows = found
            if not columns:
                raise RuntimeError("{} has no columns to show.".format(frame))
            store.hand_off(cell.name, columns, rows)
            _from_spark(cell, True)
            shown_columns, shown_rows, total = store.display_slice(cell.name)
            return shown_columns, shown_rows, total, TABLE, printed

    # Text, not a table, like a Python cell's.
    _from_spark(cell, False)
    return _as_text({}), [{"output": printed}], None, TEXT, ""


def _from_spark(cell, spark):
    """
    Whether the cell's table is a Spark DataFrame brought back from the
    cluster, which its footer says. Kept on the cell beside `produced`.
    """
    options = dict(cell.options or {})
    if spark:
        options["fromSpark"] = True
    else:
        options.pop("fromSpark", None)
    cell.options = options


def _on_the_interpreter(cell, store, talker, session_id, read):
    """
    Ship, run, and bring the answer back.

    Separate because it is the part that is retried when a session has gone:
    everything in it is safe to do twice.
    """
    talker.ship(cell.notebook, session_id, store, read)
    answer = talker.run(session_id, cell.source, name=cell.name)
    if not answer.get("ok"):
        raise RuntimeError(_cell_error(answer, cell.source))
    _from_spark(cell, bool(answer.get("result_id")) and answer.get("spark_frame"))

    if answer.get("result_id"):
        fetched = store.incoming("{}.parquet".format(answer["result_id"]))
        try:
            talker.fetch(session_id, answer["result_id"], fetched)
            store.hand_off_parquet(cell.name, fetched)
        finally:
            try:
                os.remove(fetched)
            except OSError:
                pass
        columns, rows, total = store.display_slice(cell.name)
        # The printing comes back too, rather than instead: a cell that prints
        # what it is doing and then shows a dataframe should not have to
        # choose between the two.
        return columns, rows, total, TABLE, (answer.get("stdout") or "").rstrip()

    picture = answer.get("figure")
    if picture:
        if picture.get("kind") == "error":
            raise RuntimeError(picture.get("said") or "That figure could not be shown.")
        # Stored where every other result is stored, so the page has one way
        # to fetch a cell's output -- and so a notebook reopened tomorrow
        # still draws the picture without re-running anything.
        return (
            _as_a_figure(picture),
            [{"figure": json_dumps(picture)}],
            None,
            FIGURE,
            (answer.get("stdout") or "").rstrip(),
        )

    # Text, not a table. Kept in the same place as every other result so the
    # page has one way to show a cell's output -- but nothing downstream can
    # read it, which is what `produced` records. The printing is already in
    # the single `output` column here, so it is not repeated.
    return _as_text(answer), [{"output": _printed(answer)}], None, TEXT, ""


#: The first word of a statement that is SQL rather than Python. Only checked
#: against a cell that has *already* failed to parse, so a Python variable
#: innocently called `select` costs nothing -- the cell would have run.
LOOKS_LIKE_SQL = re.compile(r"^\s*(select|with|insert|update|delete|create|alter|drop|show|explain)\b", re.I)


def _cell_error(answer, source=None):
    """
    The cell's own error, with whatever it printed before failing.

    A Python cell holding SQL fails with `SyntaxError: invalid syntax (<cell>,
    line 1)`, which is true and useless: it names the symptom and leaves
    somebody to work out that the control at the top of the cell is set to the
    wrong thing. This is reachable by mis-clicking one dropdown, so the error
    says what to do about it.
    """
    # The traceback from the cell down, when there is one: the page leads with
    # its last line and the line of the cell it points at, and keeps the rest
    # behind "Show the full traceback".
    said = answer.get("traceback") or answer.get("error") or "The cell failed."
    if said.startswith("SyntaxError") and source and LOOKS_LIKE_SQL.match(source):
        said = (
            "This cell runs Python, and what is in it looks like SQL -- so Python cannot read it. "
            "Change what it runs on, at the top of the cell: a data source to query one, or "
            "'SQL over earlier cells' to read the cells above.\n\n" + said
        )
    printed = (answer.get("stdout") or "").strip()
    return "{}\n\n{}".format(said, printed) if printed else said


#: How much of a cell's printing is kept. A loop that prints per row can
#: produce megabytes, and this is fetched again on every poll while the cell
#: runs -- so it is truncated at the top, keeping the end, which is where
#: somebody printing progress is looking.
PRINTED_LIMIT = 20000


def _capped(printed):
    if not printed:
        return None
    if len(printed) <= PRINTED_LIMIT:
        return printed
    return "[earlier output dropped]\n" + printed[-PRINTED_LIMIT:]


def _printed(answer):
    parts = [part for part in ((answer.get("stdout") or "").rstrip(), answer.get("value") or "") if part]
    return "\n".join(parts)


def _as_text(answer):
    return [{"name": "output", "friendly_name": "output", "type": "string"}]


def _as_a_figure(picture):
    return [{"name": "figure", "friendly_name": "figure", "type": "string"}]


def _as_an_execution(cell, user):
    """
    A SQL cell is somebody asking a warehouse a question, so the audit counts
    it as one.

    Written here rather than enqueued: this already runs in a worker inside a
    transaction, and a job that queues a job to write one row is a round trip
    for nothing. The shape is the editor's, so the two cannot disagree about
    what an execution is -- `query_id` is the marker the by-query breakdown
    reads, and notebook cells get their own name there rather than being
    counted as the editor.
    """
    try:
        models.Event.record(
            {
                "org_id": cell.notebook.org_id,
                "user_id": user.id if user and not user.is_api_user() else None,
                "action": "execute_query",
                "object_type": "data_source",
                "object_id": cell.data_source_id,
                "query_id": NOTEBOOK_CELL,
                "query": cell.source or "",
                "cache": "miss",
                "notebook_id": cell.notebook_id,
                "cell": cell.name,
                "timestamp": time.time(),
            }
        )
    except Exception:
        # An audit row is not worth failing somebody's cell over.
        logger.warning("could not record the execution of notebook cell %s", cell.id, exc_info=True)


def _from_a_data_source(cell, user, store, run_query):
    """The ordinary path, and the only place a warehouse is touched."""
    _as_an_execution(cell, user)
    call = run_query or (lambda source, sql, who: source.query_runner.run_query(sql, who))
    data, error = call(cell.data_source, cell.source, user)
    if error:
        raise RuntimeError(error)
    if not data:
        raise RuntimeError("The query ran but returned nothing to hand on.")

    columns = data["columns"]
    # The whole result into the notebook's store, for the next cell. This is
    # the half Postgres is the wrong shape for.
    total = store.hand_off(cell.name, columns, data["rows"])
    _, rows, total = store.display_slice(cell.name)
    return columns, rows, total


def _from_earlier_cells(cell, store):
    """
    Inside the notebook, where the cells it reads are already tables.

    `materialize` seals the store first, so by the time this SQL runs it can
    reach this notebook's own file and nothing else on the machine.
    """
    store.materialize(cell.name, cell.source)
    columns, rows, total = store.display_slice(cell.name)
    return columns, rows, total


def origin_data_source(cell, cells):
    """
    Where this cell's data came from, following the chain upwards.

    A cell that reads earlier cells has no data source of its own, and
    `query_results.data_source_id` is NOT NULL -- but the honest answer is not
    null anyway. The rows in it were fetched from somewhere, and that somewhere
    is what permission on the result should follow: whoever may see the cell
    this one read may see what this one made of it.

    The walk always terminates at a data source, because a chain has to start
    at one. Nothing else in a notebook can fetch: a code cell reaches no data
    source and a store-only cell has to read something above it.
    """
    seen = set()

    def upwards(one):
        if one is None or one.id in seen:
            return None
        seen.add(one.id)
        if one.data_source_id:
            return one.data_source
        by_name = {other.name: other for other in earlier(one, cells)}
        # `reads`, not the SQL regex: a Python cell refers to `orders` by bare
        # name, so matching FROM and JOIN here broke the chain at the first
        # code cell and left its result with no data source at all.
        for name in reads(one, cells):
            found = upwards(by_name.get(name))
            if found is not None:
                return found
        return None

    found = upwards(cell)
    if found is not None:
        return found

    # A cell that reads nothing -- `total = 1 + 1`, or a print -- has no
    # lineage to follow, and `query_results.data_source_id` is NOT NULL. The
    # nearest data source above it is the answer: it over-attributes, in that
    # the output holds none of that warehouse's data, and that is the safe
    # direction. Permission on a result is read through its data source, so
    # null would not be "open to everyone" -- `QueryResult.groups` would raise
    # on it, turning a permission question into a 500.
    for one in reversed(earlier(cell, cells)):
        if one.data_source_id:
            return one.data_source
    return None


def _record(cell, columns, rows, runtime, data_source, produced):
    """
    What the page shows, and whether a later cell can read this one.

    `produced` is kept on the cell so "is there a relation here" is answerable
    without opening the notebook's store -- which the page asks on every
    keystroke while somebody types a reference.
    """
    cell.latest_result = _displayed(cell, columns, rows, runtime, data_source)
    options = dict(cell.options or {})
    options["produced"] = produced
    cell.options = options
    return cell.latest_result


def _displayed(cell, columns, rows, runtime, data_source):
    """
    The truncated slice, stored like any other result so the visualization
    editor works on a cell's output without being taught about notebooks.
    """
    # The dict, not JSON: `JSONText` serialises it, and `row_count` is derived
    # from it -- handing over a string stores it twice-encoded and loses the
    # count.
    data = {"columns": columns, "rows": rows}
    return models.QueryResult.store_result(
        cell.notebook.org_id,
        # The instance, not the id: `store_result` assigns it to the
        # relationship.
        data_source,
        gen_query_hash(cell.source or ""),
        cell.source or "",
        data,
        runtime,
        datetime.utcnow(),
    )
