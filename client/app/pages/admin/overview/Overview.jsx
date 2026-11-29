import React, { useCallback, useEffect } from "react";
import PropTypes from "prop-types";
import Button from "antd/lib/button";

import Layout from "@/components/admin/Layout";
import StaleNotice from "@/components/admin/StaleNotice";
import Link from "@/components/Link";
import {
  AlignedRow,
  AlignedRows,
  BarChart,
  Card,
  Chip,
  DATA_INK,
  DATA_INK_LIGHT,
  Legend,
  Meter,
  Primary,
  StatTile,
  useWidth,
} from "@/components/kit";
import { axios } from "@/services/axios";
import notification from "@/services/notification";
import recordEvent from "@/services/recordEvent";
import usePolledData from "@/lib/hooks/usePolledData";

import { pressure, formatBytes, formatRatio, CRITICAL, OK, UNKNOWN, WATCH } from "./pressure";

import "./overview.less";

const GAUGES_MS = 10 * 1000;
const HOUR_MS = 60 * 1000;

/*
  The admin overview: is anything about to run out, what needs doing, and
  the last hour.

  Two reads on two clocks. The gauges -- queues, workers, Redis memory --
  come from Redis every ten seconds. Everything else, Postgres connections,
  table sizes and the hour of executions from `events`, once a minute: that
  is the part that costs Postgres anything, and it does not change faster.

  Only what SQLDesk counts is shown. What is running now is its own tab.
  "Who is asking" counts what people ran, from the events table; the
  scheduler's refreshes never reach it, and the page does not pretend to add
  the two together.
*/

const STATE = {
  [OK]: { label: "Fine", tone: "good" },
  [WATCH]: { label: "Watch", tone: "warning" },
  [CRITICAL]: { label: "Near the limit", tone: "critical" },
  [UNKNOWN]: { label: "No limit set", tone: "neutral" },
};

const LEVEL_INK = { [OK]: DATA_INK, [WATCH]: "var(--color-warning)", [CRITICAL]: "var(--color-critical)" };

function memoryRow(name, what, side) {
  return {
    name,
    what,
    used: side.used_memory,
    limit: side.max_memory,
    now: formatBytes(side.used_memory),
    of: side.max_memory ? `of ${formatBytes(side.max_memory)}` : "",
  };
}

/** The rows of the headroom card, each a figure against what it runs out at. */
export function headroomRows({ limits, workers, queues }) {
  const queued = Object.values(queues).reduce((total, q) => total + q.queued, 0);
  return [
    {
      name: "Postgres connections",
      what: "SQLDesk’s own database",
      used: limits.postgres.used,
      limit: limits.postgres.max,
      now: String(limits.postgres.used),
      of: `of ${limits.postgres.max}`,
    },
    memoryRow("Redis, app", "Caches, locks, pool slots", limits.redis.app),
    memoryRow("Redis, jobs", "The queues", limits.redis.rq),
    {
      name: "Workers busy",
      what: "Running a query or a cell",
      used: workers.busy,
      limit: workers.total,
      now: String(workers.busy),
      of: `of ${workers.total}`,
    },
    {
      name: "Waiting in the queues",
      what: "Queued, no worker free yet",
      used: queued,
      // Measured against the workers: more waiting than there are workers to
      // take them is a queue backing up.
      limit: Math.max(workers.total, 1),
      now: String(queued),
      of: queued === 1 ? "job" : "jobs",
      waiting: true,
    },
  ];
}

function stateOf(row) {
  if (row.waiting) {
    if (!row.used) {
      return STATE[OK];
    }
    return row.used > row.limit ? { label: "Backing up", tone: "critical" } : { label: "Waiting", tone: "warning" };
  }
  return STATE[pressure(row.used, row.limit).level];
}

/** Healthy only when every gauge is fine, nothing waits, and nothing needs doing. */
export function summaryOf(rows, attention) {
  const fixes = attention.filter((item) => item.level === "fix");
  const busy = rows.filter((row) => stateOf(row).tone === "warning" || stateOf(row).tone === "critical");
  if (fixes.length) {
    return { tone: "critical", title: fixes.length === 1 ? "One thing to fix" : `${fixes.length} things to fix` };
  }
  if (busy.length) {
    return { tone: "warning", title: busy.map((row) => row.name).join(" · ") };
  }
  const waiting = rows.find((row) => row.waiting);
  return { tone: "good", title: waiting && waiting.used ? "Healthy" : "Healthy · nothing is waiting" };
}

const ATTENTION_LINKS = {
  workers: { href: "admin/status", text: "System status" },
  stopped: { href: "admin/query_pools", text: "Query pools" },
};

function AttentionLink({ item }) {
  if (item.kind === "paused" && item.data_source_id) {
    return <Link href={`data_sources/${item.data_source_id}`}>Data source</Link>;
  }
  const link = ATTENTION_LINKS[item.kind];
  return link ? <Link href={link.href}>{link.text}</Link> : null;
}

AttentionLink.propTypes = { item: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

function Summary({ rows, attention }) {
  const summary = summaryOf(rows, attention);
  return (
    <Card className={`admin-summary admin-summary--${summary.tone}`} data-test="OverviewSummary">
      <div className="admin-summary__head">
        {/* Each item below carries its own chip; one more here says it twice. */}
        {attention.length === 0 && <Chip tone={summary.tone}>{summary.tone === "good" ? "Healthy" : "Watch"}</Chip>}
        <strong>{summary.title}</strong>
      </div>
      {attention.length > 0 ? (
        <ul className="admin-attention">
          {attention.map((item) => (
            <li key={item.text}>
              <Chip tone={item.level === "fix" ? "critical" : "neutral"}>{item.level === "fix" ? "Fix" : "Note"}</Chip>
              <span>{item.text}</span>
              <AttentionLink item={item} />
            </li>
          ))}
        </ul>
      ) : (
        summary.tone === "good" && (
          <p className="kit-hint admin-summary__line">Every gauge is fine, and nothing needs doing.</p>
        )
      )}
    </Card>
  );
}

Summary.propTypes = {
  rows: PropTypes.arrayOf(PropTypes.object).isRequired, // eslint-disable-line react/forbid-prop-types
  attention: PropTypes.arrayOf(PropTypes.object).isRequired, // eslint-disable-line react/forbid-prop-types
};

function Headroom({ rows }) {
  return (
    <Card title="Headroom" aside="What this install runs out of first" data-test="OverviewHeadroom">
      <AlignedRows
        columns="minmax(0, 1.5fr) minmax(0, 1.4fr) minmax(0, 0.9fr) 130px"
        header={["Resource", "Use", "Now", "State"]}
      >
        {rows.map((row) => {
          const state = stateOf(row);
          const { level, fraction } = pressure(row.used, row.limit);
          const ink = row.waiting
            ? `var(--color-${state.tone === "good" ? "text-muted" : state.tone})`
            : LEVEL_INK[level];
          return (
            <AlignedRow key={row.name}>
              <Primary title={row.name} sub={row.what} />
              <Meter
                segments={fraction === null ? [] : [{ value: row.used, color: ink }]}
                total={row.limit || 1}
                label={`${row.name}: ${row.now} ${row.of}`}
              />
              <span className="admin-now">
                <strong>{row.now}</strong> <span className="kit-hint">{row.of}</span>
              </span>
              <span>
                <Chip tone={state.tone}>{state.label}</Chip>
              </span>
            </AlignedRow>
          );
        })}
      </AlignedRows>
    </Card>
  );
}

Headroom.propTypes = { rows: PropTypes.arrayOf(PropTypes.object).isRequired }; // eslint-disable-line react/forbid-prop-types

function Storage({ storage }) {
  const cleanup = (what, label) =>
    axios
      .post(`/api/admin/cleanup/${what}`)
      .then(() => notification.success(`${label} cleanup started.`))
      .catch(() => notification.error(`Could not start the ${label.toLowerCase()} cleanup.`));
  const rows = [
    { name: "SQLDesk database", note: "Postgres, everything", size: storage.database },
    {
      name: "Query results",
      note: "Kept for queries and cells",
      size: storage.query_results,
      action: <Button onClick={() => cleanup("query_results", "Query result")}>Clean up now</Button>,
    },
    {
      name: "Events",
      note: "One row per execution",
      size: storage.events,
      action: <Button onClick={() => cleanup("events", "Events")}>Prune old</Button>,
    },
  ];
  return (
    <Card title="Storage" aside={<Link href="admin/storage">Storage status</Link>} data-test="OverviewStorage">
      {/* Fixed widths for the size and the action: each row is its own grid,
          so an `auto` column sized to that row's button and the sizes drifted. */}
      <AlignedRows columns="minmax(0, 1fr) 110px 140px">
        {rows.map((row) => (
          <AlignedRow key={row.name}>
            <Primary title={row.name} sub={row.note} />
            <strong className="admin-now admin-size">{formatBytes(row.size)}</strong>
            <span className="admin-action">{row.action || null}</span>
          </AlignedRow>
        ))}
      </AlignedRows>
    </Card>
  );
}

Storage.propTypes = { storage: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

function LastHour({ activity }) {
  const most = Math.max(1, ...activity.top_users.map((user) => user.executions));
  const hour = activity.hour || [];
  const [chartRef, chartWidth] = useWidth(320);
  return (
    <>
      <Card title="Last 60 minutes" aside={<Link href="admin/audit">Audit</Link>} data-test="OverviewHour">
        <div className="admin-hour-stats">
          <StatTile label="Executions" value={activity.executions} />
          <StatTile label="Served from cache" value={formatRatio(activity.cache_hit_ratio)} />
          <StatTile label="People" value={activity.people || 0} />
        </div>
        {hour.length > 0 && (
          <div className="admin-hour" ref={chartRef}>
            <BarChart
              bars={hour}
              colors={[DATA_INK, DATA_INK_LIGHT]}
              xLabels={[
                { at: 0, text: "60 min" },
                { at: hour.length - 1, text: "now" },
              ]}
              height={140}
              width={chartWidth}
              label={`Executions a minute over the last hour: ${activity.executions} in all, ${activity.from_cache || 0} from cache`}
            />
            <Legend
              items={[
                { name: "Ran on the warehouse", color: DATA_INK, shape: "square" },
                { name: "From cache", color: DATA_INK_LIGHT, shape: "square" },
              ]}
            />
          </div>
        )}
      </Card>
      <Card title="Who is asking" aside="From recorded executions" data-test="OverviewPeople">
        {activity.top_users.length ? (
          <ul className="admin-top-users">
            {activity.top_users.map((user) => (
              <li key={user.id}>
                <span className="admin-top-user-name">{user.name}</span>
                <span className="admin-top-user-bar">
                  <span style={{ width: `${Math.round((user.executions / most) * 100)}%`, background: DATA_INK }} />
                </span>
                <span className="admin-top-user-count">{user.executions}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="kit-hint">Nobody has run a query in the last {activity.window_minutes} minutes.</p>
        )}
      </Card>
    </>
  );
}

LastHour.propTypes = { activity: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

export default function Overview({ onError }) {
  const loadHour = useCallback(() => axios.get("/api/admin/overview"), []);
  const loadGauges = useCallback(() => axios.get("/api/admin/overview/gauges"), []);
  // A 502 while a worker restarts is exactly what this page is open to watch;
  // it keeps what it has rather than becoming an error page -- see usePolledData.
  const { data: overview, loadedAt, failedAt, refresh } = usePolledData(loadHour, { intervalMs: HOUR_MS, onError });
  const { data: gauges } = usePolledData(loadGauges, { intervalMs: GAUGES_MS, enabled: !!overview });

  useEffect(() => {
    recordEvent("view", "page", "admin/overview");
  }, []);

  if (!overview) {
    return (
      <Layout activeTab="overview" cards>
        <div className="admin-overview-page kit-hint">Loading…</div>
      </Layout>
    );
  }

  // The gauges read every ten seconds win over the same figures in the
  // minute's read, which are older.
  const live = gauges
    ? {
        queues: gauges.queues,
        workers: gauges.workers,
        limits: { ...overview.limits, redis: gauges.redis },
      }
    : overview;
  const rows = headroomRows(live);

  return (
    <Layout activeTab="overview" cards>
      <div className="kit-page admin-overview-page">
        {failedAt && <StaleNotice loadedAt={loadedAt} onRetry={refresh} />}
        <Summary rows={rows} attention={overview.attention || []} />
        <div className="kit-split">
          <div className="kit-split__main">
            <Headroom rows={rows} />
            <Storage storage={overview.storage} />
          </div>
          <div className="kit-split__side">
            <LastHour activity={overview.activity} />
          </div>
        </div>
      </div>
    </Layout>
  );
}

Overview.propTypes = { onError: PropTypes.func };
Overview.defaultProps = { onError: () => {} };
