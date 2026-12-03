"""Text cells in a notebook, and each cell title moved into one above it.

A text cell is Markdown for the reader. It never runs, nothing reads it, so it
has no name -- which is why `name` stops being NOT NULL here.

The redesigned page shows no titles: the prose between the steps is a text
cell. So every titled cell gets a `### Title` text cell directly above it,
rather than the title disappearing from the page on upgrade. The `title`
column is kept as it was, so a downgrade loses nothing that was there before.
`options.fromTitle` marks the cells this made.

Positions are renumbered per notebook to make room -- 0, 1, 2 ... in the old
order, plus one for every heading inserted above -- in one statement.

Downgrading deletes every text cell, including ones people wrote after the
upgrade: the version before this cannot show or run them. Their runs go
first, since a cell that was code and became text keeps its history.

Revision ID: 8d2c4e6a1b93
Revises: b2f6d9e4a1c7
Create Date: 2026-12-02

"""

import sqlalchemy as sa
from alembic import op

revision = "8d2c4e6a1b93"
down_revision = "b2f6d9e4a1c7"
branch_labels = None
depends_on = None


def upgrade():
    op.alter_column("notebook_cells", "name", existing_type=sa.String(length=255), nullable=True)
    op.execute(
        """
        WITH numbered AS (
            SELECT id,
                   row_number() OVER w - 1 AS nth,
                   count(*) FILTER (WHERE title IS NOT NULL AND btrim(title) <> '') OVER w AS titled_so_far
            FROM notebook_cells
            WINDOW w AS (
                PARTITION BY notebook_id ORDER BY position, id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            )
        )
        UPDATE notebook_cells
        SET position = numbered.nth + numbered.titled_so_far
        FROM numbered
        WHERE notebook_cells.id = numbered.id
        """
    )
    op.execute(
        """
        INSERT INTO notebook_cells (notebook_id, name, kind, source, position, options, created_at, updated_at)
        SELECT notebook_id, NULL, 'text', '### ' || btrim(title), position - 1,
               '{"fromTitle": true}'::jsonb, now(), now()
        FROM notebook_cells
        WHERE kind <> 'text' AND title IS NOT NULL AND btrim(title) <> ''
        """
    )


def downgrade():
    op.execute(
        "DELETE FROM notebook_runs WHERE cell_id IN (SELECT id FROM notebook_cells WHERE kind = 'text')"
    )
    op.execute("DELETE FROM notebook_cells WHERE kind = 'text'")
    op.alter_column("notebook_cells", "name", existing_type=sa.String(length=255), nullable=False)
