import { isFinite, map, sumBy, toPairs } from "lodash";
import moment from "moment";
import React, { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "antd/lib/button";
import CopyOutlinedIcon from "@ant-design/icons/CopyOutlined";

import Layout from "@/components/admin/Layout";
import StaleNotice from "@/components/admin/StaleNotice";
import Link from "@/components/Link";
import TimeAgo from "@/components/TimeAgo";
import LoadingState from "@/components/items-list/components/LoadingState";
import { AlignedRow, AlignedRows, Card, Chip, KeyValues, Meter, Primary, DATA_INK } from "@/components/kit";

import { axios } from "@/services/axios";
import recordEvent from "@/services/recordEvent";
import usePolledData from "@/lib/hooks/usePolledData";
import { prettySizeWithUnit } from "@/lib/utils";

import "./system-status.less";

/*
  The figures to quote when something has to be escalated.

  Every figure here is one `/status.json` already returns -- the page asks
  for nothing new. It refreshes on its own and keeps what it has when a
  refresh fails: it is read while something is wrong, which is when a request
  is most likely to be the thing that breaks.

  "Copy for a bug report" exists because the figures were being retyped, or
  screenshotted, into issues -- and a screenshot of "2 minutes ago" says
  nothing a day later. The copy carries clock times instead.
*/
const REFRESH_MS = 60 * 1000;
// The queues move by the second; their counts are Redis reads, so cheap to
// take every ten seconds (the same gauges Admin -> Overview reads).
const QUEUES_MS = 10 * 1000;
const COPIED_MS = 2000;

/* The database sizes the endpoint reports, in words a person would use. */
const STORAGE_NAMES = {
  "SQLDesk DB Size": "SQLDesk database",
  "Query Results Size": "Query results in it",
};

/** A count, grouped; a dash when the endpoint did not say. */
function number(value) {
  return value === undefined || value === null ? "—" : Number(value).toLocaleString();
}

/** A size to one decimal: "32.6 MB", where the shared helper's default says "32.600 MB". */
function size(bytes) {
  const { value, unit } = prettySizeWithUnit(bytes, 1);
  return value ? `${value} ${unit}` : "—";
}

/** The manager's times arrive as Unix seconds, often as strings out of a Redis hash. */
function millis(seconds) {
  const value = Number(seconds) * 1000;
  return isFinite(value) && value > 0 ? value : null;
}

function clock(ms) {
  return ms ? moment.utc(ms).format("YYYY-MM-DD HH:mm:ss [UTC]") : "not yet";
}

/**
 * What the page shows, as plain lists, so the screen and the copied text
 * cannot disagree about a figure.
 */
export function statusFigures(data) {
  const manager = data.manager || {};
  const startedAt = millis(manager.started_at);
  const lastPassAt = millis(manager.last_refresh_at);

  const content = [
    { k: "Dashboards", v: number(data.dashboards_count) },
    { k: "Widgets", v: number(data.widgets_count) },
    { k: "Queries", v: number(data.queries_count) },
  ];
  // Both only when the install counts them (FEATURE_SHOW_QUERY_RESULTS_COUNT):
  // a row reading "—" would look like a fault rather than a setting.
  if ("query_results_count" in data) {
    content.push({ k: "Query results", v: number(data.query_results_count) });
  }
  if ("unused_query_results_count" in data) {
    content.push({ k: "Results nothing points at", v: number(data.unused_query_results_count) });
  }

  const sizes = (data.database_metrics && data.database_metrics.metrics) || [];
  const storage = map(sizes, ([name, bytes]) => ({ k: STORAGE_NAMES[name] || name, v: size(bytes) }));
  // The database first, then the part of it that is query results.
  storage.sort((a, b) => (a.k === "SQLDesk database" ? -1 : b.k === "SQLDesk database" ? 1 : 0));
  // Once, and in the same units as the database sizes beside it. The endpoint
  // sends Redis's own "2.60M" as well; this is the same figure.
  const redis = isFinite(Number(data.redis_used_memory))
    ? size(Number(data.redis_used_memory))
    : data.redis_used_memory_human;
  if (redis) {
    storage.push({ k: "Redis memory", v: redis });
  }

  return {
    version: data.version,
    startedAt,
    lastPassAt,
    instance: [
      { k: "Version", v: data.version },
      { k: "Query manager’s last pass", v: lastPassAt },
      { k: "Last pass started", v: startedAt },
      { k: "Outdated queries", v: number(manager.outdated_queries_count) },
    ],
    content,
    storage,
    queues: map(toPairs(manager.queues || {}), ([name, queue]) => ({ name, size: Number(queue.size) || 0 })),
  };
}

/** Every figure on the page as plain text, with clock times rather than "2 minutes ago". */
export function bugReportText(data, readAt) {
  const figures = statusFigures(data);
  const lines = (rows) => map(rows, ({ k, v }) => `${k}: ${v}`);
  const instance = map(figures.instance, ({ k, v }) =>
    k === "Version" || k === "Outdated queries" ? `${k}: ${v}` : `${k}: ${clock(v)}`
  );
  return [
    `SQLDesk ${figures.version} — system status, read ${clock(readAt)}`,
    "",
    "Instance",
    ...instance,
    "",
    "Content",
    ...lines(figures.content),
    "",
    "Storage",
    ...lines(figures.storage),
    "",
    "Queues (jobs waiting for a worker)",
    ...map(figures.queues, ({ name, size }) => `${name}: ${size.toLocaleString()}`),
  ].join("\n");
}

/**
 * Put `text` on the clipboard. `navigator.clipboard` exists only on a secure
 * origin, and plenty of installs are plain http inside a company network, so
 * the old selection-and-execCommand route is the fallback rather than nothing.
 */
/**
 * Each queue as the page shows it: what waits, what runs, and how many
 * workers take it -- from the gauges when they have been read, otherwise the
 * waiting counts `/status.json` carries.
 */
export function queueRows(gauges, fallback) {
  if (gauges && gauges.queues) {
    return map(toPairs(gauges.queues), ([name, q]) => ({
      name,
      waiting: Number(q.queued) || 0,
      running: Number(q.started) || 0,
      workers: isFinite(q.workers) ? q.workers : null,
    }));
  }
  return map(fallback, ({ name, size: waiting }) => ({ name, waiting, running: null, workers: null }));
}

/** A queue's state in a word, from what is counted. */
export function queueState({ waiting, running, workers }) {
  if (workers === 0) {
    return waiting ? { label: "No worker", tone: "critical" } : { label: "No worker", tone: "warning" };
  }
  if (waiting && workers !== null && waiting > workers) {
    return { label: "Backing up", tone: "critical" };
  }
  if (waiting) {
    return { label: "Waiting", tone: "warning" };
  }
  if (running) {
    return { label: "Working", tone: "good" };
  }
  return { label: "Idle", tone: "neutral" };
}

/** The gauges' worker totals, or nothing when they have not been read (or are not what they should be). */
export function workerTotals(gauges) {
  const workers = gauges && gauges.workers;
  return workers && isFinite(workers.total) ? workers : null;
}

function plural(n, one, many) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function QueueRow({ queue }) {
  const state = queueState(queue);
  const known = queue.workers !== null;
  return (
    <AlignedRow data-test={`Queue-${queue.name}`}>
      <Primary
        title={<code className="system-status__queue-name">{queue.name}</code>}
        sub={
          known
            ? queue.workers
              ? `${plural(queue.workers, "worker takes", "workers take")} it`
              : "no worker takes it"
            : null
        }
      />
      <span className="system-status__cell">
        <span>
          {queue.running === null ? (
            <span className="kit-hint">running: not read yet</span>
          ) : (
            <>
              <strong>{queue.running.toLocaleString()}</strong>
              <span className="kit-hint">
                {known ? ` of ${plural(queue.workers, "worker", "workers")} busy` : " running"}
              </span>
            </>
          )}
        </span>
        <Meter
          thin
          segments={[{ value: queue.running || 0, color: DATA_INK }]}
          total={Math.max(queue.workers || 0, queue.running || 0, 1)}
          label={`${queue.running || 0} running`}
        />
      </span>
      <span
        className={
          queue.waiting ? `system-status__waiting system-status__waiting--${state.tone}` : "system-status__waiting"
        }
      >
        <strong>{queue.waiting.toLocaleString()}</strong> <span className="kit-hint">waiting</span>
      </span>
      <span>
        <Chip tone={state.tone}>{state.label}</Chip>
      </span>
    </AlignedRow>
  );
}

QueueRow.propTypes = { queue: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

function QueuesCard({ queues, workers }) {
  const running = sumBy(queues, (q) => q.running || 0);
  const waiting = sumBy(queues, "waiting");
  const aside = workers
    ? `${plural(workers.total, "worker", "workers")} · ${running.toLocaleString()} running · ${waiting.toLocaleString()} waiting`
    : `${waiting.toLocaleString()} waiting`;
  return (
    <Card title="Queues" aside={aside} className="system-status__queues" data-test="SystemStatusQueues">
      {queues.length === 0 ? (
        <span className="kit-hint">No queues reported.</span>
      ) : (
        <AlignedRows
          columns="minmax(0, 1.2fr) minmax(0, 1.6fr) 130px 130px"
          header={["Queue", "Running", "Waiting", "State"]}
        >
          {map(queues, (queue) => (
            <QueueRow key={queue.name} queue={queue} />
          ))}
        </AlignedRows>
      )}
    </Card>
  );
}

QueuesCard.propTypes = {
  queues: PropTypes.arrayOf(PropTypes.object).isRequired, // eslint-disable-line react/forbid-prop-types
  workers: PropTypes.shape({ total: PropTypes.number, busy: PropTypes.number }),
};
QueuesCard.defaultProps = { workers: null };

export function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (error) {
      copied = false;
    }
    document.body.removeChild(area);
    if (copied) {
      resolve();
    } else {
      reject(new Error("Could not copy"));
    }
  });
}

function CopyForBugReport({ data, readAt }) {
  const [state, setState] = useState(null);
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = useCallback(() => {
    copyText(bugReportText(data, readAt))
      .then(() => setState("copied"))
      .catch(() => setState("failed"))
      .then(() => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState(null), COPIED_MS);
      });
  }, [data, readAt]);

  return (
    <React.Fragment>
      <Button onClick={copy} icon={<CopyOutlinedIcon />} data-test="CopyForBugReport">
        {state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : "Copy for a bug report"}
      </Button>
      {/* Said aloud as well: the button's own label changing is easy to miss. */}
      <span className="sr-only" role="status" aria-live="polite">
        {state === "copied" ? "Copied the figures to the clipboard." : state === "failed" ? "Could not copy." : ""}
      </span>
    </React.Fragment>
  );
}

CopyForBugReport.propTypes = {
  data: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  readAt: PropTypes.number,
};

CopyForBugReport.defaultProps = { readAt: null };

function timeRow({ k, v }) {
  return { k, v: k === "Version" || k === "Outdated queries" ? v : <TimeAgo date={v} placeholder="not yet" /> };
}

export default function SystemStatus({ onError }) {
  const load = useCallback(() => axios.get("/status.json"), []);
  const { data, loadedAt, failedAt, refresh } = usePolledData(load, { intervalMs: REFRESH_MS, onError });
  const loadGauges = useCallback(() => axios.get("/api/admin/overview/gauges"), []);
  const { data: gauges } = usePolledData(loadGauges, { intervalMs: QUEUES_MS, enabled: !!data });

  useEffect(() => {
    recordEvent("view", "page", "admin/status");
  }, []);

  const figures = data ? statusFigures(data) : null;

  return (
    <Layout activeTab="system_status" cards>
      <div className="kit-page system-status" data-test="SystemStatus">
        {failedAt && <StaleNotice loadedAt={loadedAt} onRetry={refresh} />}
        {!figures && <LoadingState />}
        {figures && (
          <React.Fragment>
            <Card className="system-status__head">
              <div className="system-status__title">
                <h2 className="kit-card__title">
                  SQLDesk {figures.version}
                  {" · "}
                  <span className="system-status__ran">
                    query manager ran <TimeAgo date={figures.lastPassAt} placeholder="not yet" />
                  </span>
                </h2>
                <span className="kit-hint">The figures to quote when something has to be escalated.</span>
              </div>
              <CopyForBugReport data={data} readAt={loadedAt} />
            </Card>

            <div className="system-status__grid">
              <Card title="Instance">
                <KeyValues items={map(figures.instance, timeRow)} />
              </Card>
              <Card title="Content">
                <KeyValues items={figures.content} />
              </Card>
              <Card title="Storage">
                <KeyValues items={figures.storage} />
                <Link href="admin/storage" className="system-status__link">
                  Storage status
                </Link>
              </Card>
              <QueuesCard queues={queueRows(gauges, figures.queues)} workers={workerTotals(gauges)} />
            </div>
          </React.Fragment>
        )}
      </div>
    </Layout>
  );
}

SystemStatus.propTypes = { onError: PropTypes.func };
SystemStatus.defaultProps = { onError: () => {} };
