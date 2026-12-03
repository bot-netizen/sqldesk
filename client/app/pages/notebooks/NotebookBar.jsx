import React, { useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Dropdown from "antd/lib/dropdown";
import Menu from "antd/lib/menu";
import Popover from "antd/lib/popover";
import Tooltip from "antd/lib/tooltip";

import Link from "@/components/Link";
import { currentUser } from "@/services/auth";

import EditableTitle from "./EditableTitle";
import ShareNotebookButton from "./ShareNotebookButton";
import { ChevronDownIcon, ClockIcon, DotsIcon, PlayIcon, SpinnerIcon, StopIcon } from "./icons";
import { isText, since, sinceShort, seconds, stopwatch } from "./cellStatus";
import popupInPage from "./popup";

/*
  The bar across the top of a notebook (plan/mocks/notebooks/Main.dc.html).

  Left, what this is: its name, whether it is a draft, and one line on its
  state. Right, what you do to the whole of it -- where it runs, whether you
  are editing or reading, and the four actions, Run all last and the only
  filled button, because it is the one people look for.
*/
export default function NotebookBar({
  notebook,
  cells,
  session,
  view,
  onView,
  running,
  onRename,
  onRunAll,
  onStop,
  onSchedule,
  onPublish,
  onCompute,
  onStopSession,
  computeOpen,
  onComputeOpen,
  onHelp,
  onDelete,
  getExportTarget,
  onShared,
}) {
  const canEdit = !!notebook.can_edit;

  const more = (
    <Menu className="nb-menu">
      <Menu.Item key="help" onClick={onHelp} data-test="NotebookHelp">
        How notebooks work
      </Menu.Item>
      {canEdit && <Menu.Divider />}
      {canEdit && (
        <Menu.Item key="delete" danger onClick={onDelete} data-test="DeleteNotebook">
          Delete notebook
        </Menu.Item>
      )}
    </Menu>
  );

  return (
    <div className="nb-bar" data-test="NotebookBar">
      <div className="nb-bar-inner">
        <div className="nb-bar-title">
          <div className="nb-crumb">
            <Link href="notebooks" data-test="AllNotebooks">
              Notebooks
            </Link>
          </div>
          <div className="nb-name-row">
            <h1 className="nb-name" data-test="NotebookName">
              <EditableTitle
                value={notebook.name}
                placeholder="Name this notebook"
                canEdit={canEdit}
                onChange={onRename}
                className="nb-name-edit"
                inputClassName="nb-name-input"
                dataTest={null}
                inputDataTest="NotebookNameInput"
              />
            </h1>
            {notebook.is_draft && (
              <span className="nb-draft" data-test="NotebookDraft">
                Draft
              </span>
            )}
          </div>
          <div className="nb-summary" data-test="NotebookSummary">
            {summarise(notebook, cells)}
          </div>
        </div>

        <div className="nb-actions">
          <ComputeChip
            notebook={notebook}
            session={session}
            canEdit={canEdit}
            onCompute={onCompute}
            onStopSession={onStopSession}
            open={computeOpen}
            onOpen={onComputeOpen}
          />
          <ViewToggle view={view} onView={onView} />
          {canEdit && (
            <Tooltip title={describeSchedule(notebook)}>
              <button type="button" className="nb-btn" onClick={onSchedule} data-test="ScheduleNotebook">
                <ClockIcon />
                {notebook.schedule ? "Scheduled" : "Schedule"}
              </button>
            </Tooltip>
          )}
          <ShareNotebookButton notebook={notebook} getExportTarget={getExportTarget} onChanged={onShared} />
          {canEdit && notebook.is_draft && (
            <button type="button" className="nb-btn" onClick={onPublish} data-test="PublishNotebook">
              Publish
            </button>
          )}
          {canEdit &&
            (running === "all" ? (
              <button type="button" className="nb-btn nb-btn-primary" onClick={onStop} data-test="StopAll">
                <StopIcon />
                Stop
              </button>
            ) : (
              <Tooltip title="Run every cell, in order. Stops at the first one that fails.">
                <button
                  type="button"
                  className="nb-btn nb-btn-primary"
                  onClick={onRunAll}
                  disabled={!!running || !cells.some((cell) => !isText(cell))}
                  data-test="RunAll"
                >
                  <PlayIcon />
                  Run all
                </button>
              </Tooltip>
            ))}
          <Dropdown overlay={more} trigger={["click"]} placement="bottomRight" getPopupContainer={popupInPage}>
            <button
              type="button"
              className="nb-btn nb-btn-quiet nb-icon-btn"
              aria-label="More: help, delete"
              data-test="NotebookMore"
            >
              <DotsIcon />
            </button>
          </Dropdown>
        </div>
      </div>
    </div>
  );
}

NotebookBar.propTypes = {
  notebook: PropTypes.object.isRequired,
  cells: PropTypes.arrayOf(PropTypes.object).isRequired,
  session: PropTypes.object,
  view: PropTypes.oneOf(["edit", "report"]).isRequired,
  onView: PropTypes.func.isRequired,
  running: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
  onRename: PropTypes.func.isRequired,
  onRunAll: PropTypes.func.isRequired,
  onStop: PropTypes.func.isRequired,
  onSchedule: PropTypes.func.isRequired,
  onPublish: PropTypes.func.isRequired,
  onCompute: PropTypes.func.isRequired,
  onStopSession: PropTypes.func.isRequired,
  computeOpen: PropTypes.bool,
  onComputeOpen: PropTypes.func,
  onHelp: PropTypes.func.isRequired,
  onDelete: PropTypes.func.isRequired,
  getExportTarget: PropTypes.func.isRequired,
  onShared: PropTypes.func.isRequired,
};

NotebookBar.defaultProps = { session: null, running: null, computeOpen: false, onComputeOpen: null };

/* Edit and Report: the same notebook, written or read. */
export function ViewToggle({ view, onView }) {
  return (
    <div className="nb-view" role="tablist" aria-label="View" data-test="ViewToggle">
      <button
        type="button"
        role="tab"
        aria-selected={view === "edit"}
        onClick={() => onView("edit")}
        data-test="ViewEdit"
      >
        Edit
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === "report"}
        onClick={() => onView("report")}
        data-test="ViewReport"
      >
        Report
      </button>
    </div>
  );
}

ViewToggle.propTypes = {
  view: PropTypes.oneOf(["edit", "report"]).isRequired,
  onView: PropTypes.func.isRequired,
};

/*
  "5 cells · last run 3 min ago by you · nobody else can see a draft".

  Who ran it last is there because a notebook is shared work: "3 min ago"
  means something different when it was somebody else.
*/
export function summarise(notebook, cells, now = Date.now(), me = currentUser) {
  const parts = [`${cells.length} ${cells.length === 1 ? "cell" : "cells"}`];
  let latest = null;
  cells.forEach((cell) => {
    if (cell.last_run_at && (!latest || new Date(cell.last_run_at) > new Date(latest.last_run_at))) {
      latest = cell;
    }
  });
  if (latest) {
    const user = latest.last_run && latest.last_run.user;
    const who = user ? (me && user.id === me.id ? " by you" : ` by ${user.name}`) : "";
    parts.push(`last run ${since(latest.last_run_at, now)}${who}`);
  } else if (cells.some((cell) => !isText(cell))) {
    parts.push("not run yet");
  }
  parts.push(notebook.is_draft ? "nobody else can see a draft" : "published");
  return parts.join(" · ");
}

/*
  The schedule in a sentence, for the tooltip.

  Says when it last ran as well as when it next will: a schedule that has
  never fired looks identical to one that is working until you can see that
  nothing has happened.
*/
export function describeSchedule(notebook) {
  if (!notebook.schedule) {
    return "This notebook runs only when somebody asks.";
  }
  const when = `Runs on \`${notebook.schedule}\`.`;
  if (notebook.schedule_failures > 0) {
    return `${when} The last run failed — it is being retried further apart until one works.`;
  }
  if (!notebook.last_scheduled_at) {
    return `${when} It has not run on its own yet.`;
  }
  return `${when} It last started on its own at ${new Date(notebook.last_scheduled_at).toLocaleString()}.`;
}

/*
  Where Python and Scala run, before the API said so per notebook: the
  install's one interpreter, attached or not.
*/
export function computeOf(notebook) {
  return notebook.compute || { data_source_id: null, kind: "local", name: "Local Python", spark_version: null };
}

export function sessionOf(notebook, session) {
  if (session) {
    return session;
  }
  if (notebook.session) {
    return notebook.session;
  }
  const attached = !!(notebook.interpreter && notebook.interpreter.attached);
  return { state: attached ? "ready" : "none" };
}

/*
  The chip's dot and the few words beside the name, one per state
  (plan/mocks/notebooks/Compute.dc.html, "What the chip says").
*/
export function describeSession(compute, session, now = Date.now()) {
  const state = session.state || "none";
  if (state === "starting") {
    const soFar = session.starting_seconds !== null && session.starting_seconds !== undefined;
    const usual = session.usual_start_seconds ? `, usually about ${Math.round(session.usual_start_seconds)} s` : "";
    return { dot: "starting", text: `Starting${soFar ? ` · ${Math.round(session.starting_seconds)} s` : ""}${usual}` };
  }
  if (state === "ready") {
    if (compute.kind === "spark") {
      return { dot: "ready", text: session.spark_version ? `Ready · Spark ${session.spark_version}` : "Ready" };
    }
    return { dot: "ready", text: session.memory_mb ? `Ready · ${Math.round(session.memory_mb)} MB` : "Ready" };
  }
  if (state === "running") {
    const clock =
      session.running_seconds !== null && session.running_seconds !== undefined
        ? ` · ${stopwatch(session.running_seconds * 1000)}`
        : "";
    return { dot: "running", text: session.running_cell ? `Running ${session.running_cell}${clock}` : "Running" };
  }
  if (state === "stopped") {
    const why = {
      idle: session.idle_stop_minutes ? `after ${session.idle_stop_minutes} min idle` : "after a while idle",
      stopped: "by request",
      switched: "on switching compute",
    }[session.stopped_reason];
    return { dot: "stopped", text: why ? `Stopped ${why}` : "Stopped" };
  }
  if (state === "failed") {
    // A session that died after it was up (out of memory, say) did start;
    // saying it could not would send somebody to check the wrong thing.
    return { dot: "failed", text: session.failed_at === "run" ? "Stopped unexpectedly" : "Couldn't start" };
  }
  return { dot: "none", text: "Starts when a Python cell runs" };
}

function SessionDot({ dot }) {
  if (dot === "starting") {
    return <SpinnerIcon />;
  }
  const kind = { ready: "", running: "running", stopped: "stopped", failed: "failed", none: "none" }[dot];
  return <span className={cx("nb-dot", kind && `nb-dot-${kind}`)} aria-hidden="true" />;
}

SessionDot.propTypes = { dot: PropTypes.string.isRequired };

export function ComputeChip({ notebook, session, canEdit, onCompute, onStopSession, open: shown, onOpen }) {
  // Held by the page when it is given (the add menu's "Change compute"
  // opens it from elsewhere), by the chip when not.
  const [own, setOwn] = useState(false);
  const open = onOpen ? !!shown : own;
  const setOpen = onOpen || setOwn;
  const compute = computeOf(notebook);
  const current = sessionOf(notebook, session);
  const said = describeSession(compute, current);

  const chip = (
    <button
      type="button"
      className={cx("nb-btn nb-compute-chip", { "nb-compute-failed": said.dot === "failed" })}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Compute: ${compute.name}, ${said.text}. Change or stop`}
      data-test="ComputeChip"
    >
      <SessionDot dot={said.dot} />
      <span className="nb-compute-name" data-test="ComputeName">
        {compute.name}
      </span>
      <span className="nb-compute-state" data-test="ComputeState">
        {said.text}
      </span>
      <ChevronDownIcon />
    </button>
  );

  return (
    <Popover
      overlayClassName="nb-popover"
      trigger="click"
      placement="bottomLeft"
      visible={open}
      onVisibleChange={setOpen}
      getPopupContainer={popupInPage}
      content={
        <ComputePopover
          notebook={notebook}
          compute={compute}
          session={current}
          canEdit={canEdit}
          onChoose={(id) => {
            setOpen(false);
            onCompute(id);
          }}
          onStopSession={() => {
            setOpen(false);
            onStopSession();
          }}
        />
      }
    >
      {chip}
    </Popover>
  );
}

ComputeChip.propTypes = {
  notebook: PropTypes.object.isRequired,
  session: PropTypes.object,
  canEdit: PropTypes.bool,
  onCompute: PropTypes.func.isRequired,
  onStopSession: PropTypes.func.isRequired,
  open: PropTypes.bool,
  onOpen: PropTypes.func,
};

ComputeChip.defaultProps = { session: null, canEdit: false, open: false, onOpen: null };

function choiceNote(choice) {
  if (!choice.usable) {
    return "Your groups can't use this one. An admin can add you on its data source page.";
  }
  if (choice.kind === "local") {
    return "On SQLDesk, with pandas and DuckDB. Starts in a few seconds.";
  }
  const usual = choice.usual_start_seconds ? ` Starting takes about ${Math.round(choice.usual_start_seconds)} s.` : "";
  return (
    <>
      A Spark Connect data source. Python gets <code>spark</code>; Scala cells work.{usual}
    </>
  );
}

/* "Running for 12 min.": how long the session has been up. */
export function runningFor(startedAt, now = Date.now()) {
  const short = sinceShort(startedAt, now);
  if (short === null) {
    return null;
  }
  return short === "now" ? "Running for under a minute." : `Running for ${short}.`;
}

export function ComputePopover({ notebook, compute, session, canEdit, onChoose, onStopSession }) {
  const choices = notebook.compute_choices || [{ ...compute, usable: true }];
  const alive = ["starting", "ready", "running"].includes(session.state);
  const upFor = session.started_at ? runningFor(session.started_at) : null;
  const idle = session.idle_stop_minutes;

  return (
    <div className="nb-compute" role="dialog" aria-label="Compute for this notebook" data-test="ComputePopover">
      <div className="nb-compute-head">
        <span className="nb-compute-title">Compute for this notebook</span>
        <span className="nb-compute-note">
          Where Python and Scala cells run. SQL cells run on their data source either way.
        </span>
      </div>
      <fieldset className="nb-compute-choices" disabled={!canEdit}>
        <legend className="sr-only">Compute</legend>
        {choices.map((choice) => {
          const chosen = (choice.data_source_id || null) === (compute.data_source_id || null);
          return (
            <label
              key={choice.data_source_id || "local"}
              className={cx("nb-choice", { "is-chosen": chosen, "is-unusable": !choice.usable })}
              aria-label={choice.name}
              data-test="ComputeChoice"
            >
              <input
                type="radio"
                name="compute"
                checked={chosen}
                disabled={!choice.usable}
                onChange={() => !chosen && onChoose(choice.data_source_id || null)}
              />
              <span className="nb-choice-text">
                <span className="nb-choice-title">
                  {choice.name}
                  {/* The space is the name's, in its weight, as the mock sets it. */}
                  {choice.spark_version && (
                    <>
                      {" "}
                      <span className="nb-choice-version">{`· Spark ${choice.spark_version}`}</span>
                    </>
                  )}
                </span>
                <span className="nb-compute-note">{choiceNote(choice)}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {session.state === "failed" && session.error && (
        <div className="nb-compute-foot">
          <span className="nb-compute-error" data-test="ComputeError">
            {session.error}
          </span>
        </div>
      )}
      {alive && (
        <div className="nb-compute-foot">
          <span className="nb-compute-note" data-test="ComputeFootNote">
            {[
              upFor,
              idle ? `Stops after ${idle} min with nothing run, and its variables go with it.` : null,
              session.state === "running" && session.running_seconds
                ? `${session.running_cell || "A cell"} has been running ${seconds(session.running_seconds)}.`
                : null,
            ]
              .filter(Boolean)
              .join(" ") || "Its variables go when it stops. Results stay."}
          </span>
          {canEdit && (
            <button type="button" className="nb-btn" onClick={onStopSession} data-test="StopSession">
              Stop now
            </button>
          )}
        </div>
      )}
      {session.state === "stopped" && (
        <div className="nb-compute-foot">
          <span className="nb-compute-note">
            Variables are gone; results stay. The next Python cell starts it again.
          </span>
        </div>
      )}
    </div>
  );
}

ComputePopover.propTypes = {
  notebook: PropTypes.object.isRequired,
  compute: PropTypes.object.isRequired,
  session: PropTypes.object.isRequired,
  canEdit: PropTypes.bool,
  onChoose: PropTypes.func.isRequired,
  onStopSession: PropTypes.func.isRequired,
};

ComputePopover.defaultProps = { canEdit: false };
