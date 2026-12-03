import React, { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import { groupBy, map, sortBy, uniq } from "lodash";

import DataSource from "@/services/data-source";

import { ChevronRightIcon, ChevronDownIcon, SearchIcon, TextLinesIcon } from "./icons";
import { cellState, isText, outlineWhen, rowsLabel, textHeading, FAILED, NOT_RUN, RUNNING, STALE } from "./cellStatus";

/*
  Down the left of a notebook: the Outline, and the Data that cells can read
  (plan/mocks/notebooks/Main.dc.html and SidebarData.dc.html).

  The outline is what makes a notebook of thirty cells navigable, and its
  dots say which cells are worth looking at before anybody scrolls: green
  ran, amber is out of date, hollow has not run.
*/
export default function NotebookSidebar({
  cells,
  running,
  current,
  onJump,
  handoffs,
  dataSources,
  compute,
  onInsertName,
  onAddSnippet,
  canEdit,
}) {
  const [tab, setTab] = useState("outline");

  return (
    <aside className="nb-sidebar" aria-label="Notebook sidebar" data-test="NotebookSidebar">
      <div className="nb-tabs" role="tablist" aria-label="Sidebar" data-test="SidebarTabs">
        <button
          type="button"
          role="tab"
          className="nb-tab"
          aria-selected={tab === "outline"}
          onClick={() => setTab("outline")}
          data-test="SidebarOutlineTab"
        >
          Outline
        </button>
        <button
          type="button"
          role="tab"
          className="nb-tab"
          aria-selected={tab === "data"}
          onClick={() => setTab("data")}
          data-test="SidebarDataTab"
        >
          Data
        </button>
      </div>
      {tab === "outline" ? (
        <>
          <Outline cells={cells} running={running} current={current} onJump={onJump} />
          {cells.some((cell) => !isText(cell)) && (
            <div className="nb-outline-legend" data-test="OutlineLegend">
              Green ran, amber is out of date, hollow has not run. Click a name to jump to it.
            </div>
          )}
        </>
      ) : (
        <SidebarData
          cells={cells}
          handoffs={handoffs}
          dataSources={dataSources}
          compute={compute}
          onInsertName={onInsertName}
          onAddSnippet={onAddSnippet}
          canEdit={canEdit}
        />
      )}
    </aside>
  );
}

NotebookSidebar.propTypes = {
  cells: PropTypes.arrayOf(PropTypes.object).isRequired,
  running: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  current: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onJump: PropTypes.func.isRequired,
  handoffs: PropTypes.arrayOf(PropTypes.object),
  dataSources: PropTypes.arrayOf(PropTypes.object),
  compute: PropTypes.object,
  onInsertName: PropTypes.func,
  onAddSnippet: PropTypes.func,
  canEdit: PropTypes.bool,
};

NotebookSidebar.defaultProps = {
  running: null,
  current: null,
  handoffs: [],
  dataSources: [],
  compute: null,
  onInsertName: () => {},
  onAddSnippet: () => {},
  canEdit: false,
};

const DOT = {
  [RUNNING]: ["nb-dot-running", "Running"],
  [FAILED]: ["nb-dot-failed", "Failed"],
  [STALE]: ["nb-dot-stale", "Out of date"],
  [NOT_RUN]: ["nb-dot-none", "Not run"],
};

/*
  Buttons, not links. `handleNavigationIntent` hands any <a href> to the
  router and does not look at `defaultPrevented`, so `#cell-7` would navigate
  away from the page; jumping within it is not navigation.
*/
export function Outline({ cells, running, current, onJump }) {
  const now = Date.now();
  return (
    <nav className="nb-outline" aria-label="Cells" data-test="Outline">
      {map(cells, (cell) => {
        const props = {
          key: cell.id,
          type: "button",
          className: cx("nb-outline-item", { "is-current": current === cell.id }),
          onClick: () => onJump(cell),
          "data-test": "OutlineItem",
        };
        if (isText(cell)) {
          return (
            <button {...props}>
              <TextLinesIcon />
              <span className="nb-outline-heading" data-test="OutlineHeading">
                {textHeading(cell.source) || "Text"}
              </span>
            </button>
          );
        }
        const state = cellState(cell, { running });
        const [dotClass, dotLabel] = DOT[state] || ["", "Ran"];
        return (
          <button {...props}>
            <span className={cx("nb-dot", dotClass)} aria-label={dotLabel} data-test="OutlineDot" />
            <span className="nb-outline-name" data-test="OutlineName">
              {cell.name}
            </span>
            <span className="nb-outline-when" data-test="OutlineWhen">
              {outlineWhen(cell, state, now)}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

Outline.propTypes = {
  cells: PropTypes.arrayOf(PropTypes.object).isRequired,
  running: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  current: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onJump: PropTypes.func.isRequired,
};

Outline.defaultProps = { running: null, current: null };

/*
  Starting points for reading files on a cluster. SQLDesk holds no storage
  keys: the cluster reads with its own, so these are code, not connections.
*/
export const SNIPPETS = [
  {
    title: "Parquet on S3 or Ceph",
    code: 'spark.read.parquet("s3a://…")',
    cell: 'events = spark.read.parquet("s3a://bucket/path/")\nevents.limit(10)',
  },
  {
    title: "CSV on HDFS",
    code: 'spark.read.option("header", True).csv("hdfs://…")',
    cell: 'raw = spark.read.option("header", True).csv("hdfs:///path/")\nraw.limit(10)',
  },
  {
    title: "A Hive or Iceberg table",
    code: 'spark.table("db.table")',
    cell: 'table = spark.table("db.table")\ntable.limit(10)',
  },
  {
    title: "Write a result back",
    code: 'daily.write.mode("overwrite").parquet("s3a://…")',
    cell: '# replace daily with the cell you want to keep\ndaily.write.mode("overwrite").parquet("s3a://bucket/path/")',
  },
];

/*
  A column's type in the words SidebarData uses. A handoff keeps SQLDesk's
  types, and "float" is any number with a fraction in it -- a decimal, to
  somebody reading a table of money.
*/
const TYPE_WORDS = { integer: "int", float: "decimal", string: "text", datetime: "timestamp" };

export function typeWord(type) {
  return TYPE_WORDS[type] || type;
}

function splitName(full) {
  const at = full.lastIndexOf(".");
  return at > 0 ? [full.slice(0, at), full.slice(at + 1)] : ["", full];
}

export function SidebarData({ cells, handoffs, dataSources, compute, onInsertName, onAddSnippet, canEdit }) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState({});
  const [schemas, setSchemas] = useState({});
  const wanted = search.trim().toLowerCase();
  const matches = (text) => !wanted || (text || "").toLowerCase().includes(wanted);
  const toggle = (key) => setOpen((was) => ({ ...was, [key]: !was[key] }));

  // The warehouses this notebook's SQL cells query, in the order they first
  // appear: the schema somebody needs is the one they are already using.
  const sources = useMemo(() => {
    const ids = uniq(cells.filter((cell) => cell.kind === "sql" && cell.data_source_id).map((c) => c.data_source_id));
    return ids.map((id) => (dataSources || []).find((one) => one.id === id)).filter(Boolean);
  }, [cells, dataSources]);

  useEffect(() => {
    let live = true;
    sources.forEach((source) => {
      if (schemas[source.id]) {
        return;
      }
      setSchemas((was) => ({ ...was, [source.id]: { loading: true, tables: [] } }));
      DataSource.fetchSchema(source)
        .then((tables) => live && setSchemas((was) => ({ ...was, [source.id]: { tables } })))
        .catch(() => live && setSchemas((was) => ({ ...was, [source.id]: { failed: true, tables: [] } })));
    });
    return () => {
      live = false;
    };
  }, [sources]); // eslint-disable-line react-hooks/exhaustive-deps

  const byName = {};
  cells.forEach((cell) => cell.name && (byName[cell.name] = cell));
  const fromCells = sortBy(handoffs || [], "position").filter(
    (one) => matches(one.name) || (one.columns || []).some((column) => matches(column.name))
  );

  return (
    <div className="nb-data" data-test="SidebarData">
      <label className="nb-search" data-test="SidebarSearchBox">
        <SearchIcon />
        <input
          aria-label="Search tables and columns"
          placeholder="Search tables and columns"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          data-test="SidebarSearch"
        />
      </label>

      <div className="nb-data-group" data-test="SidebarHandoffs">
        <p className="nb-sec" data-test="SidebarSection">
          From cells above
        </p>
        {fromCells.length === 0 && (
          <span className="nb-data-hint">
            {wanted ? "No cell output matches." : "Run a cell that ends in a table and later cells can read it here."}
          </span>
        )}
        {fromCells.map((one) => {
          const cell = byName[one.name];
          const stale = cell && cellState(cell) === STALE;
          const expanded = open[`cell:${one.name}`] || (!!wanted && !matches(one.name));
          const rows = cell && cell.last_run && cell.last_run.rows;
          return (
            <React.Fragment key={one.name}>
              <button
                type="button"
                className="nb-tbl"
                aria-expanded={!!expanded}
                onClick={() => toggle(`cell:${one.name}`)}
                data-test="SidebarHandoff"
              >
                {expanded ? <ChevronDownIcon size={10} color="#6f6b66" /> : <ChevronRightIcon />}
                <span className="nb-tbl-name" data-test="SidebarName">
                  {one.name}
                </span>
                {stale ? (
                  <span className="nb-tbl-n" style={{ color: "var(--color-warning)" }} data-test="SidebarCount">
                    out of date
                  </span>
                ) : (
                  rows !== null &&
                  rows !== undefined && (
                    <span className="nb-tbl-n" data-test="SidebarCount">
                      {rowsLabel(rows)}
                    </span>
                  )
                )}
              </button>
              {expanded &&
                (one.columns || [])
                  .filter((column) => matches(one.name) || matches(column.name))
                  .map((column) => (
                    <div className="nb-col" key={column.name} data-test="SidebarColumn">
                      <span>{column.name}</span>
                      <span>{typeWord(column.type)}</span>
                    </div>
                  ))}
            </React.Fragment>
          );
        })}
      </div>

      {sources.map((source) => (
        <SourceSchema
          key={source.id}
          source={source}
          schema={schemas[source.id]}
          matches={matches}
          wanted={wanted}
          open={open}
          toggle={toggle}
          onInsertName={onInsertName}
        />
      ))}

      {compute && compute.kind === "spark" && (
        <div className="nb-data-group nb-data-group-files" data-test="SidebarFiles">
          <p className="nb-sec" data-test="SidebarSection">
            Read files on the cluster
          </p>
          <span className="nb-data-note" data-test="SidebarFilesNote">
            {`This notebook runs on ${compute.name}. Each of these adds a Python cell you finish yourself.`}
          </span>
          {SNIPPETS.map((snippet) => (
            <button
              key={snippet.title}
              type="button"
              className="nb-snip"
              disabled={!canEdit}
              onClick={() => onAddSnippet(snippet.cell)}
              data-test="SidebarSnippet"
            >
              <span className="nb-snip-title">{snippet.title}</span>
              <code>{snippet.code}</code>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

SidebarData.propTypes = {
  cells: PropTypes.arrayOf(PropTypes.object).isRequired,
  handoffs: PropTypes.arrayOf(PropTypes.object),
  dataSources: PropTypes.arrayOf(PropTypes.object),
  compute: PropTypes.object,
  onInsertName: PropTypes.func,
  onAddSnippet: PropTypes.func,
  canEdit: PropTypes.bool,
};

SidebarData.defaultProps = {
  handoffs: [],
  dataSources: [],
  compute: null,
  onInsertName: () => {},
  onAddSnippet: () => {},
  canEdit: false,
};

// A schema can be thousands of tables; the sidebar is for finding one.
const MOST_TABLES = 200;

function SourceSchema({ source, schema, matches, wanted, open, toggle, onInsertName }) {
  const tables = (schema && schema.tables) || [];
  const groups = groupBy(
    tables.filter((table) => matches(table.name)),
    (table) => splitName(table.name)[0]
  );
  const names = Object.keys(groups).sort();
  let shown = 0;
  return (
    <div className="nb-data-group" data-test="SidebarSchema">
      <p className="nb-sec" data-test="SidebarSection">
        {source.name}
      </p>
      {schema && schema.loading && <span className="nb-data-hint">Loading the schema…</span>}
      {schema && schema.failed && <span className="nb-data-hint">The schema could not be read.</span>}
      {names.map((group) => {
        const key = `schema:${source.id}:${group}`;
        const expanded = !group || open[key] || !!wanted || names.length === 1;
        return (
          <React.Fragment key={group || "-"}>
            {group && (
              <button
                type="button"
                className="nb-tbl"
                aria-expanded={!!expanded}
                onClick={() => toggle(key)}
                data-test="SidebarSchemaGroup"
              >
                {expanded ? <ChevronDownIcon size={10} color="#6f6b66" /> : <ChevronRightIcon />}
                <span className="nb-tbl-name" data-test="SidebarName">
                  {group}
                </span>
                <span className="nb-tbl-n" data-test="SidebarCount">{`${groups[group].length} tables`}</span>
              </button>
            )}
            {expanded &&
              groups[group].map((table) => {
                shown += 1;
                if (shown > MOST_TABLES) {
                  return null;
                }
                return (
                  <button
                    key={table.name}
                    type="button"
                    className="nb-tbl"
                    style={{ paddingLeft: group ? 26 : 8 }}
                    onClick={() => onInsertName(table.name)}
                    data-test="SidebarTable"
                  >
                    <span className="nb-tbl-name" data-test="SidebarName">
                      {splitName(table.name)[1]}
                    </span>
                  </button>
                );
              })}
          </React.Fragment>
        );
      })}
      {tables.length > 0 && (
        <span className="nb-data-hint" data-test="SidebarHint">
          Click a table to put its name in the editor.
        </span>
      )}
    </div>
  );
}

SourceSchema.propTypes = {
  source: PropTypes.object.isRequired,
  schema: PropTypes.object,
  matches: PropTypes.func.isRequired,
  wanted: PropTypes.string,
  open: PropTypes.object.isRequired,
  toggle: PropTypes.func.isRequired,
  onInsertName: PropTypes.func.isRequired,
};

SourceSchema.defaultProps = { schema: null, wanted: "" };
