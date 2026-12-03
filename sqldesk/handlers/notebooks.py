"""
A notebook's API: the chain, the cells, and what each one is allowed to do.

Three things here are deliberately not what a first draft would do.

**Opening a notebook attaches no interpreter** (design §4.4). `GET` reports
whether one is attached and never creates one. A Spark session takes 30-60
seconds to come up; if opening a notebook paid that, nothing about this would
feel like a BI tool.

**Every cell carries the sentence saying why it cannot run**, worked out here
rather than guessed at in the browser. The rules are "no interpreter
configured", "a data source and a cell reference at once", "the cell you read
has not run", "the cell you read produced text" -- and each of those needs the
notebook, the install's settings and the other cells' state. Sending the
sentence means the page never has to re-derive any of it, and the limits
cannot drift between the two.

**Staleness is reported, never corrected.** If A feeds B and A has re-run,
B is marked stale and left exactly as it was. Re-running it is somebody's
decision: the number on the screen is still the number that was computed, and
replacing it silently is how a notebook lies.
"""

import logging
import os
import re
import tempfile

from flask import make_response, request, url_for
from flask_restful import abort

from sqldesk import features, models, notebooks
from sqldesk.handlers.base import BaseResource, get_object_or_404, paginate
from sqldesk.notebooks import compute, interpreter, scala, sessions
from sqldesk.notebooks import run as cell_runner
from sqldesk.notebooks.store import Store
from sqldesk.permissions import (
    can_modify,
    require_access,
    require_feature,
    require_object_modify_permission,
    view_only,
)
from sqldesk.serializers import serialize_job
from sqldesk.tasks.notebooks import run_cell, run_notebook

logger = logging.getLogger(__name__)


def sizes_of(notebooks_on_the_page):
    """
    How many cells each notebook has, and how many warehouses it touches.

    One grouped query for the whole page rather than two per notebook: a list
    of twenty-five would otherwise be fifty round trips to say a number beside
    a name.

    Data sources counted distinctly, so eight cells against one warehouse
    reads as one source -- "8 data sources" would make a notebook look like it
    reaches further than it does.
    """
    ids = [one.id for one in notebooks_on_the_page]
    if not ids:
        return {}
    rows = (
        models.db.session.query(
            models.NotebookCell.notebook_id,
            models.db.func.count(models.NotebookCell.id),
            models.db.func.count(models.db.distinct(models.NotebookCell.data_source_id)),
        )
        .filter(models.NotebookCell.notebook_id.in_(ids))
        .group_by(models.NotebookCell.notebook_id)
        .all()
    )
    return {notebook_id: {"cells": cells, "data_sources": sources} for notebook_id, cells, sources in rows}


def serialize_notebook(notebook, with_cells=False, user=None, sizes=None):
    one = {
        "id": notebook.id,
        "name": notebook.name,
        "description": notebook.description,
        "user": {"id": notebook.user_id, "name": notebook.user.name} if notebook.user else None,
        "is_archived": notebook.is_archived,
        "is_draft": notebook.is_draft,
        "created_at": notebook.created_at,
        "updated_at": notebook.updated_at,
        "can_edit": can_modify(notebook, user) if user else False,
        "schedule": notebook.schedule,
        "schedule_failures": notebook.schedule_failures or 0,
        "last_scheduled_at": notebook.last_scheduled_at,
        "options": notebook.options or {},
    }
    if sizes is not None:
        # Zeroes rather than a missing key: a notebook with no cells has none
        # of each, and the list should say so rather than showing nothing.
        counted = sizes.get(notebook.id) or {}
        one["cell_count"] = counted.get("cells", 0)
        one["data_source_count"] = counted.get("data_sources", 0)
    if with_cells:
        # The public link is a credential for everything this notebook has
        # produced, so it is shown to the people who may create and revoke
        # it -- the same rule a dashboard's follows.
        if one["can_edit"]:
            key = models.ApiKey.get_by_object(notebook)
            one["public_url"] = _public_url(key, notebook.org) if key else None
        cells = notebook.cells
        runs = _inputs_by_cell(notebook)
        stale = notebooks.staleness(cells, runs)
        missing = notebooks.missing_inputs(cells, runs)
        last = last_runs(notebook.id)
        one["cells"] = [serialize_cell(cell, cells, stale, missing, last) for cell in cells]
        # Where the code runs, what else it could run on, and the session --
        # all from Postgres and Redis, never the executor (bug-119).
        one["compute"] = compute.describe(notebook)
        one["compute_choices"] = compute.choices(notebook.org, user, local_usable=interpreter.configured())
        one["session"] = sessions.describe(notebook)
    return one


def serialize_cell(cell, cells=None, stale=None, missing=None, last=None):
    """
    One cell as the page draws it. `last` is `last_runs` for the whole
    notebook; without it, this cell's own is read, which is one query for one
    cell and the same query either way.
    """
    cells = cells if cells is not None else cell.notebook.cells
    stopped = cell_runner.what_stops_it(cell, cells)
    if last is None and not cell.is_text:
        last = last_runs(cell.notebook_id, [cell.id])
    one = {
        "id": cell.id,
        "notebook_id": cell.notebook_id,
        "name": cell.name,
        "title": cell.title,
        "kind": cell.kind,
        "source": cell.source,
        "position": cell.position,
        "data_source_id": cell.data_source_id,
        "latest_result_id": cell.latest_result_id,
        "last_run_at": cell.last_run_at,
        "options": cell.options or {},
        # The sentence the page shows instead of letting somebody press Run
        # and find out -- and the name of the reason beside it, so the page can
        # reason about it without parsing English. It needs that for one case:
        # this describes the cell as *saved*, and somebody who has just typed
        # into an empty cell should not be told it is empty.
        "cannot_run": stopped[1] if stopped else None,
        "cannot_run_code": stopped[0] if stopped else None,
        "reads": cell_runner.reads(cell, cells),
        # How it last went, whoever ran it: the page's footer ("Succeeded in
        # 1.8 s", "Failed", "Running") and the cell's colour. A text cell
        # never runs.
        "last_run": None if cell.is_text else (last or {}).get(cell.id),
    }
    if stale:
        one["stale_because_of"] = stale.get(cell.id) or []
    if missing:
        one["missing_inputs"] = missing.get(cell.id) or []
    return one


def last_runs(notebook_id, cell_ids=None):
    """
    `{cell id: its latest run, of any state}` for a notebook, in one query.

    One `DISTINCT ON (cell_id)` -- Postgres keeps the first row per cell in
    the order given, so newest first -- rather than a query per cell: a
    notebook of thirty cells is opened far more often than it is run, and
    thirty round trips to say "Succeeded in 1.8 s" would be most of the cost
    of opening it. Who ran it comes in the same statement.
    """
    run = models.NotebookRun
    query = (
        models.db.session.query(
            run.cell_id,
            run.state,
            run.runtime,
            run.rows,
            run.error,
            run.started_at,
            run.finished_at,
            models.User.id,
            models.User.name,
        )
        .outerjoin(models.User, models.User.id == run.user_id)
        .filter(run.notebook_id == notebook_id)
    )
    if cell_ids is not None:
        query = query.filter(run.cell_id.in_(list(cell_ids)))
    rows = query.distinct(run.cell_id).order_by(run.cell_id, run.id.desc()).all()
    return {
        cell_id: {
            "state": state,
            "runtime": runtime,
            "rows": rows_handed_on,
            "error": error,
            "started_at": started_at,
            "finished_at": finished_at,
            "user": {"id": user_id, "name": user_name} if user_id is not None else None,
        }
        for cell_id, state, runtime, rows_handed_on, error, started_at, finished_at, user_id, user_name in rows
    }


def _inputs_by_cell(notebook):
    """
    What each cell read when it last ran -- which is what staleness is about.

    What it *read then*, not what it refers to now: the number on the screen
    came from the earlier run, so the earlier run's inputs are the ones that
    decide whether it is still true.
    """
    latest = {}
    runs = (
        models.NotebookRun.query.filter(
            models.NotebookRun.notebook_id == notebook.id,
            models.NotebookRun.state == models.NotebookRun.OK,
        )
        .order_by(models.NotebookRun.id.asc())
        .all()
    )
    for record in runs:
        latest[record.cell_id] = list(record.inputs or [])
    return latest


def _may_run_code_here(notebook, user):
    """
    A 403 with the sentence when this notebook's cluster is one this person's
    groups cannot use -- somebody else chose it, or the groups changed since.
    The cluster's own permission, as a SQL cell's warehouse is checked by its.
    """
    try:
        compute.require_usable(notebook, user)
    except compute.Unusable as e:
        abort(400 if str(e) == compute.GONE else 403, message=str(e))


def _change_compute(notebook, wanted, user):
    """
    Move this notebook to another compute: a Spark Connect data source's id,
    or None for Local Python. The session it had is on the old one, so it is
    stopped -- `switched`, so the page can say why it went.
    """
    if wanted in ("", compute.LOCAL):
        wanted = None
    if wanted is not None:
        try:
            wanted = int(wanted)
        except (TypeError, ValueError):
            abort(400, message="Compute is a Spark Connect data source's id, or null for Local Python.")
        source = models.DataSource.query.filter(
            models.DataSource.id == wanted, models.DataSource.org_id == notebook.org_id
        ).first()
        if source is None or not source.compute_only:
            abort(400, message="Compute is a Spark Connect data source's id, or null for Local Python.")
        if not compute.usable(source, user):
            abort(403, message=compute.NOT_YOURS)
    if wanted == compute.chosen_id(notebook):
        return False
    options = dict(notebook.options or {})
    if wanted is None:
        options.pop("compute", None)
    else:
        options["compute"] = wanted
    notebook.options = options
    sessions.stop(notebook, sessions.SWITCHED)
    return True


def _notebook(notebook_id, org, user, modifying=False):
    """
    One notebook, if this user may see it -- or change it.

    Not `require_access`: that reads an object's `groups`, which a data source
    and a query have and a notebook does not. A notebook's own visibility is
    the simpler rule queries and dashboards use for drafts -- yours until you
    publish it -- and the data source permission that actually matters is
    checked per cell, where the warehouse is.
    """
    notebook = get_object_or_404(models.Notebook.get_by_id_and_org, notebook_id, org)
    if modifying:
        require_object_modify_permission(notebook, user)
    elif notebook.is_draft and not (user.has_permission("admin") or notebook.user_id == user.id):
        abort(404, message="No such notebook.")
    return notebook


def _cell(notebook, cell_id):
    for cell in notebook.cells:
        if str(cell.id) == str(cell_id):
            return cell
    abort(404, message="No such cell in this notebook.")


def _named(notebook, name, cell=None):
    """A cell name, or a 400 saying what is wrong with it."""
    taken = [one.name for one in notebook.cells if one is not cell]
    problem = notebooks.name_problem(name, taken=taken)
    if problem:
        abort(400, message=problem)
    return name.strip()


class NotebookListResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def get(self):
        """
        The notebooks this user may see, newest first.

        Drafts are the author's own, the same promise queries and dashboards
        make: what you are still building is not in anybody else's list.
        """
        page = request.args.get("page", 1, type=int)
        page_size = request.args.get("page_size", 25, type=int)
        query = models.Notebook.query.filter(
            models.Notebook.org == self.current_org,
            models.Notebook.is_archived.is_(False),
        )
        if not self.current_user.has_permission("admin"):
            query = query.filter(
                models.db.or_(
                    models.Notebook.is_draft.is_(False),
                    models.Notebook.user_id == self.current_user.id,
                )
            )
        query = query.order_by(models.Notebook.updated_at.desc())

        # Counted over the page that is actually returned, not every notebook
        # in the organisation: `paginate` is given the rows untouched and the
        # aggregate runs once over those twenty-five.
        paginated = paginate(query, page, page_size, lambda one: one)
        sizes = sizes_of(paginated["results"])
        paginated["results"] = [
            serialize_notebook(one, user=self.current_user, sizes=sizes) for one in paginated["results"]
        ]
        return paginated

    @require_feature(features.USE_NOTEBOOKS)
    def post(self):
        body = request.get_json(force=True, silent=True) or {}
        notebook = models.Notebook(
            org=self.current_org,
            user=self.current_user,
            name=(body.get("name") or "New Notebook").strip()[:255],
            description=body.get("description"),
            is_draft=True,
        )
        models.db.session.add(notebook)
        models.db.session.commit()
        self.record_event({"action": "create", "object_id": notebook.id, "object_type": "notebook"})
        return serialize_notebook(notebook, with_cells=True, user=self.current_user)


class NotebookResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def get(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user)
        self.record_event({"action": "view", "object_id": notebook_id, "object_type": "notebook"})
        return serialize_notebook(notebook, with_cells=True, user=self.current_user)

    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        body = request.get_json(force=True, silent=True) or {}
        if "schedule" in body:
            # Validated here because nothing downstream would complain: `due`
            # skips an expression it cannot parse, so a typo would quietly
            # mean "never" rather than reporting anything.
            wanted = (body.get("schedule") or "").strip() or None
            if wanted and not models.is_valid_cron(wanted):
                abort(400, message="That is not a cron expression this can read, e.g. `0 6 * * *` for 6am daily.")
            if wanted and notebook.is_draft:
                # A draft is what somebody is still building. Starting it
                # overnight is not what they asked for, and the page offers
                # Publish right beside this.
                abort(400, message="Publish this notebook before giving it a schedule.")
            notebook.schedule = wanted
            # A changed schedule starts its backoff again: the old count was
            # about the old timing.
            notebook.schedule_failures = 0

        chosen = compute.chosen_id(notebook)
        for field in ("name", "description", "is_draft", "options"):
            if field in body:
                setattr(notebook, field, body[field])
        if "options" in body:
            # The compute is kept in options but is changed only through
            # `compute`: options sent whole by a page that did not know about
            # it would otherwise move the notebook back to Local Python, and
            # its session with it.
            options = dict(notebook.options or {})
            options.pop("compute", None)
            if chosen is not None:
                options["compute"] = chosen
            notebook.options = options
        if "compute" in body:
            _change_compute(notebook, body["compute"], self.current_user)
        models.db.session.add(notebook)
        models.db.session.commit()
        return serialize_notebook(notebook, with_cells=True, user=self.current_user)

    @require_feature(features.USE_NOTEBOOKS)
    def delete(self, notebook_id):
        """
        Archive it, and throw its handoff away.

        The handoff is disposable by construction -- re-running re-materialises
        it -- so an archived notebook has no reason to hold a DuckDB file. The
        cells, the runs and the displayed results stay, so it still reads.
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        notebook.is_archived = True
        models.db.session.add(notebook)
        models.db.session.commit()
        _discard_everything(notebook)
        self.record_event({"action": "archive", "object_id": notebook_id, "object_type": "notebook"})
        return serialize_notebook(notebook, user=self.current_user)


def _discard_everything(notebook):
    """The store and the session, neither of which outlives the notebook."""
    Store(notebook.store_path()).discard()
    sessions.stop(notebook, sessions.STOPPED_BY_HAND)


class CellListResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        body = request.get_json(force=True, silent=True) or {}
        kind = body.get("kind") or models.NotebookCell.SQL
        if kind not in models.NotebookCell.KINDS:
            abort(400, message=KINDS_SENTENCE)
        if kind == models.NotebookCell.SCALA and not scala.available():
            abort(400, message=scala.NO_SCALA)
        if body.get("options") is not None and not isinstance(body["options"], dict):
            abort(400, message=OPTIONS_SENTENCE)

        text = kind == models.NotebookCell.TEXT
        # A text cell has no name: nothing can read it, so nothing needs to
        # refer to it.
        name = None if text else _named(notebook, body.get("name") or _next_name(notebook, kind))
        data_source_id = (
            _the_obvious_data_source(notebook, body, self.current_user) if kind == models.NotebookCell.SQL else None
        )
        # Before the cell exists, so the shift cannot catch it.
        position = _insert_at(notebook, body)

        cell = models.NotebookCell(
            notebook=notebook,
            name=name,
            title=None if text else (body.get("title") or "").strip() or None,
            kind=kind,
            source=body.get("source") or "",
            position=position,
            data_source_id=data_source_id,
            # Made with them, e.g. a text cell left out of the report.
            options=body.get("options") or {},
        )
        _may_use(cell, self.current_user)
        models.db.session.add(cell)
        models.db.session.commit()
        return serialize_cell(cell)


def _the_obvious_data_source(notebook, body, user):
    """
    Which warehouse a new SQL cell should start on.

    Almost every SQL cell in a notebook hits the same warehouse as the one
    above it, and the picker started empty every time -- so adding a cell
    meant choosing the same thing again, and forgetting to meant a cell that
    silently read earlier cells instead of the warehouse.

    Three rules, in order:

    1. What the page asked for, if it asked. `null` sent explicitly means
       "read the earlier cells", which is a choice and not an omission --
       hence the `in body` check rather than a truthiness test.
    2. The last SQL cell's warehouse, which is what somebody adding a cell to
       a working notebook almost always wants.
    3. Nothing, unless this person has exactly one data source to pick from,
       in which case there is no choice to make and no point making them.
    """
    if "data_source_id" in body:
        return body["data_source_id"]

    above = [
        one
        for one in sorted(notebook.cells, key=lambda c: c.position)
        if one.kind == models.NotebookCell.SQL and one.data_source_id
    ]
    if above:
        return above[-1].data_source_id

    # `all` is already scoped to the groups this person is in, so "one data
    # source" means one they may actually query -- not one that exists.
    theirs = (
        models.DataSource.all(notebook.org)
        if user.has_permission("admin")
        else models.DataSource.all(notebook.org, group_ids=user.group_ids)
    )
    # A Spark cluster is compute, not something a SQL cell queries.
    distinct = {one.id: one for one in theirs if not one.compute_only}
    if len(distinct) == 1:
        return next(iter(distinct))
    return None


def _next_name(notebook, kind):
    """
    A name nobody has used, for a cell somebody has not named yet.

    Numbered for convenience only -- the number is part of a name and never an
    identity, so inserting a cell above `cell_2` leaves every reference to it
    pointing at the same cell.
    """
    taken = {one.name for one in notebook.cells}
    stem = "cell" if kind == models.NotebookCell.SQL else "code"
    nth = 1
    while "{}_{}".format(stem, nth) in taken:
        nth += 1
    return "{}_{}".format(stem, nth)


#: A name this cell was given rather than chose: `cell_4`, `code_11`. Only a
#: name of this shape may be replaced automatically, because it is the one
#: nobody picked.
AUTO_NAME = re.compile(r"^(cell|code)_\d+$")


def _follow_the_title(notebook, cell):
    """
    Title a cell "Orders, cleaned" and the handle becomes `orders_cleaned`.

    Because the handle is the part that matters and the title is the part
    people fill in. A notebook whose cells are `cell_1 … cell_9` is a notebook
    where every reference is a lookup, and asking somebody to name the same
    step twice -- once for the eye, once for the SQL -- is how you get one
    good title and nine `cell_n`.

    Two conditions, and both are about not surprising anybody. The name must
    still be the one we generated, so a handle somebody chose is never
    replaced; and nothing may read this cell yet, because the references live
    in other cells' source and silently rewriting somebody's SQL is worse
    than an unhelpful name.
    """
    if not cell.title or not AUTO_NAME.match(cell.name or ""):
        return
    cells = notebook.cells
    if any(cell.name in cell_runner.reads(other, cells) for other in cells if other.id != cell.id):
        return
    wanted = _slug(cell.title)
    if not wanted or wanted == cell.name:
        return
    if notebooks.name_problem(wanted, taken=[one.name for one in cells if one.id != cell.id]):
        return
    _rename_in_the_store(notebook, cell.name, wanted)
    cell.name = wanted


def _slug(title):
    """A title as an identifier: the name has to be legal in SQL and Python."""
    lowered = re.sub(r"[^a-z0-9]+", "_", (title or "").lower()).strip("_")
    if not lowered:
        return None
    # A leading digit is legal in neither language, and dropping it would
    # turn "2024 revenue" into "revenue" -- a different thing.
    if lowered[0].isdigit():
        lowered = "_" + lowered
    return lowered[: notebooks.MAX_NAME]


def _next_position(notebook):
    return max([one.position or 0 for one in notebook.cells] or [-1]) + 1


#: What a cell's kind may be, said when it is none of them.
KINDS_SENTENCE = "A cell is SQL, Python, Scala or text."
OPTIONS_SENTENCE = 'A cell\'s options are an object, e.g. {"leaveOutOfReport": true}.'


def _insert_at(notebook, body):
    """
    Where a new cell goes. Appended by default; a position given explicitly
    is the page inserting it between two others ("+ Add cell" on every gap).

    Room is made first: every cell at or after that position moves down one,
    in one UPDATE in the same transaction as the insert -- so two cells never
    share a position, even for a moment anybody else could see.
    """
    wanted = body.get("position")
    if wanted is None:
        return _next_position(notebook)
    try:
        wanted = int(wanted)
    except (TypeError, ValueError):
        abort(400, message="A position is a whole number: where the cell goes, counting from 0.")
    if wanted < 0:
        abort(400, message="A position is a whole number: where the cell goes, counting from 0.")
    # "evaluate": the cells already loaded move too. The session does not
    # expire on commit here, so without it the answer -- worked out from
    # `notebook.cells` -- would place the others where they used to be.
    models.NotebookCell.query.filter(
        models.NotebookCell.notebook_id == notebook.id, models.NotebookCell.position >= wanted
    ).update({models.NotebookCell.position: models.NotebookCell.position + 1}, synchronize_session="evaluate")
    return wanted


def _may_use(cell, user):
    """
    The data source's own permission, not a new one.

    A SQL cell is a query, and who may query a data source is already decided
    -- so a notebook cannot be the way round it.
    """
    if cell.data_source_id:
        source = get_object_or_404(models.DataSource.get_by_id_and_org, cell.data_source_id, cell.notebook.org)
        if source.compute_only:
            abort(
                400,
                message="{} is a Spark cluster, which a notebook runs its code on rather than queries. "
                "Choose it as this notebook's compute, at the top of the page.".format(source.name),
            )
        require_access(source, user, view_only)


class CellResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id, cell_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        cell = _cell(notebook, cell_id)
        body = request.get_json(force=True, silent=True) or {}

        _rename(notebook, cell, body)
        if "title" in body:
            # Emptied rather than set to "": the page shows the name when
            # there is no title, and an empty string is not "no title".
            cell.title = (body.get("title") or "").strip() or None
            if "name" not in body:
                _follow_the_title(notebook, cell)
        dropped = None
        if "kind" in body and body["kind"] != cell.kind:
            dropped = _change_kind(notebook, cell, body["kind"])

        if "options" in body and not isinstance(body["options"], dict):
            abort(400, message=OPTIONS_SENTENCE)
        for field in ("source", "position", "options"):
            if field in body:
                setattr(cell, field, body[field])
        if "data_source_id" in body:
            cell.data_source_id = body["data_source_id"] if cell.kind == models.NotebookCell.SQL else None
        if cell.kind in models.NotebookCell.CODE_KINDS:
            # Belt and braces, and the rule the whole design rests on: a
            # code cell reaches no data source of ours. Enforced here rather than
            # only where `data_source_id` is set, so a cell turned into Python
            # cannot keep one it was given while it was SQL.
            cell.data_source_id = None
            _may_use(cell, self.current_user)
        if cell.is_text:
            _nothing_to_run(cell)
        models.db.session.add(cell)
        models.db.session.commit()
        if dropped:
            _drop_from_the_store(notebook, dropped)
        return serialize_cell(cell)

    @require_feature(features.USE_NOTEBOOKS)
    def delete(self, notebook_id, cell_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        cell = _cell(notebook, cell_id)
        name = cell.name
        # Its own runs first: `notebook_runs.cell_id` is a plain foreign key,
        # so a cell that had ever run could not be deleted at all -- a 500
        # from Remove cell. Other cells' runs keep its name in `inputs`,
        # which is how a cell below says what it read and is now missing.
        models.NotebookRun.query.filter(models.NotebookRun.cell_id == cell.id).delete(synchronize_session=False)
        models.db.session.delete(cell)
        models.db.session.commit()
        # Its handoff goes with it. A later cell referring to the name now
        # reports a missing input, which is a different thing from stale and
        # says so. A text cell had none.
        if name:
            _drop_from_the_store(notebook, name)
        return {"id": cell.id}


TEXT_HAS_NO_NAME = "A text cell has no name: nothing reads it. Make it a SQL, Python or Scala cell to name it."


def _rename(notebook, cell, body):
    """The name in `body`, if it is a new one, or a 400. A text cell has none."""
    if "name" not in body or body["name"] == cell.name:
        return
    if body.get("kind", cell.kind) == models.NotebookCell.TEXT:
        if body["name"] is not None:
            abort(400, message=TEXT_HAS_NO_NAME)
    elif cell.is_text:
        # Prose becoming a step, under the name it was given. Nothing was
        # stored under a text cell, so there is nothing to follow.
        cell.name = _named(notebook, body["name"], cell=cell)
    else:
        renamed = _named(notebook, body["name"], cell=cell)
        _rename_in_the_store(notebook, cell.name, renamed)
        cell.name = renamed


def _change_kind(notebook, cell, kind):
    """
    What a cell runs on, changed after the fact. Answers the name whose
    handoff should go, when a step becomes text.

    Worth allowing: deciding between SQL and Python is a decision somebody
    makes *while* writing, and the alternative -- delete the cell and add
    another -- loses its name, which is what every cell below it refers to.

    Between SQL, Python and Scala the cell's result is left alone. It is
    still what was computed, and the staleness rules already say so; clearing
    it would throw away a number somebody may still be reading. A step turned
    into text is different: text shows no result at all.
    """
    if kind not in models.NotebookCell.KINDS:
        abort(400, message=KINDS_SENTENCE)
    if kind == models.NotebookCell.PYTHON and not interpreter.configured():
        abort(400, message="Python cells need an interpreter this install has not configured.")
    if kind == models.NotebookCell.SCALA and not scala.available():
        abort(400, message=scala.NO_SCALA)
    dropped = None
    if kind == models.NotebookCell.TEXT:
        dropped = _becomes_text(cell)
    elif cell.is_text:
        # Prose turned into a step: it needs a handle to be read by.
        cell.name = cell.name or _next_name(notebook, kind)
    cell.kind = kind
    return dropped


def _nothing_to_run(cell):
    """Whatever the page sent back with a text cell: it has no source of data and produced nothing."""
    cell.data_source_id = None
    if "produced" in (cell.options or {}):
        cell.options = {key: value for key, value in cell.options.items() if key != "produced"}


def _becomes_text(cell):
    """
    A step turned into prose, and answers the name it had.

    It stops being something other cells can read: the name goes (a cell
    below that used it now says its input is missing, which is true), and so
    does what it last produced -- a text cell has no result to show, and
    keeping one would leave a chart under a paragraph. The runs stay: they
    are history, and `last_run` is not shown for text.
    """
    name = cell.name
    cell.name = None
    cell.data_source_id = None
    cell.latest_result_id = None
    cell.last_run_at = None
    return name


def _drop_from_the_store(notebook, name):
    """The handoff stored under `name`, gone. Best effort: there may be none."""
    store = Store(notebook.store_path())
    try:
        store.drop(name)
    except Exception:
        logger.warning("notebook %s: %s had no handoff to drop", notebook.id, name)
    finally:
        store.close()


def _rename_in_the_store(notebook, old, new):
    """Follow the rename, so the handoff is not orphaned under the old name."""
    store = Store(notebook.store_path())
    try:
        store.rename(old, new)
    except Exception:
        logger.warning("notebook %s: could not rename %s to %s in the store", notebook.id, old, new)
    finally:
        store.close()


class CellResultResource(BaseResource):
    """
    What a cell produced, for the page to draw.

    Fetched per cell rather than inlined into the notebook: the slice is capped
    at a thousand rows, and a notebook of twenty cells would otherwise be
    megabytes of JSON before anybody had looked at anything. One small request
    per cell, in parallel, is what makes reopening feel instant.

    The data source's permission is checked here, not the notebook's. A reader
    who may open a published notebook may still be someone who was never
    allowed that warehouse, and a stored result is that warehouse's data.
    """

    @require_feature(features.USE_NOTEBOOKS)
    def get(self, notebook_id, cell_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user)
        cell = _cell(notebook, cell_id)
        if not cell.latest_result_id:
            abort(404, message="This cell has not produced anything yet.")
        result = get_object_or_404(models.QueryResult.get_by_id_and_org, cell.latest_result_id, self.current_org)
        if result.data_source is not None:
            require_access(result.data_source, self.current_user, view_only)
        return serialize_cell_result(cell, result)


def serialize_cell_result(cell, result):
    """A cell's stored slice, as the page draws it -- signed in or on a public link."""
    handed_on = _latest_good_run(cell)
    return {
        "id": result.id,
        "data": result.data,
        "row_count": result.row_count,
        "runtime": result.runtime,
        "retrieved_at": result.retrieved_at,
        # What the cell handed on, which is the number the slice is a
        # slice *of* -- so the page can say "first 1,000 of 4.2 million"
        # rather than implying a thousand was the whole answer.
        "handed_on": handed_on.rows if handed_on else None,
        # What the cell printed on its way to this result, so a cell can
        # show its workings and its table at once.
        "printed": handed_on.printed if handed_on else None,
    }


def _latest_good_run(cell):
    return (
        models.NotebookRun.query.filter(
            models.NotebookRun.cell_id == cell.id,
            models.NotebookRun.state == models.NotebookRun.OK,
        )
        .order_by(models.NotebookRun.id.desc())
        .first()
    )


class CellRunResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id, cell_id):
        """
        Enqueue the cell and hand back a job, as running a query does.

        The refusal is checked here as well as in the job, so somebody pressing
        Run on a cell that cannot run is told immediately rather than after a
        round trip through a worker.
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        cell = _cell(notebook, cell_id)
        if cell.is_text:
            abort(400, message=cell_runner.TEXT_DOES_NOT_RUN)
        problem = cell_runner.why_it_cannot_run(cell, notebook.cells)
        if problem:
            abort(400, message=problem)
        _may_use(cell, self.current_user)
        if cell.kind in models.NotebookCell.CODE_KINDS:
            _may_run_code_here(notebook, self.current_user)

        job = run_cell.delay(cell.id, self.current_user.id)
        job.meta["org_id"] = self.current_org.id
        job.meta["user_id"] = self.current_user.id
        job.save_meta()
        return serialize_job(job)


class CellDownloadResource(BaseResource):
    """
    A cell's output, taken out of here.

    **The whole handoff, not the slice on the page.** `query_results` holds a
    truncated thousand rows for the page to draw; a download that handed those
    over as though they were the answer would be wrong in the way that is
    hardest to notice. This reads the notebook's own store, where the whole
    relation is.

    Which means a cell that produced text has nothing to download -- there is
    no relation -- and says so rather than handing over a one-column file.
    """

    @require_feature(features.USE_NOTEBOOKS)
    def get(self, notebook_id, cell_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user)
        cell = _cell(notebook, cell_id)
        _may_use(cell, self.current_user)

        if not cell.last_run_at:
            abort(404, message="This cell has not run, so there is nothing to download.")
        if (cell.options or {}).get("produced") != cell_runner.TABLE:
            abort(400, message="This cell produced text rather than a table, so there is nothing to download.")

        store = Store(notebook.store_path(), read_only=True)
        handle, path = tempfile.mkstemp(suffix=".csv")
        os.close(handle)
        try:
            store.export_csv(cell.name, path)
            with open(path, "rb") as written:
                body = written.read()
        except Exception:
            logger.warning("could not export notebook cell %s", cell.id, exc_info=True)
            abort(409, message="This cell's output is no longer in the notebook's store. Run it again.")
        finally:
            store.close()
            try:
                os.remove(path)
            except OSError:
                pass

        self.record_event({"action": "download", "object_id": notebook.id, "object_type": "notebook"})
        return make_response(
            body,
            200,
            {
                "Content-Type": "text/csv; charset=UTF-8",
                # The title where somebody set one, because that is what they
                # called it -- the name is an identifier and reads like one.
                "Content-Disposition": 'attachment; filename="{}.csv"'.format(_filename(cell)),
            },
        )


class NotebookHandoffResource(BaseResource):
    """
    What the cells have handed over, and what is inside it.

    This is the answer to the question somebody actually has in front of an
    empty cell: *how do I get at cell three's data?* The rule is one sentence
    -- a later cell reads an earlier one by its name -- but a rule you have to
    remember is a rule people get wrong, so the editor completes against this
    and the names arrive with their columns.

    Its own request rather than part of the notebook, deliberately. Opening
    the page would otherwise pay for a DuckDB open before anything drew, which
    is exactly the mistake `reaches_a_cluster` made and had to be cached out
    of. Nothing here blocks reading a notebook: this is for writing one.
    """

    @require_feature(features.USE_NOTEBOOKS)
    def get(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user)
        # Named by cell, so the page can offer a cell only the names from
        # *above* it -- a reference downward does not resolve, and offering
        # one would be the editor suggesting a mistake.
        position = {cell.name: cell.position for cell in notebook.cells}

        if not os.path.exists(notebook.store_path()):
            return {"handoffs": []}

        store = Store(notebook.store_path(), read_only=True)
        try:
            handoffs = store.schema()
        except Exception:
            # A worker holding the write lock, or a store that has been
            # discarded under us. Autocomplete is a convenience and must never
            # be the reason an editor will not open.
            logger.warning("could not read notebook %s handoffs", notebook.id, exc_info=True)
            return {"handoffs": []}
        finally:
            store.close()

        for one in handoffs:
            one["position"] = position.get(one["name"])
        return {"handoffs": [one for one in handoffs if one["position"] is not None]}


def _filename(cell):
    base = (cell.title or cell.name or "cell").strip()
    # Commas and brackets are legal inside a quoted filename and are the
    # punctuation people actually title things with; the quote, the backslash
    # and the path separators are what would break the header or the save.
    safe = re.sub(r'[\\/:*?"<>|\r\n]', "", base).strip() or cell.name
    return safe[:120]


class NotebookShareResource(BaseResource):
    """
    A link somebody without an account can open.

    Safer than a dashboard's, and worth saying why: a public dashboard
    re-runs its queries for whoever opens it, where a notebook has nothing to
    re-run. A reader gets the stored slices exactly as they were when
    somebody last ran the notebook -- no warehouse is touched, and the
    interpreter is never reachable.

    It is still a credential for everything the notebook has already
    produced, so it is created and revoked by the people who may change the
    notebook, and it is refused on a draft: what you are still building is
    not a thing to hand out a link to.
    """

    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        if notebook.is_draft:
            abort(400, message="Publish this notebook before sharing a link to it.")
        api_key = models.ApiKey.create_for_object(notebook, self.current_user)
        models.db.session.flush()
        models.db.session.commit()
        self.record_event({"action": "activate_api_key", "object_id": notebook.id, "object_type": "notebook"})
        return {"public_url": _public_url(api_key, self.current_org), "api_key": api_key.api_key}

    @require_feature(features.USE_NOTEBOOKS)
    def delete(self, notebook_id):
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        api_key = models.ApiKey.get_by_object(notebook)
        if api_key:
            api_key.active = False
            models.db.session.add(api_key)
            models.db.session.commit()
        self.record_event({"action": "deactivate_api_key", "object_id": notebook.id, "object_type": "notebook"})
        return {"public_url": None}


def _public_url(api_key, org):
    return url_for("sqldesk.public_notebook", token=api_key.api_key, org_slug=org.slug, _external=True)


class PublicNotebookResource(BaseResource):
    """
    A notebook as a reader without an account sees it.

    Everything that could reach beyond what is already stored is left out:
    no interpreter state, no `can_edit`, and the refusal sentences are
    dropped too -- they exist to tell somebody why Run is disabled, and there
    is no Run here.
    """

    def get(self, token):
        notebook = _shared_notebook(self, token)
        shown = serialize_notebook(notebook, with_cells=True)
        for private in ("compute", "compute_choices", "session"):
            shown.pop(private, None)
        for cell in shown.get("cells", []):
            cell.pop("cannot_run", None)
            cell.pop("cannot_run_code", None)
            # How it went, but not who ran it or what the error said: a name
            # is somebody's, and an error can quote a host, a path or a row.
            if cell.get("last_run"):
                cell["last_run"] = dict(cell["last_run"], user=None, error=None)
        return shown


def _shared_notebook(resource, token):
    """
    The notebook a public link opens, or the 400/404 saying why not.

    No `require_feature` here, and that is the point: the feature is granted
    to *groups*, and somebody arriving on a public link is in none. The checks
    that matter are the two below -- the organisation still allows public
    links, and this notebook is still published -- plus the install-wide one,
    because a notebook cannot exist at all unless notebooks were switched on
    to make it.
    """
    if not features.offered(features.USE_NOTEBOOKS):
        abort(404, message="No such notebook.")
    if resource.current_org.get_setting("disable_public_urls"):
        abort(400, message="Public URLs are disabled.")

    if not isinstance(resource.current_user, models.ApiUser):
        api_key = get_object_or_404(models.ApiKey.get_by_api_key, token, resource.current_org)
        notebook = api_key.object
    else:
        notebook = resource.current_user.object

    if not isinstance(notebook, models.Notebook) or notebook.is_archived or notebook.is_draft:
        abort(404, message="No such notebook.")
    return notebook


#: What a cell's options say when its author left it out of what others see.
#: The report leaves these out, so a public link must not serve them either.
LEFT_OUT = ("leaveOutOfReport", "hideOutput")


class PublicCellResultResource(BaseResource):
    """
    A cell's stored slice, for a reader on a public link.

    `CellResultResource` cannot serve them: its `require_feature` is a group
    check, and a reader on a link is an `ApiUser` in no group -- so a shared
    notebook drew its cells and never a single result.

    **No data source check, deliberately.** `CellResultResource` checks the
    reader's groups against the warehouse the slice came from; a reader on a
    link has no groups. Whoever shared the notebook chose to publish what its
    cells last produced, exactly as a public dashboard publishes its widgets'
    results. What they left out of the report (`leaveOutOfReport`,
    `hideOutput`) stays out, and no CSV of the whole handoff is offered here:
    the link shows the slice, nothing more.
    """

    def get(self, token, cell_id):
        notebook = _shared_notebook(self, token)
        cell = _cell(notebook, cell_id)
        options = cell.options or {}
        if cell.is_text or any(options.get(one) for one in LEFT_OUT) or not cell.latest_result_id:
            abort(404, message="This cell has nothing to show here.")
        result = get_object_or_404(models.QueryResult.get_by_id_and_org, cell.latest_result_id, notebook.org)
        return serialize_cell_result(cell, result)


class NotebookRunResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id):
        """
        Run every cell, in order, as one job.

        Enqueued whole rather than cell by cell from the browser: a chain run
        from the page would stop the moment somebody closed the tab, halfway
        through, leaving a notebook whose first four cells are new and whose
        last six are old -- which looks exactly like a notebook that ran.

        Refused up front when there is nothing runnable, so the common mistake
        -- an empty notebook, or a first cell with no data source -- is a
        sentence rather than a job that fails a second later.
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        # The steps only: a text cell is prose between them and never runs.
        cells = sorted((one for one in notebook.cells if not one.is_text), key=lambda one: one.position)
        if not cells:
            abort(400, message="This notebook has no cells to run.")

        # The first cell's refusal, because that is the one that stops
        # everything below it. The rest are not checked here: a later cell
        # that cannot run *yet* is usually one waiting for the cell above it,
        # and refusing the whole notebook for that would make Run all
        # unusable on exactly the notebooks it is for.
        problem = cell_runner.why_it_cannot_run(cells[0], notebook.cells)
        if problem:
            abort(400, message="{} cannot run, so nothing below it can: {}".format(cells[0].name, problem))
        for cell in cells:
            _may_use(cell, self.current_user)
        if any(cell.kind in models.NotebookCell.CODE_KINDS for cell in cells):
            _may_run_code_here(notebook, self.current_user)

        job = run_notebook.delay(notebook.id, self.current_user.id)
        job.meta["org_id"] = self.current_org.id
        job.meta["user_id"] = self.current_user.id
        job.save_meta()
        return serialize_job(job)


class NotebookStopResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def post(self, notebook_id):
        """
        Cancel the cell that is running. The session and its variables stay
        (design §4.6).
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        stopped = False
        # A Scala cell runs on the cluster, so stopping reaches there too.
        stopped = scala.stop(notebook) or stopped
        if not interpreter.configured():
            return {"stopped": stopped}
        try:
            return {"stopped": interpreter.Interpreter().stop(notebook) or stopped}
        except interpreter.NoInterpreter as e:
            abort(503, message=str(e))


class NotebookSessionResource(BaseResource):
    @require_feature(features.USE_NOTEBOOKS)
    def get(self, notebook_id):
        """
        The session, for the session chip: polled while it starts or runs,
        otherwise asked when somebody opens the chip. The one read that asks
        the executor -- whether the session is still there, and its memory.
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user)
        return sessions.describe(notebook, ask=True)

    @require_feature(features.USE_NOTEBOOKS)
    def delete(self, notebook_id):
        """
        Let the interpreter go. Variables go with it; the handoffs do not, so
        the notebook still reads and re-runs.
        """
        notebook = _notebook(notebook_id, self.current_org, self.current_user, modifying=True)
        detached = sessions.stop(notebook, sessions.STOPPED_BY_HAND)
        return {"detached": bool(detached), "session": sessions.describe(notebook)}
