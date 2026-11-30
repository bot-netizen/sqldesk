import { flatMap, map, sortBy, sumBy, toPairs, values } from "lodash";
import React, { useCallback, useEffect } from "react";
import PropTypes from "prop-types";
import moment from "moment";
import Button from "antd/lib/button";

import Layout from "@/components/admin/Layout";
import QueuesCard from "@/components/admin/QueuesCard";
import StaleNotice from "@/components/admin/StaleNotice";
import LoadingState from "@/components/items-list/components/LoadingState";
import Link from "@/components/Link";
import TimeAgo from "@/components/TimeAgo";
import { AlignedRow, AlignedRows, Card, Chip, LabelWithInfo, Primary, StatTile, Stats } from "@/components/kit";
import { axios } from "@/services/axios";
import recordEvent from "@/services/recordEvent";
import usePolledData from "@/lib/hooks/usePolledData";

import { formatElapsed } from "./overview/pressure";

import "./jobs.less";

/*
  RQ Status: the workers one by one, the queues they take, and every job a
  worker has in hand. The page to open when System Status says a queue is
  backing up and you want to know which worker is stuck on what.

  Everything is what RQ keeps in Redis; nothing is asked of Postgres. Jobs
  carry ids, not names -- a query's name would be a lookup per job on every
  refresh -- and link to the query, data source and person instead. Running
  Queries has the names, and the way to stop one.
*/

const REFRESH_MS = 60 * 1000;
const EXECUTE_QUERY = "sqldesk.tasks.queries.execution.execute_query";

const STATE = {
  busy: { label: "Busy", tone: "accent" },
  idle: { label: "Idle", tone: "neutral" },
  started: { label: "Starting", tone: "neutral" },
  suspended: { label: "Suspended", tone: "warning" },
};

const INFO = {
  busy: "Workers running a job right now, out of every worker registered in Redis.",
  running: "Jobs a worker has started and not yet finished, on every queue.",
  waiting: "Jobs queued and not yet taken by a worker, on every queue.",
  failed:
    "Jobs that ended in an error, as RQ counts them for each worker since it started. A worker that restarts counts from 0 again.",
  queues: "Each queue, the workers that take it, what runs and what waits. Read with this page, every minute.",
  workers:
    "Each worker process: its state, the queues it takes in order, the job in hand, what it has done since it started, and how long it has been up.",
  running_now:
    "Every job a worker has in hand. A query job shows its query, data source and who ran it; Running Queries has their names and can stop one.",
  waited: "How long the job sat in its queue before a worker took it.",
};

function plural(n, one, many) {
  return `${Number(n || 0).toLocaleString()} ${n === 1 ? one : many}`;
}

function seconds(from, to) {
  if (!from || !to) {
    return null;
  }
  const diff = moment.utc(to).diff(moment.utc(from), "seconds", true);
  return Number.isFinite(diff) && diff >= 0 ? diff : null;
}

/** RQ describes a worker's job as "<id> (<function>)": the function is what a person reads first. */
export function currentJob(described) {
  const match = /^(\S+) \((.+)\)$/.exec(String(described || ""));
  return match ? { id: match[1], name: match[2] } : { id: "", name: String(described || "") };
}

/** The queue rows from RQ's own read: workers per queue counted from the worker list, worker-only queues included. */
export function queuesFrom(queues, workers) {
  const rows = {};
  toPairs(queues || {}).forEach(([name, q]) => {
    rows[name] = { name, waiting: q.queued || 0, running: (q.started || []).length, workers: 0 };
  });
  (workers || []).forEach((worker) => {
    String(worker.queues || "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .forEach((name) => {
        rows[name] = rows[name] || { name, waiting: 0, running: 0, workers: 0 };
        rows[name].workers += 1;
      });
  });
  return sortBy(values(rows), "name");
}

/** Every started job, oldest start first, with what it is in words. */
export function runningJobs(queues) {
  const jobs = flatMap(values(queues || {}), (q) => q.started || []);
  return sortBy(jobs, (job) => job.started_at || "").map((job) => {
    const meta = job.meta || {};
    const query = job.name === EXECUTE_QUERY;
    return { ...job, meta, query, waited: seconds(job.enqueued_at, job.started_at) };
  });
}

function JobTitle({ job }) {
  if (!job.query) {
    const short = String(job.name || "")
      .split(".")
      .pop();
    return <Primary title={short || "job"} sub={job.name} />;
  }
  const { meta } = job;
  const numeric = /^\d+$/.test(String(meta.query_id || ""));
  const parts = [];
  if (meta.data_source_id) {
    parts.push(
      <Link key="ds" href={`data_sources/${meta.data_source_id}`}>
        data source {meta.data_source_id}
      </Link>
    );
  }
  if (meta.user_id) {
    parts.push(
      <Link key="user" href={`users/${meta.user_id}`}>
        user {meta.user_id}
      </Link>
    );
  }
  return (
    <Primary
      title={numeric ? <Link href={`queries/${meta.query_id}`}>Query {meta.query_id}</Link> : "Ad-hoc query"}
      sub={
        parts.length ? (
          <>
            {parts.reduce((acc, part, i) => (i ? [...acc, " · ", part] : [part]), [])}
            {meta.mcp ? " · AI client" : ""}
          </>
        ) : null
      }
    />
  );
}

JobTitle.propTypes = { job: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

function RunningNow({ jobs }) {
  const queries = jobs.filter((job) => job.query).length;
  return (
    <Card
      title={<LabelWithInfo info={INFO.running_now}>Running now</LabelWithInfo>}
      aside={
        jobs.length ? (
          <>
            {plural(queries, "query", "queries")} · {plural(jobs.length - queries, "other job", "other jobs")} ·{" "}
            <Link href="admin/queries/running">Running Queries</Link>
          </>
        ) : null
      }
      data-test="RunningJobs"
    >
      {jobs.length ? (
        <AlignedRows
          columns="minmax(0, 2fr) minmax(0, 1fr) 120px 120px"
          header={[
            "Job",
            "Queue",
            "Started",
            <LabelWithInfo key="waited" title="Waited" info={INFO.waited}>
              Waited
            </LabelWithInfo>,
          ]}
        >
          {map(jobs, (job) => (
            <AlignedRow key={job.id} data-test={`Job-${job.id}`}>
              <span className="jobs-title">
                <JobTitle job={job} />
                {job.query && job.meta.scheduled ? <Chip tone="neutral">Scheduled</Chip> : null}
              </span>
              <code className="jobs-queue">{job.origin}</code>
              <span className="jobs-figure">
                <TimeAgo date={job.started_at ? moment.utc(job.started_at) : null} placeholder="—" />
              </span>
              <span className="jobs-figure">{job.waited === null ? "—" : formatElapsed(job.waited)}</span>
            </AlignedRow>
          ))}
        </AlignedRows>
      ) : (
        <p className="kit-hint">No worker has a job in hand.</p>
      )}
    </Card>
  );
}

RunningNow.propTypes = { jobs: PropTypes.arrayOf(PropTypes.object).isRequired }; // eslint-disable-line react/forbid-prop-types

function Workers({ workers }) {
  const now = moment.utc();
  return (
    <Card
      title={<LabelWithInfo info={INFO.workers}>Workers</LabelWithInfo>}
      aside={plural(workers.length, "worker", "workers")}
      data-test="Workers"
    >
      {workers.length ? (
        <AlignedRows
          columns="minmax(0, 1.3fr) 110px minmax(0, 1.2fr) minmax(0, 1.6fr) 120px 120px"
          header={["Worker", "State", "Queues", "Working on", "Done · failed", "Up for"]}
        >
          {map(workers, (worker) => {
            const state = STATE[worker.state] || { label: worker.state || "unknown", tone: "neutral" };
            const up = seconds(worker.birth_date, now);
            return (
              <AlignedRow key={worker.name} data-test={`Worker-${worker.name}`}>
                <Primary title={worker.hostname || worker.name} sub={`pid ${worker.pid} · ${worker.name}`} />
                <span>
                  <Chip tone={state.tone}>{state.label}</Chip>
                </span>
                <span className="jobs-queues">{worker.queues || "—"}</span>
                <span className="jobs-current" title={worker.current_job || null}>
                  {worker.current_job ? (
                    <>
                      <code>{currentJob(worker.current_job).name}</code>{" "}
                      <span className="kit-hint">{currentJob(worker.current_job).id}</span>
                    </>
                  ) : (
                    <span className="kit-hint">nothing</span>
                  )}
                </span>
                <span className="jobs-figure">
                  {Number(worker.successful_jobs || 0).toLocaleString()}
                  <span className="kit-hint"> · </span>
                  <span className={worker.failed_jobs ? "jobs-failed" : "kit-hint"}>
                    {Number(worker.failed_jobs || 0).toLocaleString()}
                  </span>
                </span>
                <Primary
                  title={up === null ? "—" : formatElapsed(up)}
                  sub={worker.total_working_time ? `worked ${formatElapsed(worker.total_working_time)}` : null}
                />
              </AlignedRow>
            );
          })}
        </AlignedRows>
      ) : (
        <p className="kit-hint">No worker is registered: nothing will run until one starts.</p>
      )}
    </Card>
  );
}

Workers.propTypes = { workers: PropTypes.arrayOf(PropTypes.object).isRequired }; // eslint-disable-line react/forbid-prop-types

export default function Jobs({ onError }) {
  const load = useCallback(() => axios.get("/api/admin/queries/rq_status"), []);
  const { data, loadedAt, failedAt, refresh } = usePolledData(load, { intervalMs: REFRESH_MS, onError });

  useEffect(() => {
    recordEvent("view", "page", "admin/rq_status");
  }, []);

  if (!data) {
    return (
      <Layout activeTab="jobs" cards>
        <LoadingState />
      </Layout>
    );
  }

  const workers = data.workers || [];
  const queues = queuesFrom(data.queues, workers);
  const jobs = runningJobs(data.queues);
  const busy = workers.filter((worker) => worker.state === "busy").length;
  const waiting = sumBy(queues, "waiting");
  const failed = sumBy(workers, (worker) => Number(worker.failed_jobs) || 0);

  return (
    <Layout activeTab="jobs" cards>
      <div className="kit-page jobs-page" data-test="RQStatus">
        {failedAt && <StaleNotice loadedAt={loadedAt} onRetry={refresh} />}
        <div className="jobs-toolbar">
          <span className="kit-hint">
            Read <TimeAgo date={loadedAt} placeholder="just now" />, every minute.
          </span>
          <Button size="small" onClick={refresh}>
            Refresh
          </Button>
        </div>
        <Stats>
          <StatTile
            label={<LabelWithInfo info={INFO.busy}>Workers busy</LabelWithInfo>}
            value={busy}
            unit={`of ${workers.length}`}
            tone={workers.length === 0 ? "critical" : null}
            note={workers.length ? `${workers.length - busy} free` : "no worker is running"}
          />
          <StatTile
            label={<LabelWithInfo info={INFO.running}>Running</LabelWithInfo>}
            value={jobs.length}
            unit={jobs.length === 1 ? "job" : "jobs"}
            note={`${jobs.filter((job) => job.query).length} of them queries`}
          />
          <StatTile
            label={<LabelWithInfo info={INFO.waiting}>Waiting</LabelWithInfo>}
            value={waiting}
            unit={waiting === 1 ? "job" : "jobs"}
            tone={waiting > workers.length ? "warning" : null}
            note={waiting > workers.length ? "more than there are workers" : "for a free worker"}
          />
          <StatTile
            label={<LabelWithInfo info={INFO.failed}>Failed</LabelWithInfo>}
            value={failed}
            unit={failed === 1 ? "job" : "jobs"}
            note="by the workers running now"
          />
        </Stats>
        <QueuesCard queues={queues} workers={{ total: workers.length, busy }} info={INFO.queues} />
        <Workers workers={workers} />
        <RunningNow jobs={jobs} />
      </div>
    </Layout>
  );
}

Jobs.propTypes = { onError: PropTypes.func };
Jobs.defaultProps = { onError: () => {} };
