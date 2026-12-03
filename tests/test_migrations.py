import io
import logging
import os
import re
from contextlib import redirect_stdout

from alembic.config import Config
from alembic.script import ScriptDirectory

from sqldesk.models import db
from tests import BaseTestCase


def test_only_single_head_revision_in_migrations():
    """
    If multiple developers are working on migrations and one of them is merged before the
    other you might end up with multiple heads (multiple revisions with the same down_revision).

    This makes sure that there is only a single head revision in the migrations directory.

    Adopted from https://blog.jerrycodes.com/multiple-heads-in-alembic-migrations/.
    """
    config = Config(os.path.join("migrations", "alembic.ini"))
    config.set_main_option("script_location", "migrations")
    script = ScriptDirectory.from_config(config)

    # This will raise if there are multiple heads
    script.get_current_head()


#: Migrations that read the database while they run, and so cannot be
#: compiled without one. All of them are inherited from Redash; every
#: migration written since has to compile, which is what the tests below are
#: for. Adding to this list is a decision, not a fix.
NEEDS_A_LIVE_DATABASE = {
    "0f740a081d20",
    "1038c2174f5d",
    "5ec5c84ba61e",
    "640888ce445d",
    "6b5be7e0a0ef",
    "73beceabb948",
    "89bc7873a3e0",
    "969126bd800f",
    "98af61feea92",
    "9e8c841d1a30",
    "d7d747033183",
    "e7004224f284",
}

INDEX_STATEMENT = re.compile(r"^(CREATE|DROP)\s+(UNIQUE\s+)?INDEX\b", re.IGNORECASE)


def _offline_sql(config, command_name, spec):
    """The statements a migration would run, without running them."""
    from alembic import command

    out = io.StringIO()
    with redirect_stdout(out):
        getattr(command, command_name)(config, spec, sql=True)

    statements = []
    for raw in out.getvalue().split(";"):
        body = "\n".join(line for line in raw.splitlines() if not line.strip().startswith("--")).strip()
        # alembic wraps the run and stamps the version itself; neither is the
        # migration's own work.
        if body and body.upper() not in ("BEGIN", "COMMIT") and "alembic_version" not in body:
            statements.append(body)
    return statements


def _each_migration(config):
    script = ScriptDirectory.from_config(config)
    for revision in script.walk_revisions():
        if revision.down_revision is None or revision.revision in NEEDS_A_LIVE_DATABASE:
            continue
        down = revision.down_revision
        yield revision.revision, (down[0] if isinstance(down, tuple) else down)


class MigrationsTest(BaseTestCase):
    """
    Migrations are never replayed by this suite: the schema is built with
    `create_all` and stamped at head. So a migration whose SQL is wrong fails
    on nobody's machine until it meets a database -- which is how
    `a3f5c07be41d` shipped with `op.inline_literal` where it wanted
    `sa.text`, writing a partial index's predicate as a quoted string that
    Postgres rejects as a boolean. The whole suite was green; the first real
    `db upgrade` was not.
    """

    def _config(self):
        return self.app.extensions["migrate"].migrate.get_config(None)

    def test_every_migration_compiles(self):
        """The cheap half: anything that will not compile raises here."""
        config = self._config()
        compiled = 0
        for revision, down in _each_migration(config):
            _offline_sql(config, "upgrade", "{}:{}".format(down, revision))
            _offline_sql(config, "downgrade", "{}:{}".format(revision, down))
            compiled += 1

        # A guard on the guard: an exclusion list that grew to cover
        # everything would leave this passing while checking nothing.
        self.assertGreater(compiled, 10)

    def test_compiling_one_leaves_the_rest_of_the_process_able_to_log(self):
        """
        `migrations/env.py` calls `fileConfig`, and its `disable_existing_loggers`
        defaults to on: it switches off every logger that exists by then.

        In this suite that silenced `sqldesk.query_runner.clickhouse` for
        everything after this file, so the test guarding a ClickHouse password
        out of the log passed alone and failed in a full run. In `manage db
        upgrade` or `manage database create_tables` it silences the
        application's own logging for the rest of the process.
        """
        logger = logging.getLogger("sqldesk.a_logger_that_already_existed")
        self.assertFalse(logger.disabled)

        _offline_sql(self._config(), "upgrade", "a3f5c07be41d:c9f1a67b3d84")

        self.assertFalse(logger.disabled, "a migration switched off a logger that already existed")
        self.assertTrue(logger.isEnabledFor(logging.WARNING))

    def test_index_migrations_are_run_against_postgres(self):
        """
        The half that catches SQL a database rejects rather than a compiler.

        Compiling is not enough: `op.inline_literal` produces a perfectly
        valid quoted string, and only Postgres knows a partial index's
        predicate has to be a boolean. So every migration that does nothing
        but add or drop indexes -- which is safe to undo and redo -- is
        actually executed here, on the schema `create_all` just built.
        """
        config = self._config()
        run = 0
        for revision, down in _each_migration(config):
            up = _offline_sql(config, "upgrade", "{}:{}".format(down, revision))
            back = _offline_sql(config, "downgrade", "{}:{}".format(revision, down))
            statements = up + back
            if not up or not all(INDEX_STATEMENT.match(s) for s in statements):
                continue
            # `CREATE INDEX CONCURRENTLY` cannot run inside a transaction, and
            # a test that ran it outside one would leave the index behind.
            if any("CONCURRENTLY" in s.upper() for s in statements):
                continue

            # The index is already there, because `create_all` reads the same
            # model metadata the migration was written from. Take it away and
            # put it back, which runs both halves.
            for statement in back + up:
                db.session.execute(statement)
            db.session.commit()
            run += 1

        self.assertGreater(run, 0, "no index migration was executed")

    def test_the_grid_migration_doubles_positions_and_spares_everything_else(self):
        """
        `c9f1a67b3d84` rewrites live data, which makes it the one migration
        here that can destroy something rather than merely fail.

        `jsonb_set` returns NULL if any argument is NULL, so a widget with no
        `position` -- or a position missing one of the four keys -- would have
        its whole `options` replaced by NULL, taking its parameter mappings
        with it. Upstream's 6-to-12 migration has exactly that hole. This
        runs the real SQL against real rows to show that ours does not.
        """
        config = self._config()
        spec = "a3f5c07be41d:c9f1a67b3d84"
        up = _offline_sql(config, "upgrade", spec)
        down = _offline_sql(config, "downgrade", "c9f1a67b3d84:a3f5c07be41d")
        self.assertTrue(up, "the migration compiled to nothing")

        ordinary = self.factory.create_widget(
            options={
                "position": {"col": 3, "row": 4, "sizeX": 6, "sizeY": 3, "autoHeight": False},
                "parameterMappings": {"region": {"type": "dashboard-level"}},
            }
        )
        # Sizes itself to its contents; doubling has to keep it negative.
        auto = self.factory.create_widget(options={"position": {"col": 0, "row": 0, "sizeX": 6, "sizeY": -1}})
        # A textbox saved before positions existed at all.
        positionless = self.factory.create_widget(options={"parameterMappings": {}})
        db.session.commit()
        ids = (ordinary.id, auto.id, positionless.id)

        def options_of(widget_id):
            row = db.session.execute("SELECT options FROM widgets WHERE id = :id", {"id": widget_id}).scalar()
            return row

        for statement in up:
            db.session.execute(statement)
        db.session.commit()

        after = options_of(ordinary.id)["position"]
        self.assertEqual(
            {"col": 6, "row": 8, "sizeX": 12, "sizeY": 6},
            {key: after[key] for key in ("col", "row", "sizeX", "sizeY")},
        )
        self.assertFalse(after["autoHeight"], "keys it does not own should be left alone")
        self.assertEqual(
            {"region": {"type": "dashboard-level"}},
            options_of(ordinary.id)["parameterMappings"],
            "the rest of options has to survive",
        )
        self.assertEqual(-2, options_of(auto.id)["position"]["sizeY"], "auto height must stay negative")
        self.assertEqual(
            {"parameterMappings": {}}, options_of(positionless.id), "a widget with no position is not touched"
        )

        for statement in down:
            db.session.execute(statement)
        db.session.commit()

        back = options_of(ordinary.id)["position"]
        self.assertEqual(
            {"col": 3, "row": 4, "sizeX": 6, "sizeY": 3},
            {key: back[key] for key in ("col", "row", "sizeX", "sizeY")},
            "downgrade has to put back exactly what was there",
        )
        self.assertEqual(-1, options_of(auto.id)["position"]["sizeY"])
        self.assertTrue(all(options_of(i) is not None for i in ids), "no widget lost its options")

    def test_the_text_cell_migration_puts_each_title_above_its_cell(self):
        """
        `8d2c4e6a1b93` rewrites every notebook's positions and inserts cells,
        so it is run for real: two notebooks, titled and untitled cells, and
        positions with a gap in them, which renumbering has to close.
        """
        from sqldesk import models

        config = self._config()
        up = _offline_sql(config, "upgrade", "b2f6d9e4a1c7:8d2c4e6a1b93")
        down = _offline_sql(config, "downgrade", "8d2c4e6a1b93:b2f6d9e4a1c7")

        def a_notebook(name):
            notebook = models.Notebook(org=self.factory.org, user=self.factory.user, name=name)
            db.session.add(notebook)
            db.session.flush()
            return notebook

        def a_cell(notebook, name, position, title=None):
            db.session.add(
                models.NotebookCell(notebook=notebook, name=name, source="SELECT 1", position=position, title=title)
            )

        first, second = a_notebook("first"), a_notebook("second")
        a_cell(first, "orders", 0, title="Pull the orders")
        a_cell(first, "plain", 1)
        a_cell(first, "summary", 5, title="  Sum it  ")
        a_cell(first, "blank", 6, title="   ")
        a_cell(second, "only", 3)
        db.session.commit()

        def cells(notebook):
            return db.session.execute(
                "SELECT name, kind, source, position, options FROM notebook_cells "
                "WHERE notebook_id = :id ORDER BY position",
                {"id": notebook.id},
            ).fetchall()

        def name_is_nullable():
            return db.session.execute(
                "SELECT is_nullable FROM information_schema.columns "
                "WHERE table_name = 'notebook_cells' AND column_name = 'name'"
            ).scalar()

        try:
            # The schema is the head's, so the column is nullable already: go
            # down first, to the schema this upgrades from.
            for statement in down:
                db.session.execute(statement)
            db.session.commit()
            self.assertEqual("NO", name_is_nullable())

            for statement in up:
                db.session.execute(statement)
            db.session.commit()

            self.assertEqual("YES", name_is_nullable())
            self.assertEqual(
                [
                    (None, "text", "### Pull the orders", 0, {"fromTitle": True}),
                    ("orders", "sql", "SELECT 1", 1, {}),
                    ("plain", "sql", "SELECT 1", 2, {}),
                    (None, "text", "### Sum it", 3, {"fromTitle": True}),
                    ("summary", "sql", "SELECT 1", 4, {}),
                    ("blank", "sql", "SELECT 1", 5, {}),
                ],
                [tuple(row) for row in cells(first)],
            )
            self.assertEqual([("only", "sql", "SELECT 1", 0, {})], [tuple(row) for row in cells(second)])

            for statement in down:
                db.session.execute(statement)
            db.session.commit()

            self.assertEqual("NO", name_is_nullable())
            self.assertEqual(
                ["orders", "plain", "summary", "blank"], [row[0] for row in cells(first)], "the text cells go"
            )
        finally:
            # Leave the schema as `create_all` made it for every test after.
            db.session.rollback()
            db.session.execute("ALTER TABLE notebook_cells ALTER COLUMN name DROP NOT NULL")
            db.session.commit()

    def test_encrypted_columns_are_stored_the_way_the_existing_ones_are(self):
        """
        `EncryptedType` writes bytes. A migration that declares its
        `encrypted_options` as Text accepts every write and fails on every
        read with "string argument without an encoding" -- and passes this
        suite, because the schema here comes from `create_all` on the models
        rather than from the migrations.

        So: whatever DDL type the established encrypted columns compile to,
        any new one compiles to the same.
        """
        from sqldesk import models

        dialect = db.engine.dialect
        established = models.DataSource.__table__.c.encrypted_options.type.compile(dialect)

        for model in (models.NotificationDestination,):
            column = model.__table__.c.encrypted_options
            self.assertEqual(
                established,
                column.type.compile(dialect),
                "{}.encrypted_options is {} where DataSource's is {}".format(
                    model.__tablename__, column.type.compile(dialect), established
                ),
            )


def _defined_types(config):
    """
    The type each migration gives each column it creates or changes, in
    order, from the SQL it would run: `{(table, column): type}` with the
    last word winning.
    """
    script = ScriptDirectory.from_config(config)
    defined = {}
    for revision in reversed(list(script.walk_revisions())):
        if revision.down_revision is None or revision.revision in NEEDS_A_LIVE_DATABASE:
            continue
        down = revision.down_revision
        down = down[0] if isinstance(down, tuple) else down
        for statement in _offline_sql(config, "upgrade", "{}:{}".format(down, revision.revision)):
            created = re.match(r"CREATE TABLE (\w+) \((.*)\)\s*$", statement, re.DOTALL)
            if created:
                for line in created.group(2).splitlines():
                    column = re.match(r"\s*(\w+) ([A-Z]+)", line)
                    if column and column.group(1) not in ("PRIMARY", "FOREIGN", "UNIQUE", "CONSTRAINT", "CHECK"):
                        defined[(created.group(1), column.group(1))] = column.group(2)
                continue
            added = re.match(r"ALTER TABLE (\w+) ADD COLUMN (\w+) ([A-Z]+)", statement)
            if added:
                defined[(added.group(1), added.group(2))] = added.group(3)
                continue
            changed = re.match(r"ALTER TABLE (\w+) ALTER COLUMN (\w+) TYPE ([A-Z]+)", statement)
            if changed:
                defined[(changed.group(1), changed.group(2))] = changed.group(3)
    return defined


class TestWhatTheMigrationsCreate(BaseTestCase):
    """
    The schema under test comes from `create_all` on the models, so a
    migration that disagrees with its model is wrong only on a real install
    -- one that went through `db upgrade`. These read the migrations instead.
    """

    def _config(self):
        return self.app.extensions["migrate"].migrate.get_config(None)

    def test_every_column_the_models_store_as_bytes_is_created_as_bytes(self):
        """
        `EncryptedType` writes bytes. A migration that makes its column Text
        takes every write and fails every read with "string argument without
        an encoding": `f9b3d61c48a7` did this to the Slack bot token, and
        Settings -> Slack answered 500 on every install old enough to have
        run it. `d2b81f4a7c65` had a comment warning of exactly this; a
        comment is not a test.
        """
        from sqlalchemy.dialects import postgresql

        dialect = postgresql.dialect()
        defined = _defined_types(self._config())

        checked = []
        for table in db.metadata.sorted_tables:
            for column in table.columns:
                if column.type.compile(dialect) != "BYTEA" or (table.name, column.name) not in defined:
                    continue
                checked.append("{}.{}".format(table.name, column.name))
                self.assertEqual(
                    "BYTEA",
                    defined[(table.name, column.name)],
                    "{}.{} is bytes in the model and {} in its migration".format(
                        table.name, column.name, defined[(table.name, column.name)]
                    ),
                )

        # A guard on the guard: if the SQL stopped parsing, this would pass
        # having looked at nothing.
        self.assertIn("slack_workspaces.encrypted_bot_token", checked)


class TestTheSlackTokenIsReadableAgain(BaseTestCase):
    """
    `d7e3ae10b9a9` on the database an install old enough to have run the
    Text version of `f9b3d61c48a7` actually has.
    """

    REVISION = "d7e3ae10b9a9"

    def _column_type(self):
        return db.session.execute(
            "SELECT data_type FROM information_schema.columns"
            " WHERE table_schema = current_schema() AND table_name = 'slack_workspaces'"
            " AND column_name = 'encrypted_bot_token'"
        ).scalar()

    def _migrate(self):
        from alembic.migration import MigrationContext
        from alembic.operations import Operations

        config = self.app.extensions["migrate"].migrate.get_config(None)
        module = ScriptDirectory.from_config(config).get_revision(self.REVISION).module
        # On the session's own connection, so the ALTER does not wait on a
        # lock this test is holding.
        context = MigrationContext.configure(db.session.connection())
        with Operations.context(context):
            module.upgrade()
        db.session.commit()

    def _save(self, token):
        from sqldesk import models

        db.session.add(models.SlackWorkspace(org=self.factory.org, bot_token=token, team_name="Acme"))
        db.session.commit()
        db.session.expunge_all()

    def _read(self):
        from sqldesk import models

        found = models.SlackWorkspace.query.filter(models.SlackWorkspace.org_id == self.factory.org.id).first()
        return found.bot_token

    def tearDown(self):
        # The schema is built once per run, so a column left as text would
        # break every later test that touches Slack.
        db.session.rollback()
        if self._column_type() != "bytea":
            db.session.execute("TRUNCATE slack_workspaces")
            db.session.execute(
                "ALTER TABLE slack_workspaces ALTER COLUMN encrypted_bot_token TYPE bytea"
                " USING encrypted_bot_token::bytea"
            )
            db.session.commit()
        super().tearDown()

    def test_an_upgraded_install_reads_its_token_again_without_pasting_it(self):
        token = "xoxb-1234-5678-abcdefghijklmnop"
        db.session.execute("ALTER TABLE slack_workspaces ALTER COLUMN encrypted_bot_token TYPE text")
        db.session.commit()
        self._save(token)

        # What the install was doing: the write went in, and every read
        # since raises.
        with self.assertRaises(TypeError):
            self._read()
        db.session.rollback()

        self._migrate()

        self.assertEqual("bytea", self._column_type())
        self.assertEqual(token, self._read())

    def test_on_a_column_that_is_already_bytes_it_changes_nothing(self):
        # A fresh install, or one fixed by hand with the ALTER from the
        # release notes.
        token = "xoxb-already-fine"
        self._save(token)

        self._migrate()

        self.assertEqual("bytea", self._column_type())
        self.assertEqual(token, self._read())

    def test_it_follows_the_last_release_so_there_is_one_head(self):
        config = self.app.extensions["migrate"].migrate.get_config(None)
        script = ScriptDirectory.from_config(config)

        self.assertEqual("a8d3f6c1e924", script.get_revision(self.REVISION).down_revision)
        # Raises if there is more than one; which revision is newest is not
        # this migration's business.
        script.get_current_head()
