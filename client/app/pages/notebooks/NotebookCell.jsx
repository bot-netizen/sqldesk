import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Dropdown from "antd/lib/dropdown";
import Menu from "antd/lib/menu";
import Modal from "antd/lib/modal";
import Tooltip from "antd/lib/tooltip";
import { map } from "lodash";

import { getEditorComponents } from "@/components/queries/editor-components";
import Notebook from "@/services/notebook";
import { Renderer } from "@/components/visualizations/visualizationComponents";
import { fetchDataFromJob } from "@/services/query-result";
import { clientConfig } from "@/services/auth";
import { formatDateTime } from "@/lib/utils";
import { createNumberFormatter } from "@sqldesk/viz/lib/lib/value-format";
import notification from "@/services/notification";

import CellVisualizationDialog from "./CellVisualizationDialog";
import CellFigure from "./CellFigure";
import popupInPage from "./popup";
import { CellsIcon, ChevronDownIcon, ChevronRightIcon, DatabaseIcon, DotsIcon, PlayIcon } from "./icons";
import {
  cellMeta,
  cellNotice,
  cellState,
  clock,
  rowsLabel,
  stopwatch,
  FAILED,
  NOT_RUN,
  RAN,
  RUNNING,
  STALE,
} from "./cellStatus";

/*
  One cell (plan/mocks/notebooks/Main.dc.html and CellStates.dc.html).

  Three things here are the design rather than decoration.

  **The reason a cell cannot run comes from the server** (`cannot_run`) and
  is shown before anybody presses Run. Those limits need the install's
  settings and the other cells' state, so working them out again here would
  be a second copy of the rules.

  **Out of date is shown and never fixed.** If this cell read `orders` and
  `orders` has run since, the rows here are what was computed from data that
  has moved on. Re-running is the reader's decision; replacing it quietly is
  how a notebook lies. The rows stay, dimmed, under a sentence saying so.

  **A table is a preview of what the next cell reads.** Five rows and the
  sentence under them: how many there are, and the name a later cell reads
  them by. The whole result is in the notebook's own store, so the preview
  is never mistaken for the handoff.
*/

const KIND_LABEL = { sql: "SQL", python: "Python", scala: "Scala" };

// A notebook cell grows with its code: no inner scrolling, no gutter, no
// current-line band, which is how the mock draws a code block.
const ACE_OPTIONS = {
  maxLines: Infinity,
  minLines: 1,
  showGutter: false,
  highlightActiveLine: false,
  highlightGutterLine: false,
  showFoldWidgets: false,
};

export const PREVIEW_ROWS = 5;
// A chart's height until somebody drags it: Main.dc.html's, legend to labels.
export const CHART_HEIGHT = 244;
// What an out-of-date cell keeps showing, dimmed under its notice.
export const STALE_ROWS = 3;

export default function NotebookCell({
  cell,
  cells,
  notebookId,
  dataSources,
  canEdit,
  compute,
  available,
  running,
  onRunningChanged,
  onChanged,
  onRemoved,
  onMove,
  onRunUpTo,
  isFirst,
  isLast,
  current,
  onSelect,
  registerEditor,
  stoppedRunAll,
  focusOnMount,
}) {
  const [source, setSource] = useState(cell.source || "");
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [startedAt, setStartedAt] = useState(null);
  const latestResultId = cell.latest_result_id;
  const { QueryEditor } = useMemo(() => getEditorComponents(null), []);
  const mounted = useRef(true);
  const editor = useRef(null);
  const options = cell.options || {};

  useEffect(() => () => (mounted.current = false), []);
  useEffect(() => setSource(cell.source || ""), [cell.id, cell.source]);
  useEffect(() => {
    if (registerEditor) {
      registerEditor(cell.id, editor);
      return () => registerEditor(cell.id, null);
    }
    return undefined;
  }, [cell.id, registerEditor]);

  /*
    The saved output, fetched per cell, through the notebook rather than a
    query: a cell has no query id, and the data source's own permission is
    checked at that endpoint, so a reader allowed the notebook but never the
    warehouse is refused the rows rather than the page.
  */
  useEffect(() => {
    if (!latestResultId) {
      setResult(null);
      return undefined;
    }
    let live = true;
    Notebook.cellResult(notebookId, cell.id)
      .then((found) => live && setResult(found))
      .catch(() => live && setResult(null));
    return () => {
      live = false;
    };
  }, [latestResultId, notebookId, cell.id]);

  const save = useCallback(
    (changes) => {
      if (!canEdit) {
        return Promise.resolve(cell);
      }
      return Notebook.saveCell(notebookId, cell.id, changes).then((saved) => {
        onChanged(saved);
        return saved;
      });
    },
    [canEdit, notebookId, cell, onChanged]
  );

  const setOption = useCallback((changes) => save({ options: { ...(cell.options || {}), ...changes } }), [cell, save]);

  const run = useCallback(() => {
    setError(null);
    setBusy(true);
    setStartedAt(Date.now());
    onRunningChanged(true);
    // Saved first, so what runs is what is on the screen. A cell whose text
    // only reached the server on blur would run its previous version.
    const started = source !== cell.source ? save({ source }) : Promise.resolve(cell);
    started
      .then(() => Notebook.runCell(notebookId, cell.id))
      .then((response) => fetchDataFromJob(response.job.id))
      .then(() => onChanged(null))
      .catch((reason) => {
        const message = reason && reason.message ? reason.message : String(reason || "This cell failed.");
        if (mounted.current) {
          setError(message);
        }
        onChanged(null);
      })
      .finally(() => {
        if (mounted.current) {
          setBusy(false);
          setStartedAt(null);
          onRunningChanged(false);
        }
      });
  }, [source, cell, notebookId, save, onChanged, onRunningChanged]);

  const stop = useCallback(() => {
    Notebook.stop(notebookId).then(({ stopped }) => {
      if (!stopped) {
        notification.warning("There was no cell running to stop.");
      }
    });
  }, [notebookId]);

  /*
    The chart editor, on the rows on the page -- the stored slice, not the
    whole handoff. A chart of four million points is a smear, and the editor
    would have to pull all of them through the browser to make it.
  */
  const visualize = useCallback(() => {
    const data = (result && result.data) || null;
    if (!data) {
      return;
    }
    CellVisualizationDialog.showModal({ cell, data }).onClose((visualization) =>
      // Removing the chart is in its dialog, beside Save: the cell menu is
      // the one CellStates.dc.html draws, and has no chart in it.
      save({
        options: visualization
          ? { ...(cell.options || {}), visualization, view: "chart" }
          : { ...(cell.options || {}), visualization: null, view: "table" },
      })
    );
  }, [cell, result, save]);

  const remove = useCallback(() => {
    Modal.confirm({
      title: `Delete ${cell.name}?`,
      content: "Its code and its result go with it. Cells below that read it will stop working.",
      okText: "Delete",
      okType: "danger",
      cancelText: "Keep it",
      onOk: () => Notebook.deleteCell(notebookId, cell.id).then(() => onRemoved(cell)),
    });
  }, [notebookId, cell, onRemoved]);

  const typedSomething = !!(source || "").trim();
  const blocked = cell.cannot_run && !(cell.cannot_run_code === "empty" && typedSomething);
  const state = busy ? RUNNING : cellState(cell, { running });
  const failure = error || (state === FAILED && cell.last_run && cell.last_run.error) || null;
  const shownState = error && state !== RUNNING ? FAILED : state;
  const produced = options.produced;
  const hideCode = !!options.hideCode;
  const hideOutput = !!options.hideOutput;
  const left = !!options.leaveOutOfReport;
  const notice = cellNotice(cell, shownState, cells);
  const isRunning = shownState === RUNNING;
  const missing = cell.missing_inputs || [];

  const menu = (
    <Menu className="nb-menu nb-cell-menu-list" data-test="CellMenuItems">
      <Menu.Item key="code" onClick={() => setOption({ hideCode: !hideCode })} data-test="ToggleCode">
        <span className="nb-check">{hideCode ? "✓" : ""}</span>Hide code
      </Menu.Item>
      <Menu.Item key="output" onClick={() => setOption({ hideOutput: !hideOutput })} data-test="ToggleOutput">
        <span className="nb-check">{hideOutput ? "✓" : ""}</span>Hide output
      </Menu.Item>
      <Menu.Item key="report" onClick={() => setOption({ leaveOutOfReport: !left })} data-test="ToggleReport">
        <span className="nb-check">{left ? "✓" : ""}</span>Leave out of the report
      </Menu.Item>
      <Menu.Divider />
      {produced === "table" && cell.last_run_at && (
        <Menu.Item key="download" data-test="DownloadCellMenu">
          <a href={Notebook.downloadUrl(notebookId, cell.id)} download>
            <span className="nb-check" />
            Download CSV
          </a>
        </Menu.Item>
      )}
      <Menu.Item key="up" disabled={isFirst} onClick={() => onMove(cell, -1)} data-test="MoveUp">
        <span className="nb-check" />
        Move up
      </Menu.Item>
      <Menu.Item key="down" disabled={isLast} onClick={() => onMove(cell, 1)} data-test="MoveDown">
        <span className="nb-check" />
        Move down
      </Menu.Item>
      <Menu.Divider />
      <Menu.Item key="remove" danger onClick={remove} data-test="RemoveCell">
        <span className="nb-check" />
        Delete cell
      </Menu.Item>
    </Menu>
  );

  return (
    <section
      id={`cell-${cell.id}`}
      className={cx("nb-cell notebook-cell", `notebook-cell-${cell.kind}`, { "is-failed": shownState === FAILED })}
      aria-label={`${KIND_LABEL[cell.kind] || cell.kind} cell ${cell.name}`}
      data-test="Cell"
      data-cell={cell.name}
      data-state={shownState}
      onMouseDown={() => onSelect(cell.id)}
      onFocus={() => current !== cell.id && onSelect(cell.id)}
    >
      {shownState === RUNNING && <div className="nb-cell-progress" role="presentation" data-test="CellProgress" />}
      {/*
        While it runs the head is what CellStates.dc.html draws: the name, what
        it is running on and for how long, and Stop. Run, the source and the
        menu come back when it finishes; none of them can act on a cell that
        is running.
      */}
      <div className={cx("nb-cell-head", { "is-running": isRunning })} data-test="CellHead">
        {!isRunning && canEdit && (
          <Tooltip title={blocked ? cell.cannot_run : null}>
            <button
              type="button"
              className="nb-btn nb-btn-quiet nb-icon-btn nb-run"
              onClick={run}
              disabled={!!blocked || !!running}
              aria-label={`Run ${cell.name}`}
              data-test="RunCell"
            >
              <PlayIcon />
            </button>
          </Tooltip>
        )}
        <CellHandle cell={cell} canEdit={canEdit} onRename={(name) => save({ name })} />
        <span className="nb-kind" data-test="CellKind">
          {kindLabel(cell, compute)}
        </span>
        {cell.kind === "sql" && !isRunning && (
          <CellSource cell={cell} dataSources={dataSources} canEdit={canEdit} onChange={save} />
        )}
        {hideCode && (
          <span className="nb-pill" data-test="CellPill">
            code hidden
          </span>
        )}
        {hideOutput && (
          <span className="nb-pill" data-test="CellPill">
            output hidden
          </span>
        )}
        {left && (
          <span className="nb-pill" data-test="CellPill">
            not in the report
          </span>
        )}
        <CellMeta cell={cell} state={shownState} startedAt={startedAt} dataSources={dataSources} compute={compute} />
        {isRunning && (
          <button type="button" className="nb-btn nb-btn-small nb-stop" onClick={stop} data-test="StopCell">
            Stop
          </button>
        )}
        {canEdit && !isRunning && (
          <Dropdown overlay={menu} trigger={["click"]} placement="bottomRight" getPopupContainer={popupInPage}>
            <button
              type="button"
              className="nb-btn nb-btn-quiet nb-icon-btn nb-cell-menu"
              aria-label={`Cell menu for ${cell.name}`}
              data-test="CellMenu"
            >
              <DotsIcon />
            </button>
          </Dropdown>
        )}
      </div>

      {!hideCode && isRunning && (
        <pre className="nb-code-line" data-test="CellCode">
          {codeLine(source)}
        </pre>
      )}
      {!hideCode && !isRunning && (
        <div className="nb-code" data-test="CellCode">
          {/*
            Completing against the cells above rather than a schema: type in
            cell four and `orders` comes up, with its columns under it.
          */}
          <QueryEditor
            ref={editor}
            className="nb-editor"
            syntax={cell.kind === "python" || cell.kind === "scala" ? cell.kind : "sql"}
            value={source}
            onChange={setSource}
            onBlur={() => source !== cell.source && save({ source })}
            autocompleteEnabled
            schema={available}
            aceOptions={ACE_OPTIONS}
            autoFocus={focusOnMount}
            editorHeight="auto"
            onEditorLoad={prepareEditor}
          />
        </div>
      )}

      {blocked && <Notice text={cell.cannot_run} test="CannotRun" />}
      {missing.length > 0 && (
        <Notice
          kind="missing"
          text={`${missing.join(", ")} ${
            missing.length === 1 ? "no longer exists" : "no longer exist"
          }, so this cell cannot be reproduced.`}
          test="MissingInputs"
        />
      )}

      {shownState === FAILED && failure && <FailedBlock error={failure} source={source} available={available} />}
      {shownState === FAILED && stoppedRunAll !== null && (
        <div className="nb-foot nb-notice nb-stopped-here" data-test="RunAllStopped">
          <span className="nb-notice-text" data-test="RunAllStoppedText">
            {stoppedRunAll === 0
              ? "Run all stopped here."
              : `Run all stopped here. The ${stoppedRunAll === 1 ? "cell" : `${stoppedRunAll} cells`} below did not run.`}
          </span>
        </div>
      )}

      {shownState === STALE && notice && (
        <Notice
          kind="stale"
          text={notice}
          action={canEdit ? "Run this" : null}
          onAction={run}
          disabled={!!running || !!blocked}
        />
      )}
      {shownState === NOT_RUN && notice && !blocked && (
        <Notice
          text={notice}
          action={canEdit ? "Run up to here" : null}
          onAction={() => onRunUpTo(cell)}
          disabled={!!running}
        />
      )}

      {!hideOutput && cell.last_run_at && shownState !== FAILED && (
        <CellOutput
          cell={cell}
          notebookId={notebookId}
          produced={produced}
          result={result}
          stale={shownState === STALE}
          canEdit={canEdit}
          onView={(view) => canEdit && view !== options.view && setOption({ view })}
          onVisualize={canEdit ? visualize : null}
          onResizeChart={canEdit ? (chartHeight) => setOption({ chartHeight }) : null}
          onResizeFigure={canEdit ? (figureHeight) => setOption({ figureHeight }) : null}
        />
      )}
    </section>
  );
}

NotebookCell.propTypes = {
  cell: PropTypes.object.isRequired,
  cells: PropTypes.arrayOf(PropTypes.object),
  notebookId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  dataSources: PropTypes.arrayOf(PropTypes.object),
  canEdit: PropTypes.bool,
  compute: PropTypes.object,
  // What the cells above this one handed over, as the editor's schema.
  available: PropTypes.arrayOf(PropTypes.object),
  running: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onRunningChanged: PropTypes.func,
  onChanged: PropTypes.func,
  onRemoved: PropTypes.func,
  onMove: PropTypes.func,
  onRunUpTo: PropTypes.func,
  isFirst: PropTypes.bool,
  isLast: PropTypes.bool,
  current: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onSelect: PropTypes.func,
  registerEditor: PropTypes.func,
  // How many cells below did not run because Run all stopped at this one.
  stoppedRunAll: PropTypes.number,
  focusOnMount: PropTypes.bool,
};

NotebookCell.defaultProps = {
  cells: [],
  dataSources: [],
  canEdit: false,
  compute: null,
  available: [],
  running: null,
  onRunningChanged: () => {},
  onChanged: () => {},
  onRemoved: () => {},
  onMove: () => {},
  onRunUpTo: () => {},
  isFirst: false,
  isLast: false,
  current: null,
  onSelect: () => {},
  registerEditor: null,
  stoppedRunAll: null,
  focusOnMount: false,
};

function prepareEditor(editor) {
  // The padding is the box around the editor's, as in the mock.
  editor.renderer.setPadding(0);
  editor.renderer.setScrollMargin(0, 0, 0, 0);
}

/*
  A running cell's code, on one line: enough to say which query this is
  while it runs, as CellStates.dc.html draws it. Whole lines, as many as fit
  in about a line's width, then "..." if any were left out.
*/
export function codeLine(source) {
  const lines = String(source || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const shown = [];
  let length = 0;
  lines.some((line) => {
    if (shown.length && length + line.length + 1 > 90) {
      return true;
    }
    shown.push(line);
    length += line.length + 1;
    return false;
  });
  return shown.length < lines.length ? `${shown.join(" ")} ...` : shown.join(" ");
}

export function kindLabel(cell, compute) {
  const label = KIND_LABEL[cell.kind] || cell.kind;
  if ((cell.kind === "python" || cell.kind === "scala") && compute && compute.kind === "spark") {
    return `${label} · Spark`;
  }
  return label;
}

/*
  The name later cells read this one by. Editing it is a click on it; a
  reader, who cannot rename, copies it instead -- somebody reading a shared
  notebook is often about to write a cell of their own.
*/
export function CellHandle({ cell, canEdit, onRename }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(cell.name);
  // Escape has to win against blur, and blur fires first.
  const abandoned = useRef(false);

  useEffect(() => setDraft(cell.name), [cell.name]);

  const copy = useCallback(() => {
    const said = `Cells below this one read it as ${cell.name}.`;
    // eslint-disable-next-line compat/compat
    if (!navigator.clipboard) {
      notification.warning(said);
      return;
    }
    // eslint-disable-next-line compat/compat
    navigator.clipboard
      .writeText(cell.name)
      .then(() => notification.success(`Copied. ${said}`))
      .catch(() => notification.warning(said));
  }, [cell.name]);

  if (editing && canEdit) {
    return (
      <input
        className="nb-handle-input"
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          setEditing(false);
          const wanted = draft.trim();
          if (!abandoned.current && wanted && wanted !== cell.name) {
            // The server owns the rules and answers with the one broken.
            onRename(wanted).catch((reason) =>
              notification.error((reason && reason.message) || "That name will not do.")
            );
          }
          abandoned.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.target.blur();
          }
          if (e.key === "Escape") {
            abandoned.current = true;
            setDraft(cell.name);
            e.target.blur();
          }
        }}
        data-test="CellHandleInput"
        aria-label="What cells below call this one"
      />
    );
  }

  return (
    <Tooltip title={canEdit ? `Later cells read this as ${cell.name}. Click to rename.` : "Click to copy"}>
      <button
        type="button"
        className="nb-handle"
        onClick={canEdit ? () => setEditing(true) : copy}
        aria-label={canEdit ? `Rename ${cell.name}` : `Copy ${cell.name}`}
        data-test="CellHandle"
      >
        {cell.name}
      </button>
    </Tooltip>
  );
}

CellHandle.propTypes = {
  cell: PropTypes.object.isRequired,
  canEdit: PropTypes.bool,
  onRename: PropTypes.func,
};

CellHandle.defaultProps = { canEdit: false, onRename: () => Promise.resolve() };

/*
  What a SQL cell queries: a data source, or the cells above it. Spark
  Connect sources are compute, not something to query, so they are not
  offered.
*/
export function queryableSources(dataSources) {
  return (dataSources || []).filter((one) => one.type !== "spark_connect");
}

export function CellSource({ cell, dataSources, canEdit, onChange }) {
  const sources = queryableSources(dataSources);
  const chosen = cell.data_source_id ? sources.find((one) => one.id === cell.data_source_id) : null;
  const name = cell.data_source_id ? (chosen ? chosen.name : "A data source you cannot see") : "Earlier cells";

  const button = (
    <button
      type="button"
      className="nb-src"
      aria-haspopup="listbox"
      aria-label={`Source: ${name}`}
      disabled={!canEdit}
      data-test="CellSource"
    >
      {cell.data_source_id ? <DatabaseIcon /> : <CellsIcon />}
      <span className="nb-src-name" data-test="CellSourceName">
        {name}
      </span>
      {canEdit && <ChevronDownIcon size={10} />}
    </button>
  );
  if (!canEdit) {
    return button;
  }
  const menu = (
    <Menu
      className="nb-menu"
      selectedKeys={[String(cell.data_source_id || "cells")]}
      onClick={({ key }) => onChange({ data_source_id: key === "cells" ? null : Number(key) })}
    >
      <Menu.ItemGroup title="Query a data source">
        {map(sources, (one) => (
          <Menu.Item key={String(one.id)}>
            <span className="nb-check">{one.id === cell.data_source_id ? "✓" : ""}</span>
            {one.name}
          </Menu.Item>
        ))}
      </Menu.ItemGroup>
      <Menu.ItemGroup title="In this notebook">
        <Menu.Item key="cells">
          <span className="nb-check">{cell.data_source_id ? "" : "✓"}</span>
          Earlier cells
        </Menu.Item>
      </Menu.ItemGroup>
    </Menu>
  );
  return (
    <Dropdown overlay={menu} trigger={["click"]} placement="bottomLeft" getPopupContainer={popupInPage}>
      {button}
    </Dropdown>
  );
}

CellSource.propTypes = {
  cell: PropTypes.object.isRequired,
  dataSources: PropTypes.arrayOf(PropTypes.object),
  canEdit: PropTypes.bool,
  onChange: PropTypes.func.isRequired,
};

CellSource.defaultProps = { dataSources: [], canEdit: false };

function runsOn(cell, dataSources, compute) {
  if (cell.kind === "sql") {
    if (!cell.data_source_id) {
      return "earlier cells";
    }
    const found = (dataSources || []).find((one) => one.id === cell.data_source_id);
    return found ? found.name : "its data source";
  }
  return (compute && compute.name) || "Local Python";
}

/*
  The words at the right of the header. Running has a clock that moves,
  because a slow query and a finished one otherwise look the same.
*/
export function CellMeta({ cell, state, startedAt, dataSources, compute }) {
  const [now, setNow] = useState(() => Date.now());
  const last = cell.last_run || {};
  const since = startedAt || (state === RUNNING && last.started_at ? new Date(last.started_at).getTime() : null);

  useEffect(() => {
    if (state !== RUNNING) {
      return undefined;
    }
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(tick);
  }, [state]);

  if (state === RUNNING) {
    const where = `Running on ${runsOn(cell, dataSources, compute)}`;
    const text = since ? `${where} since ${clock(since)} · ${stopwatch(now - since)}` : where;
    return (
      <span className="nb-meta" data-test="CellMeta" role="status">
        {text}
      </span>
    );
  }
  const dot = { [RAN]: "", [STALE]: "nb-dot-stale", [FAILED]: "nb-dot-failed" }[state];
  return (
    <span className={cx("nb-meta", { "is-failed": state === FAILED })} data-test="CellMeta">
      {dot !== undefined && <span className={cx("nb-dot", dot)} aria-hidden="true" />}
      {cellMeta(cell, state)}
    </span>
  );
}

CellMeta.propTypes = {
  cell: PropTypes.object.isRequired,
  state: PropTypes.string.isRequired,
  startedAt: PropTypes.number,
  dataSources: PropTypes.arrayOf(PropTypes.object),
  compute: PropTypes.object,
};

CellMeta.defaultProps = { startedAt: null, dataSources: [], compute: null };

function Notice({ kind, text, action, onAction, disabled, test }) {
  return (
    <div className={cx("nb-foot nb-notice", kind && `is-${kind}`)} data-test={test || "CellNotice"}>
      <span className="nb-notice-text" data-test="CellNoticeText">
        {text}
      </span>
      {action && (
        <button
          type="button"
          className="nb-btn nb-btn-small"
          onClick={onAction}
          disabled={disabled}
          data-test="CellNoticeAction"
        >
          {action}
        </button>
      )}
    </div>
  );
}

Notice.propTypes = {
  kind: PropTypes.string,
  text: PropTypes.node.isRequired,
  action: PropTypes.string,
  onAction: PropTypes.func,
  disabled: PropTypes.bool,
  test: PropTypes.string,
};

Notice.defaultProps = { kind: null, action: null, onAction: () => {}, disabled: false, test: null };

/*
  What went wrong, headline first. A Python traceback ends in the line that
  matters, so that is the headline, with the line of this cell it points at;
  the rest is one click away.
*/
export function splitError(error) {
  const lines = String(error || "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));
  const filled = lines.filter((line) => line.trim());
  if (filled.length <= 1) {
    return { headline: (filled[0] || "This cell failed.").trim(), trace: null };
  }
  const traceback = /^Traceback \(most recent call last\)/.test(filled[0]);
  if (!traceback) {
    return { headline: filled[0].trim(), trace: filled.join("\n") };
  }
  // The exception is the first line after the frames that is not indented;
  // anything after it is what the cell printed before failing.
  let at = filled.findIndex((one, index) => index > 0 && !/^\s/.test(one));
  if (at < 0) {
    at = filled.length - 1;
  }
  let line = null;
  filled.slice(0, at).forEach((one) => {
    const found = one.match(/File "<[^>]+>", line (\d+)/);
    if (found) {
      line = Number(found[1]);
    }
  });
  const last = filled[at].trim();
  return { headline: line ? `${last}  · line ${line}` : last, trace: filled.join("\n") };
}

/*
  The sentence under the headline, when the page can say more than the
  interpreter did: a column that is not there, in the one cell above it
  reads that lacks it, and what that cell's columns are. Said only when it
  is certainly true -- one cell read, and that cell lacks the column.
*/
const MISSING_COLUMN = [/^KeyError: ['"]([^'"]+)['"]/, /column "([^"]+)" not found/i, /cannot resolve '`?([^`']+)`?'/i];

export function explainError(headline, source, available) {
  let column = null;
  MISSING_COLUMN.some((pattern) => {
    const found = String(headline || "").match(pattern);
    column = found ? found[1] : null;
    return !!column;
  });
  if (!column) {
    return null;
  }
  const words = new Set(String(source || "").match(/[A-Za-z_][A-Za-z0-9_]*/g) || []);
  const lacking = (available || []).filter(
    (one) => words.has(one.name) && !(one.columns || []).some((col) => col.name === column)
  );
  if (lacking.length !== 1) {
    return null;
  }
  const names = lacking[0].columns.map((col) => col.name);
  const listed =
    names.length > 12 ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} more` : names.join(", ");
  return `${lacking[0].name} has no column ${column}. Its columns: ${listed}.`;
}

export function FailedBlock({ error, source, available }) {
  const [open, setOpen] = useState(false);
  const { headline, trace } = splitError(error);
  const hint = explainError(headline, source, available);
  return (
    <div className="nb-failed" data-test="CellError">
      <span className="nb-failed-head" data-test="CellErrorHead">
        {headline}
      </span>
      {hint && (
        <span className="nb-failed-hint" data-test="CellErrorHint">
          {hint}
        </span>
      )}
      {trace && open && <pre className="nb-failed-trace">{trace}</pre>}
      {trace && (
        <div className="nb-failed-actions">
          <button
            type="button"
            className="nb-linkish"
            style={{ fontSize: 12.5 }}
            onClick={() => setOpen(!open)}
            data-test="ShowTraceback"
          >
            {open ? "Hide the full traceback" : "Show the full traceback"}
          </button>
        </div>
      )}
    </div>
  );
}

FailedBlock.propTypes = {
  error: PropTypes.string.isRequired,
  source: PropTypes.string,
  available: PropTypes.arrayOf(PropTypes.object),
};

FailedBlock.defaultProps = { source: "", available: [] };

/*
  Numbers in a cell's table, written the way a query's table writes them:
  the organization's integer and float formats, so 91965.68000000001 from a
  float sum reads 91,965.68 here as it does on the next page.
*/
export function numberFormatterFor(type) {
  if (type === "integer") {
    return createNumberFormatter(clientConfig.integerFormat || "0,0");
  }
  if (type === "float") {
    return createNumberFormatter(clientConfig.floatFormat || "0,0.00");
  }
  return null;
}

function formatterFor(type) {
  const number = numberFormatterFor(type);
  if (number) {
    return (value) => (typeof value === "number" ? number(value) : String(value));
  }
  if (type === "datetime") {
    return (value) => formatDateTime(value);
  }
  return (value) => (typeof value === "object" ? JSON.stringify(value) : String(value));
}

export function ResultTable({ columns, rows }) {
  const shaped = map(columns, (column) => ({
    ...column,
    numeric: column.type === "integer" || column.type === "float",
    format: formatterFor(column.type),
  }));
  return (
    <table className="nb-res">
      <thead>
        <tr>
          {shaped.map((column) => (
            <th key={column.name} className={column.numeric ? "num" : undefined}>
              {column.name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {map(rows, (row, index) => (
          <tr key={index}>
            {shaped.map((column) => {
              const value = row[column.name];
              return (
                <td key={column.name} className={column.numeric ? "num" : undefined}>
                  {value === null || value === undefined ? <span className="nb-null">null</span> : column.format(value)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

ResultTable.propTypes = {
  columns: PropTypes.arrayOf(PropTypes.object).isRequired,
  rows: PropTypes.arrayOf(PropTypes.object).isRequired,
};

const CHART_SHAPES = {
  column: "Bars",
  bar: "Bars",
  line: "Lines",
  area: "Areas",
  pie: "Pie",
  scatter: "Points",
  bubble: "Bubbles",
  heatmap: "Heatmap",
  box: "Box plot",
};

/* "Bars · amount by week, split by region": what a chart draws, in words. */
export function describeChart(chart) {
  if (!chart) {
    return "";
  }
  const options = chart.options || {};
  if (chart.type !== "CHART") {
    return chart.name || "Chart";
  }
  const shape = CHART_SHAPES[options.globalSeriesType] || "Chart";
  const mapping = options.columnMapping || {};
  const x = Object.keys(mapping).find((name) => mapping[name] === "x");
  const ys = Object.keys(mapping).filter((name) => mapping[name] === "y");
  const series = Object.keys(mapping).find((name) => mapping[name] === "series");
  if (!x || !ys.length) {
    return shape;
  }
  return `${shape} · ${ys.join(", ")} by ${x}${series ? `, split by ${series}` : ""}`;
}

/*
  What the footer says about the rows. A Spark DataFrame says where it came
  from, as Compute.dc.html has it: "A Spark DataFrame, brought back from the
  cluster: 30 rows. Later cells read it as daily."
*/
export function rowsSentence(shown, total, name, expanded, fromSpark = false) {
  const count = (n) => Number(n).toLocaleString("en-US");
  if (fromSpark) {
    const lead = "A Spark DataFrame, brought back from the cluster: ";
    if (total <= shown) {
      return `${lead}${rowsLabel(total)}. Later cells read it as `;
    }
    const part = expanded ? `showing the first ${count(shown)}` : `showing ${count(shown)}`;
    return `${lead}${part} of ${count(total)} rows. Later cells read all ${count(total)} as `;
  }
  if (total <= shown) {
    return `${rowsLabel(total)}. Later cells read ${total === 1 ? "it" : "them"} as `;
  }
  const lead = expanded ? `Showing the first ${count(shown)}` : `Showing ${count(shown)}`;
  return `${lead} of ${count(total)} rows. Later cells read all ${count(total)} as `;
}

export function CellOutput({
  cell,
  notebookId,
  produced,
  result,
  stale,
  canEdit,
  onView,
  onVisualize,
  onResizeChart,
  onResizeFigure,
}) {
  const options = cell.options || {};
  const chart = options.visualization || null;
  const [view, setView] = useState(options.view || (chart ? "chart" : "table"));
  const [expanded, setExpanded] = useState(false);
  const data = (result && result.data) || null;

  useEffect(() => setView(options.view || (chart ? "chart" : "table")), [options.view, chart]);

  // What the cell printed on the way to its result. For a cell that only
  // printed, the printing is the output.
  const printedText =
    produced === "text" && data ? map(data.rows, (row) => row.output).join("\n") : (result && result.printed) || null;
  const printed = printedText ? <Printed text={printedText} /> : null;

  if (!data) {
    return printed;
  }
  if (produced === "text") {
    return printed;
  }
  if (produced === "figure") {
    let picture = null;
    try {
      const held = data.rows && data.rows[0] && data.rows[0].figure;
      picture = typeof held === "string" ? JSON.parse(held) : held;
    } catch (e) {
      picture = null;
    }
    return (
      <>
        {printed}
        <Pane
          className="nb-chart"
          height={options.figureHeight || 420}
          onResize={onResizeFigure}
          label="Drag to resize this picture"
          test="CellFigure"
        >
          <CellFigure figure={picture} />
        </Pane>
      </>
    );
  }

  const rows = data.rows || [];
  const total =
    result.handed_on !== null && result.handed_on !== undefined ? result.handed_on : result.row_count || rows.length;
  const shownRows = expanded ? rows : rows.slice(0, PREVIEW_ROWS);
  const choose = (wanted) => {
    setView(wanted);
    onView(wanted);
  };
  const tableView = (
    <>
      <div
        className={cx("nb-table", { "is-stale": stale, "is-expanded": expanded })}
        style={expanded ? { maxHeight: options.tableHeight || 420 } : undefined}
        data-test="CellTable"
      >
        <ResultTable columns={data.columns || []} rows={stale ? rows.slice(0, STALE_ROWS) : shownRows} />
      </div>
      {!stale && (
        <div className="nb-foot" data-test="CellFoot">
          <span data-test="CellRows">
            {rowsSentence(shownRows.length, total, cell.name, expanded, !!options.fromSpark)}
            <code>{cell.name}</code>.
          </span>
          {rows.length > PREVIEW_ROWS && (
            <button
              type="button"
              className="nb-linkish nb-foot-push"
              onClick={() => setExpanded(!expanded)}
              data-test="ShowMoreRows"
            >
              {expanded ? "Show fewer" : "Show more"}
            </button>
          )}
          <a
            className={cx({ "nb-foot-push": rows.length <= PREVIEW_ROWS })}
            href={Notebook.downloadUrl(notebookId, cell.id)}
            download
            data-test="DownloadCell"
          >
            Download CSV
          </a>
        </div>
      )}
    </>
  );

  // Out of date: the first few rows stay, dimmed, under the sentence saying
  // why (Main.dc.html). No foot and no choosing between views: these are
  // numbers about to change, shown so the cell is recognisable, not to be
  // read at length or downloaded.
  if (stale) {
    return (
      <>
        {printed}
        {tableView}
      </>
    );
  }

  const columnsLine = map(data.columns, (column) => column.name).join(" · ");
  return (
    <>
      {printed}
      <div className="nb-out-bar" data-test="CellOutputBar">
        <div className="nb-out-tabs" role="tablist" aria-label={`Output of ${cell.name}`}>
          <button
            type="button"
            role="tab"
            className="nb-otab"
            aria-selected={view === "table"}
            onClick={() => choose("table")}
            data-test="OutputTab"
          >
            Table
          </button>
          <button
            type="button"
            role="tab"
            className="nb-otab"
            aria-selected={view === "chart"}
            onClick={() => choose("chart")}
            data-test="OutputTab"
          >
            Chart
          </button>
        </div>
        {view === "chart" && chart && onVisualize ? (
          <Tooltip title="Edit the chart">
            <button type="button" className="nb-columns" onClick={onVisualize} data-test="CellColumns">
              {describeChart(chart)}
            </button>
          </Tooltip>
        ) : (
          <span className="nb-columns" data-test="CellColumns">
            {view === "chart" && chart ? describeChart(chart) : columnsLine}
          </span>
        )}
      </div>
      {view === "table" && tableView}
      {view === "chart" &&
        (chart ? (
          <Pane
            className="nb-chart"
            height={options.chartHeight || CHART_HEIGHT}
            onResize={onResizeChart}
            label="Drag to resize this chart"
            test="CellChart"
          >
            <Renderer type={chart.type} data={data} options={chart.options} visualizationName={chart.name} />
          </Pane>
        ) : (
          <div className="nb-chart-empty" data-test="CellChartEmpty">
            <span>No chart yet. A chart is drawn from the rows this cell returned.</span>
            {canEdit && onVisualize && (
              <button type="button" className="nb-btn nb-btn-small" onClick={onVisualize} data-test="AddVisualization">
                Set up a chart
              </button>
            )}
          </div>
        ))}
    </>
  );
}

CellOutput.propTypes = {
  cell: PropTypes.object.isRequired,
  notebookId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  produced: PropTypes.string,
  result: PropTypes.object,
  stale: PropTypes.bool,
  canEdit: PropTypes.bool,
  onView: PropTypes.func,
  onVisualize: PropTypes.func,
  onResizeChart: PropTypes.func,
  onResizeFigure: PropTypes.func,
};

CellOutput.defaultProps = {
  produced: null,
  result: null,
  stale: false,
  canEdit: false,
  onView: () => {},
  onVisualize: null,
  onResizeChart: null,
  onResizeFigure: null,
};

function Printed({ text }) {
  const long = text.includes("\n");
  return (
    <div className={cx("nb-printed", { "is-long": long })} data-test="CellPrinted">
      <ChevronRightIcon />
      <span className="nb-printed-text" data-test="CellPrintedText">
        {text}
      </span>
    </div>
  );
}

Printed.propTypes = { text: PropTypes.string.isRequired };

/*
  Dragging a height: a strip across the bottom, the way a dashboard widget
  is resized. Written to the cell once, on release -- a save per pixel would
  be a hundred requests for one drag. Listeners go on `window`, because a
  drag that outruns the pointer leaves the element behind.
*/
export function useDragHeight(height, onResize, min) {
  const [dragging, setDragging] = useState(null);

  const start = useCallback(
    (e) => {
      if (!onResize) {
        return;
      }
      e.preventDefault();
      const from = e.clientY;
      const was = height;
      let latest = was;

      const move = (moved) => {
        latest = Math.max(min, Math.round(was + (moved.clientY - from)));
        setDragging(latest);
      };
      const done = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", done);
        setDragging(null);
        if (latest !== was) {
          onResize(latest);
        }
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", done);
    },
    [height, onResize, min]
  );

  return { shown: dragging === null ? height : dragging, dragging, start };
}

/*
  A chart or a picture, drawn into the height it is given. The body is the
  box the renderer fills (`.visualization-fills-its-box`): viz-lib's charts
  are 400px wherever they are put otherwise, and dragging would only add
  blank space.
*/
export function Pane({ className, height, onResize, min, label, test, children }) {
  const { shown, dragging, start } = useDragHeight(height, onResize, min);
  return (
    <div className={className} style={{ height: shown }} data-test={test}>
      <div className="nb-chart-body">{children}</div>
      {onResize && (
        <div
          className={cx("notebook-cell-pane-handle", { "is-dragging": dragging !== null })}
          onMouseDown={start}
          role="separator"
          aria-label={label}
          aria-orientation="horizontal"
          data-test={`${test}Handle`}
        />
      )}
    </div>
  );
}

Pane.propTypes = {
  className: PropTypes.string,
  height: PropTypes.number,
  onResize: PropTypes.func,
  min: PropTypes.number,
  label: PropTypes.string,
  test: PropTypes.string,
  children: PropTypes.node,
};

Pane.defaultProps = {
  className: null,
  height: 300,
  onResize: null,
  min: 160,
  label: "Drag to resize",
  test: "CellPane",
  children: null,
};
