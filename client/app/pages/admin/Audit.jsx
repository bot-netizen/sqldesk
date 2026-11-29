import React, { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Alert from "antd/lib/alert";
import Select from "antd/lib/select";
import { map, maxBy } from "lodash";
import moment from "moment";

import Layout from "@/components/admin/Layout";
import Link from "@/components/Link";
import LoadingState from "@/components/items-list/components/LoadingState";
import { AlignedRow, AlignedRows, BarChart, Card, Meter, StatTile, Stats, DATA_INK } from "@/components/kit";
import { axios } from "@/services/axios";
import recordEvent from "@/services/recordEvent";

import "./audit.less";

/*
  Where the month went.

  Overview answers "what is happening now" and is read while something is
  wrong. This is read afterwards, or on the first of the month, and it reads
  the same `events` rows as a *history* -- which nothing did before, though
  every execution has been recorded there since the fork.

  Three breakdowns rather than one, because "expensive" has three different
  answers and only one of them is a person:

  - **by person**, which is the one that gets asked for;
  - **by data source**, which says where the money went: a thousand runs
    against a cached Postgres and a thousand against a warehouse that bills
    per scan are not the same month;
  - **by query**, so a dashboard refreshing something expensive every minute
    is visible as itself rather than buried in its owner's total.

  A scheduled refresh is not in here. `events` records what a person asked
  for, and that is what an audit is about -- Running Queries is where the
  scheduler's work shows.

  Everything on the page is the one `api/admin/audit` answer; the stats, the
  empty days in the chart and the merged "deleted" rows are worked out here.
*/

const WINDOWS = [
  { value: 7, label: "the last 7 days" },
  { value: 30, label: "the last 30 days" },
  { value: 90, label: "the last 90 days" },
  { value: 365, label: "the last year" },
];

/* How many rows each breakdown holds at most: `get_audit(limit=10)` in sqldesk/monitor.py. */
export const LIST_LIMIT = 10;

/* What the server names a row whose data source or query no longer exists. */
const DELETED = "deleted";

/* The by-query rows that are kinds of work rather than saved queries. */
const KIND_NAMES = { "ad-hoc": "Ad-hoc, in the editor", "notebook cell": "Notebook cells" };

const DAY = "YYYY-MM-DD";

/** A count, grouped so four figures do not read as one long number. */
export function count(n) {
  return Number(n || 0).toLocaleString();
}

/**
 * One row for everything that has been deleted, at the end of the list.
 *
 * The server names each deleted data source or query "deleted", so a month
 * with three of them showed three identical rows -- each a link to a page
 * that is gone. One greyed row with their total says the same thing once.
 */
export function mergeDeleted(rows, { one, many }) {
  const kept = [];
  let gone = 0;
  let executions = 0;
  (rows || []).forEach((row) => {
    if (row.name === DELETED) {
      gone += 1;
      executions += row.executions;
    } else {
      kept.push(row);
    }
  });
  if (gone) {
    kept.push({ id: null, name: gone === 1 ? one : many(gone), executions, deleted: true });
  }
  return kept;
}

/** The by-query rows, with the editor and notebook cells named as what they are. */
export function queryRows(rows) {
  return mergeDeleted(
    map(rows, (row) =>
      row.id === null && KIND_NAMES[row.name] ? { ...row, name: KIND_NAMES[row.name], kind: true } : row
    ),
    { one: "A deleted query", many: (n) => `Deleted queries (${n})` }
  );
}

export function dataSourceRows(rows) {
  return mergeDeleted(rows, { one: "A deleted data source", many: (n) => `Deleted data sources (${n})` });
}

/**
 * Every day in the window, with the ones nothing ran on as zero.
 *
 * The server sends only the days that have executions, so a chart drawn from
 * them squeezes a quiet week out of existence. Days are UTC dates, as the
 * server truncates them; any day it sends outside the expected range widens
 * the range rather than being dropped.
 */
export function everyDay(perDay, windowDays, now = moment.utc()) {
  const counts = new Map(map(perDay, ([day, n]) => [day, n]));
  const sent = map(perDay, ([day]) => day).sort();
  let first = moment.utc(now).startOf("day").subtract(windowDays, "days");
  let last = moment.utc(now).startOf("day");
  if (sent.length && sent[0] < first.format(DAY)) {
    first = moment.utc(sent[0], DAY);
  }
  if (sent.length && sent[sent.length - 1] > last.format(DAY)) {
    last = moment.utc(sent[sent.length - 1], DAY);
  }
  const days = [];
  for (const day = first.clone(); !day.isAfter(last); day.add(1, "day")) {
    const key = day.format(DAY);
    days.push([key, counts.get(key) || 0]);
  }
  return days;
}

function dayLabel(day, withYear = false) {
  return moment.utc(day, DAY).format(withYear ? "D MMM YYYY" : "D MMM");
}

function rangeLabel(days) {
  if (!days.length) {
    return "";
  }
  const first = days[0][0];
  const last = days[days.length - 1][0];
  const sameYear = first.slice(0, 4) === last.slice(0, 4);
  return `${dayLabel(first, !sameYear)} – ${dayLabel(last, true)}`;
}

/**
 * Five or so dates under the bars: the first, the last, and evenly between --
 * none closer than half a step to the last, so two labels never collide.
 */
export function ticks(days) {
  const n = days.length;
  if (n === 0) {
    return [];
  }
  const step = Math.max(1, Math.round((n - 1) / 4));
  const at = [];
  for (let i = 0; i < n - 1 - step / 2; i += step) {
    at.push(i);
  }
  at.push(n - 1);
  return map(at, (i) => ({ at: i, text: dayLabel(days[i][0]) }));
}

/**
 * The width of the element `ref` is on, so a chart can be drawn at it rather
 * than scaled to it -- scaled, an 1100px chart on a phone draws 4px text.
 * Measured again when the window resizes, which is what changes this card's
 * width; ResizeObserver is newer than the browsers the build still targets.
 */
function useWidth(fallback) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return undefined;
    }
    const measure = () => {
      if (element.clientWidth > 0) {
        setWidth(element.clientWidth);
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return [ref, width];
}

function ExecutionsADay({ days, executions }) {
  const [ref, width] = useWidth(900);
  const busiest = maxBy(days, ([, n]) => n);
  const range = rangeLabel(days);
  return (
    <Card
      title="Executions a day"
      aside={busiest && busiest[1] > 0 ? `Busiest: ${dayLabel(busiest[0])}, ${count(busiest[1])}` : null}
      data-test="AuditPerDay"
    >
      <div ref={ref}>
        {executions === 0 ? (
          <span className="kit-hint">Nothing ran in this window.</span>
        ) : (
          <BarChart
            bars={map(days, ([, n]) => [n])}
            colors={[DATA_INK]}
            xLabels={ticks(days)}
            width={width}
            height={170}
            label={
              busiest
                ? `Executions a day, ${range}; the busiest was ${dayLabel(busiest[0])} with ${count(busiest[1])}.`
                : `Executions a day, ${range}.`
            }
          />
        )}
      </div>
    </Card>
  );
}

ExecutionsADay.propTypes = {
  days: PropTypes.arrayOf(PropTypes.array).isRequired,
  executions: PropTypes.number.isRequired,
};

/**
 * One breakdown: a name, a bar against the list's busiest row, and the count.
 * A deleted row is greyed and not a link -- there is nothing to go to.
 */
function Breakdown({ title, rows, href, empty, testId }) {
  const top = Math.max(1, ...map(rows, "executions"));
  return (
    <Card title={title} aside="executions" data-test={testId}>
      {rows.length === 0 ? (
        <span className="kit-hint">{empty}</span>
      ) : (
        <AlignedRows columns="minmax(0, 1.3fr) minmax(0, 1fr) 48px" className="audit-rank">
          {map(rows, (row) => (
            <AlignedRow
              key={row.deleted ? "deleted" : `${row.id}-${row.name}`}
              className={row.deleted ? "kit-rows__row audit-rank__gone" : "kit-rows__row"}
              data-test={row.deleted ? "AuditDeletedRow" : "AuditRow"}
            >
              <span className="audit-rank__name" title={row.name}>
                {href && row.id && !row.deleted ? <Link href={href(row)}>{row.name}</Link> : row.name}
              </span>
              <Meter
                thin
                segments={[{ value: row.executions, color: row.deleted ? "var(--color-border)" : DATA_INK }]}
                total={top}
                label={`${count(row.executions)} executions`}
              />
              <span className="audit-rank__count">{count(row.executions)}</span>
            </AlignedRow>
          ))}
        </AlignedRows>
      )}
    </Card>
  );
}

Breakdown.propTypes = {
  title: PropTypes.string.isRequired,
  rows: PropTypes.arrayOf(PropTypes.object).isRequired,
  href: PropTypes.func,
  empty: PropTypes.string.isRequired,
  testId: PropTypes.string.isRequired,
};

Breakdown.defaultProps = { href: null };

/** The four figures across the top, worked out from the same answer as the lists. */
export function auditStats(audit, people, sources) {
  const topPerson = people[0];
  const topSource = maxBy(sources, "executions");
  return [
    { label: "Executions", value: count(audit.executions), note: "what people asked for" },
    {
      label: "Served from cache",
      // Nothing rather than 0% when nothing ran: a ratio of no executions is
      // not a cache missing everything.
      value:
        audit.cache_hit_ratio === null || audit.cache_hit_ratio === undefined
          ? "—"
          : `${Math.round(audit.cache_hit_ratio * 100)}%`,
      note: audit.executions ? `${count(audit.from_cache)} of ${count(audit.executions)}` : null,
    },
    {
      label: "People",
      // A full list may have left people out, so it is "at least".
      value: people.length >= LIST_LIMIT ? `${LIST_LIMIT}+` : count(people.length),
      note: topPerson ? `${topPerson.name} ran ${count(topPerson.executions)}` : null,
    },
    {
      label: "Busiest data source",
      value: topSource ? (
        <span className="audit-stat__name" title={topSource.name}>
          {topSource.name}
        </span>
      ) : (
        "—"
      ),
      note: topSource ? `${count(topSource.executions)} executions` : null,
    },
  ];
}

export default function Audit() {
  const [audit, setAudit] = useState(null);
  const [days, setDays] = useState(30);
  const [error, setError] = useState(null);

  useEffect(() => {
    recordEvent("view", "page", "admin/audit");
  }, []);

  const load = useCallback(() => {
    setError(null);
    axios
      .get("api/admin/audit", { params: { days } })
      .then(setAudit)
      .catch(() => setError("The audit could not be read."));
  }, [days]);

  useEffect(load, [load]);

  const people = audit ? audit.top_users || [] : [];
  const sources = audit ? dataSourceRows(audit.top_data_sources) : [];
  const queries = audit ? queryRows(audit.top_queries) : [];
  const perDay = audit ? everyDay(audit.per_day, audit.window_days || days) : [];

  return (
    <Layout activeTab="audit" cards>
      <div className="kit-page admin-audit" data-test="AdminAudit">
        {error && <Alert type="warning" showIcon message={error} />}

        <div className="audit-controls">
          <Select value={days} onChange={setDays} style={{ width: 200 }} aria-label="Window" data-test="AuditWindow">
            {map(WINDOWS, (one) => (
              <Select.Option key={one.value} value={one.value}>
                {one.label}
              </Select.Option>
            ))}
          </Select>
          {audit && <span className="kit-hint">{rangeLabel(perDay)}</span>}
        </div>

        {!audit && !error && <LoadingState />}

        {audit && (
          <React.Fragment>
            <Stats>
              {map(auditStats(audit, people, sources), (stat) => (
                <StatTile key={stat.label} label={stat.label} value={stat.value} note={stat.note} />
              ))}
            </Stats>

            <ExecutionsADay days={perDay} executions={audit.executions || 0} />

            <div className="audit-lists">
              <Breakdown
                title="By person"
                rows={people}
                href={(row) => `users/${row.id}`}
                empty="Nobody ran anything in this window."
                testId="AuditByUser"
              />
              <Breakdown
                title="By data source"
                rows={sources}
                href={(row) => `data_sources/${row.id}`}
                empty="No data source was queried in this window."
                testId="AuditByDataSource"
              />
              <Breakdown
                title="By query"
                rows={queries}
                href={(row) => `queries/${row.id}`}
                empty="No query ran in this window."
                testId="AuditByQuery"
              />
            </div>
          </React.Fragment>
        )}
      </div>
    </Layout>
  );
}
