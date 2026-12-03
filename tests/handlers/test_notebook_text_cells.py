"""
Text cells, how each cell last ran, and inserting a cell between two others.

**A text cell is prose for the reader, not a step.** It has no name, so
nothing reads it; it never runs, so it has no Run to explain and no last run;
and Run all goes past it. What it keeps is its options -- left out of the
report is a thing somebody chose.

**How a cell last ran comes from one query for the whole notebook.** A
notebook is opened far more often than it is run, and a query per cell to say
"Succeeded in 1.8 s" would be most of what opening one costs. So the test
counts the statements: the same for two cells as for six.

**Inserting at a position makes room in one UPDATE**, in the same transaction
as the insert, so no two cells ever share a place.
"""

from contextlib import contextmanager
from unittest import mock

from sqlalchemy import event

from sqldesk import models
from sqldesk.handlers import notebooks as handlers
from sqldesk.models import db
from sqldesk.notebooks import run as cell_runner
from sqldesk.tasks import notebooks as tasks
from tests.handlers.test_notebooks import NotebookApiTestCase, _AJob


@contextmanager
def statements():
    """Every statement sent to Postgres inside the block, in order."""
    seen = []

    def before(conn, cursor, statement, parameters, context, executemany):
        seen.append(statement)

    engine = models.db.engine
    event.listen(engine, "before_cursor_execute", before)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", before)


class TextCellTestCase(NotebookApiTestCase):
    def add(self, notebook, **body):
        return self.make_request(
            "post", "/api/notebooks/{}/cells".format(notebook.id), data=body, user=self.factory.user
        )

    def change(self, notebook, cell, **body):
        return self.make_request(
            "post", "/api/notebooks/{}/cells/{}".format(notebook.id, cell.id), data=body, user=self.factory.user
        )

    def opened(self, notebook):
        return self.make_request("get", "/api/notebooks/{}".format(notebook.id), user=self.factory.user).json

    def a_text_cell(self, notebook, source="## Why this matters", position=0, options=None):
        cell = models.NotebookCell(
            notebook=notebook,
            name=None,
            kind=models.NotebookCell.TEXT,
            source=source,
            position=position,
            options=options or {},
        )
        db.session.add(cell)
        db.session.commit()
        return cell

    def a_run(self, notebook, cell, state=models.NotebookRun.OK, error=None, rows=None, runtime=None, user=None):
        record = models.NotebookRun(
            notebook=notebook,
            cell=cell,
            # False for a run nobody started: a schedule's.
            user=self.factory.user if user is None else (user or None),
            state=state,
            error=error,
            rows=rows,
            runtime=runtime,
            started_at=db.func.now(),
            finished_at=db.func.now() if state != models.NotebookRun.RUNNING else None,
        )
        db.session.add(record)
        db.session.commit()
        return record


class TestATextCell(TextCellTestCase):
    def test_it_is_made_with_no_name_and_keeps_its_options(self):
        notebook = self.a_notebook()

        made = self.add(notebook, kind="text", source="## Why", options={"leaveOutOfReport": True})

        self.assertEqual(200, made.status_code)
        self.assertEqual("text", made.json["kind"])
        self.assertIsNone(made.json["name"])
        self.assertIsNone(made.json["title"])
        self.assertIsNone(made.json["data_source_id"])
        self.assertEqual({"leaveOutOfReport": True}, made.json["options"])

    def test_it_has_nothing_to_say_about_running(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)

        cell = self.opened(notebook)["cells"][0]

        self.assertIsNone(cell["cannot_run"])
        self.assertIsNone(cell["cannot_run_code"])
        self.assertEqual([], cell["reads"])
        self.assertIsNone(cell["last_run"])

    def test_its_markdown_naming_a_cell_is_not_a_reference(self):
        notebook = self.a_notebook()
        self.a_cell(notebook, name="orders", data_source=self.factory.data_source, ran=True)
        text = self.a_text_cell(notebook, source="Then we count the orders", position=1)

        self.assertEqual([], cell_runner.reads(text, notebook.cells))

    def test_a_cell_below_it_reads_past_it(self):
        notebook = self.a_notebook()
        self.a_cell(notebook, name="orders", data_source=self.factory.data_source, ran=True)
        self.a_text_cell(notebook, position=1)
        below = self.a_cell(notebook, name="summary", source="SELECT count(*) FROM orders", position=2)

        self.assertEqual(["orders"], cell_runner.reads(below, notebook.cells))
        self.assertNotIn(None, [one.name for one in cell_runner.earlier(below, notebook.cells)])

    def test_a_first_step_below_prose_is_still_the_first_step(self):
        """A text cell above a SQL cell is not something it could read."""
        notebook = self.a_notebook()
        self.a_text_cell(notebook)
        self.a_cell(notebook, name="summary", source="SELECT 1", position=1)

        cell = self.opened(notebook)["cells"][1]

        self.assertIsNotNone(cell["cannot_run"])

    def test_it_is_never_stale_and_never_missing_anything(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)

        cell = self.opened(notebook)["cells"][0]

        self.assertEqual([], cell.get("stale_because_of", []))
        self.assertEqual([], cell.get("missing_inputs", []))

    def test_running_it_is_refused_with_the_sentence(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook)

        with mock.patch("sqldesk.handlers.notebooks.run_cell.delay") as delayed:
            answer = self.make_request(
                "post", "/api/notebooks/{}/cells/{}/run".format(notebook.id, text.id), user=self.factory.user
            )

        self.assertEqual(400, answer.status_code)
        self.assertEqual(cell_runner.TEXT_DOES_NOT_RUN, answer.json["message"])
        delayed.assert_not_called()

    def test_the_worker_refuses_it_too(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook)

        self.assertEqual({"error": cell_runner.TEXT_DOES_NOT_RUN}, tasks.run_cell(text.id, self.factory.user.id))
        self.assertEqual(0, models.NotebookRun.query.count())

    def test_naming_it_is_a_400(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook)

        answer = self.change(notebook, text, name="intro")

        self.assertEqual(400, answer.status_code)
        self.assertEqual(handlers.TEXT_HAS_NO_NAME, answer.json["message"])

    def test_its_options_are_kept_when_it_changes(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook, options={"leaveOutOfReport": True})

        changed = self.change(notebook, text, source="## Better", options={"leaveOutOfReport": True})

        self.assertEqual(200, changed.status_code)
        self.assertEqual({"leaveOutOfReport": True}, changed.json["options"])
        self.assertEqual("## Better", changed.json["source"])

    def test_options_that_are_not_an_object_are_a_400(self):
        notebook = self.a_notebook()

        self.assertEqual(400, self.add(notebook, kind="text", options=["leaveOutOfReport"]).status_code)
        text = self.a_text_cell(notebook)
        self.assertEqual(400, self.change(notebook, text, options="leaveOutOfReport").status_code)

    def test_an_unknown_kind_is_a_400_naming_the_four(self):
        notebook = self.a_notebook()

        answer = self.add(notebook, kind="markdown")

        self.assertEqual(400, answer.status_code)
        self.assertEqual(handlers.KINDS_SENTENCE, answer.json["message"])


class TestChangingAKindToAndFromText(TextCellTestCase):
    def test_a_step_turned_into_text_loses_its_name_and_its_result(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, name="orders", data_source=self.factory.data_source, ran=True)
        cell.latest_result = models.QueryResult.store_result(
            self.factory.org.id,
            self.factory.data_source,
            "hash",
            "SELECT 1",
            {"columns": [], "rows": []},
            0.1,
            db.func.now(),
        )
        db.session.commit()

        with mock.patch("sqldesk.handlers.notebooks._drop_from_the_store") as dropped:
            changed = self.change(notebook, cell, kind="text", name=None)

        self.assertEqual(200, changed.status_code)
        self.assertIsNone(changed.json["name"])
        self.assertIsNone(changed.json["data_source_id"])
        self.assertIsNone(changed.json["latest_result_id"])
        self.assertIsNone(changed.json["last_run_at"])
        self.assertNotIn("produced", changed.json["options"])
        dropped.assert_called_once_with(mock.ANY, "orders")

    def test_a_cell_below_now_says_its_input_is_missing(self):
        notebook = self.a_notebook()
        orders = self.a_cell(notebook, name="orders", data_source=self.factory.data_source, ran=True)
        below = self.a_cell(notebook, name="summary", source="SELECT count(*) FROM orders", position=1, ran=True)
        db.session.add(
            models.NotebookRun(notebook=notebook, cell=below, state=models.NotebookRun.OK, inputs=["orders"])
        )
        db.session.commit()

        with mock.patch("sqldesk.handlers.notebooks._drop_from_the_store"):
            self.change(notebook, orders, kind="text")

        self.assertEqual(["orders"], self.opened(notebook)["cells"][1]["missing_inputs"])

    def test_text_turned_into_a_step_is_given_a_name(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook, source="SELECT 1")

        changed = self.change(notebook, text, kind="sql")

        self.assertEqual(200, changed.status_code)
        self.assertEqual("cell_1", changed.json["name"])

    def test_or_the_name_it_was_sent_with(self):
        notebook = self.a_notebook()
        text = self.a_text_cell(notebook, source="SELECT 1")

        changed = self.change(notebook, text, kind="sql", name="orders")

        self.assertEqual("orders", changed.json["name"])


class TestRunAllGoesPastText(TextCellTestCase):
    def run_all(self, notebook):
        return self.make_request("post", "/api/notebooks/{}/run".format(notebook.id), data={}, user=self.factory.user)

    def test_prose_first_does_not_stop_it(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)
        self.a_cell(notebook, name="orders", data_source=self.factory.data_source, position=1)

        with mock.patch("sqldesk.handlers.notebooks.run_notebook.delay") as delayed:
            delayed.return_value = _AJob()
            answer = self.run_all(notebook)

        self.assertEqual(200, answer.status_code)
        delayed.assert_called_once()

    def test_the_first_step_below_prose_is_the_one_checked(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)
        self.a_cell(notebook, name="summary", source="SELECT 1", position=1)

        with mock.patch("sqldesk.handlers.notebooks.run_notebook.delay") as delayed:
            answer = self.run_all(notebook)

        self.assertEqual(400, answer.status_code)
        self.assertIn("summary cannot run", answer.json["message"])
        delayed.assert_not_called()

    def test_a_notebook_of_only_prose_has_nothing_to_run(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)

        with mock.patch("sqldesk.handlers.notebooks.run_notebook.delay") as delayed:
            answer = self.run_all(notebook)

        self.assertEqual(400, answer.status_code)
        delayed.assert_not_called()

    def test_the_worker_skips_it(self):
        notebook = self.a_notebook()
        self.a_text_cell(notebook)
        step = self.a_cell(notebook, name="orders", data_source=self.factory.data_source, position=1)
        self.a_text_cell(notebook, source="That is all.", position=2)
        ok = mock.Mock(state=models.NotebookRun.OK)

        with mock.patch.object(tasks, "_guarded", return_value=(ok, None)) as guarded:
            said = tasks.run_notebook(notebook.id, self.factory.user.id)

        self.assertEqual({"ran": 1}, said)
        self.assertEqual([step.id], [one[0][0].id for one in guarded.call_args_list])


class TestHowACellLastRan(TextCellTestCase):
    def test_the_latest_run_of_any_state_with_who_ran_it(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, data_source=self.factory.data_source)
        self.a_run(notebook, cell, rows=10, runtime=0.5)
        self.a_run(notebook, cell, state=models.NotebookRun.FAILED, error="relation does not exist", runtime=1.8)

        last = self.opened(notebook)["cells"][0]["last_run"]

        self.assertEqual(
            {"state", "runtime", "rows", "error", "started_at", "finished_at", "user"},
            set(last),
        )
        self.assertEqual("failed", last["state"])
        self.assertEqual(1.8, last["runtime"])
        self.assertEqual("relation does not exist", last["error"])
        self.assertIsNotNone(last["started_at"])
        self.assertIsNotNone(last["finished_at"])
        self.assertEqual({"id": self.factory.user.id, "name": self.factory.user.name}, last["user"])

    def test_a_running_one_says_running(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, data_source=self.factory.data_source)
        self.a_run(notebook, cell, state=models.NotebookRun.RUNNING)

        last = self.opened(notebook)["cells"][0]["last_run"]

        self.assertEqual("running", last["state"])
        self.assertIsNone(last["finished_at"])

    def test_a_scheduled_run_has_no_user(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, data_source=self.factory.data_source)
        self.a_run(notebook, cell, user=False)

        self.assertIsNone(self.opened(notebook)["cells"][0]["last_run"]["user"])

    def test_a_cell_never_run_has_none(self):
        notebook = self.a_notebook()
        self.a_cell(notebook, data_source=self.factory.data_source)

        self.assertIsNone(self.opened(notebook)["cells"][0]["last_run"])

    def test_one_cell_on_its_own_carries_it_too(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, data_source=self.factory.data_source)
        self.a_run(notebook, cell)

        changed = self.change(notebook, cell, source="SELECT 2")

        self.assertEqual("ok", changed.json["last_run"]["state"])

    def test_a_public_reader_sees_how_but_not_who_or_the_error(self):
        notebook = self.a_notebook()
        cell = self.a_cell(notebook, data_source=self.factory.data_source)
        self.a_run(notebook, cell, state=models.NotebookRun.FAILED, error="host db-7.internal refused")
        token = self.make_request(
            "post", "/api/notebooks/{}/share".format(notebook.id), data={}, user=self.factory.user
        ).json["api_key"]

        shown = self.make_request("get", "/api/notebooks/public/{}".format(token), user=False).json

        last = shown["cells"][0]["last_run"]
        self.assertEqual("failed", last["state"])
        self.assertIsNone(last["user"])
        self.assertIsNone(last["error"])

    def test_it_is_one_query_however_many_cells(self):
        """
        Two cells and six cost the same statements, and exactly one of them is
        the DISTINCT ON that reads every cell's last run.
        """

        def notebook_of(count):
            notebook = self.a_notebook(name="{} cells".format(count))
            for nth in range(count):
                cell = self.a_cell(notebook, name="cell_{}".format(nth), source="SELECT 1", position=nth)
                self.a_run(notebook, cell)
                self.a_run(notebook, cell, state=models.NotebookRun.FAILED, error="no")
            return notebook

        small, large = notebook_of(2), notebook_of(6)
        self.opened(small)  # the first request warms what is cached per process

        # From cold both times: this session does not expire on commit, so
        # the cells made above would otherwise be in it for one and not the
        # other.
        db.session.expire_all()
        with statements() as for_two:
            two = self.opened(small)
        db.session.expire_all()
        with statements() as for_six:
            six = self.opened(large)

        self.assertEqual(2, len([one for one in two["cells"] if one["last_run"]]))
        self.assertEqual(6, len([one for one in six["cells"] if one["last_run"]]))
        self.assertEqual(len(for_two), len(for_six), "a statement per cell")
        self.assertEqual(1, len([one for one in for_six if "DISTINCT ON" in one]))


class TestInsertingAtAPosition(TextCellTestCase):
    def three_cells(self):
        notebook = self.a_notebook()
        cells = [
            self.a_cell(notebook, name=name, data_source=self.factory.data_source, position=nth)
            for nth, name in enumerate(("first", "second", "third"))
        ]
        return notebook, cells

    def positions(self, notebook):
        return {
            one.name: one.position
            for one in models.NotebookCell.query.filter(models.NotebookCell.notebook_id == notebook.id)
        }

    def test_the_cells_from_there_down_move_one_place_in_one_update(self):
        notebook, _ = self.three_cells()

        with statements() as sent:
            made = self.add(notebook, kind="sql", name="inserted", position=1)

        self.assertEqual(200, made.status_code)
        self.assertEqual(1, made.json["position"])
        self.assertEqual({"first": 0, "inserted": 1, "second": 2, "third": 3}, self.positions(notebook))
        shifts = [one for one in sent if one.lstrip().upper().startswith("UPDATE NOTEBOOK_CELLS")]
        self.assertEqual(1, len(shifts), shifts)

    def test_a_text_cell_goes_in_the_same_way(self):
        notebook, _ = self.three_cells()

        made = self.add(notebook, kind="text", source="## Then", position=0)

        self.assertEqual(0, made.json["position"])
        self.assertEqual({"first": 1, "second": 2, "third": 3, None: 0}, self.positions(notebook))

    def test_without_a_position_it_goes_last_and_moves_nothing(self):
        notebook, _ = self.three_cells()

        with statements() as sent:
            made = self.add(notebook, kind="sql", name="last")

        self.assertEqual(3, made.json["position"])
        self.assertFalse([one for one in sent if one.lstrip().upper().startswith("UPDATE NOTEBOOK_CELLS")])

    def test_a_position_that_is_not_a_place_is_a_400(self):
        notebook, _ = self.three_cells()

        self.assertEqual(400, self.add(notebook, kind="sql", position=-1).status_code)
        self.assertEqual(400, self.add(notebook, kind="sql", position="top").status_code)
        self.assertEqual({"first": 0, "second": 1, "third": 2}, self.positions(notebook))

    def test_a_cell_refused_after_the_shift_moves_nothing(self):
        """
        The shift and the insert are one transaction. The data source is
        checked after the shift, so refusing it is what shows the shift undone.
        """
        notebook, _ = self.three_cells()
        theirs = self.factory.create_data_source(group=self.factory.create_group())
        db.session.commit()

        refused = self.add(notebook, kind="sql", name="inserted", position=1, data_source_id=theirs.id)

        self.assertEqual(403, refused.status_code)
        # What the end of a real request does with what was never committed.
        # Here the test and the request share one session, so it is said.
        db.session.rollback()
        self.assertEqual({"first": 0, "second": 1, "third": 2}, self.positions(notebook))
