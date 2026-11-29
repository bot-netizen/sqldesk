import { map, maxBy, sumBy } from "lodash";
import React, { useMemo, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";

import Layout from "@/components/admin/Layout";
import Link from "@/components/Link";
import { usePoolOverview } from "@/components/data-sources/PoolUsage";
import {
  AlignedRow,
  AlignedRows,
  Card,
  Chip,
  DATA_INK,
  KIND_COLORS,
  KIND_NAMES,
  Legend,
  LineChart,
  Meter,
  Primary,
  StatTile,
  Stats,
  useWidth,
} from "@/components/kit";

import "./query-pools.less";

/*
  Admin → Query Pools: what each warehouse allows at once, who has it now, and
  the last hour. Everything here is read from Redis (the endpoint never asks a
  warehouse), and only what is counted is shown: a pool with no limit records
  nothing, so it is a line at the bottom rather than a row of dashes.
*/

const KINDS = ["interactive", "scheduled", "notebook", "mcp"];
const COLUMNS = "minmax(0, 1.7fr) minmax(0, 1.2fr) minmax(0, 1.3fr) 96px 110px";

export function stateOf(pool) {
  if (pool.stopped) {
    return { label: "Stopped", tone: "critical" };
  }
  const share = pool.limit ? pool.in_use / pool.limit : 0;
  if (share >= 1) {
    return { label: "Full", tone: "critical" };
  }
  if (share >= 0.75) {
    return { label: "Busy", tone: "warning" };
  }
  return { label: "OK", tone: "good" };
}

function sourcesLine(pool) {
  const names = map(pool.data_sources, (ds) => `${ds.name}${ds.paused ? " (paused)" : ""}`);
  if (pool.name.startsWith("ds:")) {
    return pool.stopped ? "its own pool · set to 0 slots" : "its own pool";
  }
  return names.join(" · ");
}

function displayName(pool) {
  return pool.name.startsWith("ds:") ? pool.data_sources[0].name : pool.name;
}

/** The last hour as one line per kind of work and one for all of it, plus the minutes with refusals. */
export function hourOf(pool) {
  const usage = pool.history || [];
  const series = KINDS.filter((kind) => usage.some((minute) => (minute[kind] || 0) > 0)).map((kind) => ({
    name: KIND_NAMES[kind],
    values: usage.map((minute) => minute[kind] || 0),
    color: KIND_COLORS[kind],
  }));
  const total = usage.map((minute) => KINDS.reduce((sum, kind) => sum + (minute[kind] || 0), 0));
  const markers = (pool.refused || []).map((n, i) => (n > 0 ? i : null)).filter((i) => i !== null);
  const peak = total.length ? Math.max(...total) : 0;
  return {
    series: series.concat([{ name: "All work", values: total, color: "var(--color-text)", width: 2.4 }]),
    markers,
    peak,
  };
}

function KindSplit({ pool }) {
  const used = pool.features || {};
  const segments = KINDS.filter((kind) => used[kind] && used[kind].in_use).map((kind) => ({
    value: used[kind].in_use,
    color: KIND_COLORS[kind],
  }));
  const text = KINDS.filter((kind) => used[kind] && used[kind].in_use)
    .map((kind) => `${KIND_NAMES[kind].toLowerCase()} ${used[kind].in_use}`)
    .join(" · ");
  return (
    // Words over a thin bar, like "In use now" beside it, so the two
    // columns read on the same lines.
    <span className="query-pools-cell">
      <span className="query-pools-kinds">{pool.stopped ? "refusing everything new" : text || "nothing running"}</span>
      <Meter segments={segments} total={pool.limit || 1} label={text || "nothing running"} thin />
    </span>
  );
}

KindSplit.propTypes = { pool: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

function PoolRow({ pool, selected, onSelect }) {
  const state = stateOf(pool);
  return (
    <AlignedRow onSelect={onSelect} selected={selected} data-test={`QueryPool-${pool.name}`}>
      <Primary title={displayName(pool)} sub={sourcesLine(pool)} />
      <span className="query-pools-cell">
        <span>
          {pool.stopped ? (
            <strong>Stopped</strong>
          ) : (
            <>
              <strong>
                {pool.in_use} of {pool.limit}
              </strong>{" "}
              <span className="kit-hint">slots</span>
            </>
          )}
        </span>
        <Meter
          segments={[{ value: pool.in_use, color: state.tone === "good" ? DATA_INK : `var(--color-${state.tone})` }]}
          total={pool.limit || 1}
          thin
        />
      </span>
      <KindSplit pool={pool} />
      <span className={cx("query-pools-refused", pool.refused_last_hour && "query-pools-refused--some")}>
        {pool.refused_last_hour || 0}
      </span>
      <span>
        <Chip tone={state.tone}>{state.label}</Chip>
      </span>
    </AlignedRow>
  );
}

PoolRow.propTypes = {
  pool: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  selected: PropTypes.bool.isRequired,
  onSelect: PropTypes.func.isRequired,
};

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

export function holdersLine(holders) {
  return `${plural(sumBy(holders, "weight"), "slot", "slots")}, ${plural(holders.length, "query", "queries")}`;
}

const X_LABELS = [
  { at: 0, text: "60 min" },
  { at: 15, text: "45" },
  { at: 30, text: "30" },
  { at: 45, text: "15" },
  { at: 59, text: "now" },
];

function SelectedPool({ pool }) {
  const [chartRef, chartWidth] = useWidth(320);
  if (!pool) {
    return null;
  }
  const name = displayName(pool);
  const hour = pool.history ? hourOf(pool) : null;
  return (
    <>
      <Card
        title={`${name} · last 60 minutes`}
        aside={
          hour
            ? `peak ${Math.min(hour.peak, pool.limit)} of ${pool.limit} · ${pool.refused_last_hour || 0} refused`
            : `${pool.refused_last_hour || 0} refused`
        }
      >
        {hour ? (
          <div ref={chartRef}>
            <LineChart
              series={hour.series}
              limit={pool.limit}
              markers={hour.markers}
              xLabels={X_LABELS}
              width={chartWidth}
              height={200}
              label={`Slots in use on ${name} over the last hour, by kind of work, against a limit of ${pool.limit}`}
            />
            <Legend
              items={hour.series
                .map((s) => ({ name: s.name, color: s.color }))
                .concat([{ name: "Refused", color: "var(--color-critical)", shape: "ring" }])}
            />
          </div>
        ) : (
          <div className="query-pools-empty">
            <strong>Stopped: no new work</strong>
            <span className="kit-hint">
              An administrator set this pool to 0 slots. Queries already running finish; anything new is refused with a
              sentence.
            </span>
          </div>
        )}
      </Card>
      <Card title="Holding slots now" aside={pool.holders.length ? holdersLine(pool.holders) : "nothing"}>
        {map(pool.holders, (holder) => (
          <div className="query-pools-holder" key={holder.holder}>
            <Primary title={holder.owner || "unknown"} sub={<code>{holder.holder}</code>} />
            <Chip tone="neutral">{KIND_NAMES[holder.feature] || holder.feature}</Chip>
            <span className="kit-hint" title="Slots this query takes">
              ×{holder.weight}
            </span>
          </div>
        ))}
      </Card>
    </>
  );
}

SelectedPool.propTypes = { pool: PropTypes.object }; // eslint-disable-line react/forbid-prop-types
SelectedPool.defaultProps = { pool: null };

export default function QueryPools() {
  const { pools, failed } = usePoolOverview();
  const [selectedName, setSelectedName] = useState(null);

  const { counted, unlimited } = useMemo(
    () => ({
      counted: (pools || []).filter((pool) => pool.limit || pool.stopped),
      unlimited: (pools || []).filter((pool) => !pool.limit && !pool.stopped),
    }),
    [pools]
  );
  const limited = counted.filter((pool) => pool.limit);
  const stoppedPools = counted.filter((pool) => pool.stopped);
  const busiest = maxBy(limited, (pool) => pool.in_use / pool.limit);
  const refusedTotal = sumBy(counted, (pool) => pool.refused_last_hour || 0);
  const selected = counted.find((pool) => pool.name === selectedName) || busiest || counted[0];

  return (
    <Layout activeTab="query_pools" cards>
      {failed && <p className="text-muted">Could not read the query pools.</p>}
      {pools && (
        <div className="kit-page query-pools">
          <Stats>
            <StatTile
              label="Slots in use now"
              value={sumBy(limited, "in_use")}
              unit={`of ${sumBy(limited, "limit")}`}
              note={limited.length ? "across pools with a limit" : "no pool has a limit"}
            />
            <StatTile
              label="Refused, last hour"
              value={refusedTotal}
              unit={refusedTotal === 1 ? "query" : "queries"}
              tone={refusedTotal ? "critical" : null}
              note={
                counted
                  .filter((pool) => pool.refused_last_hour)
                  .map((pool) => `${pool.refused_last_hour} on ${displayName(pool)}`)
                  .join(" · ") || "none"
              }
            />
            <StatTile
              label="Busiest pool"
              value={busiest ? `${Math.round((100 * busiest.in_use) / busiest.limit)}%` : "—"}
              unit={busiest ? displayName(busiest) : null}
              tone={busiest && busiest.in_use / busiest.limit >= 0.75 ? "warning" : null}
              note={busiest ? `${busiest.in_use} of ${busiest.limit} slots` : "no pool has a limit"}
            />
            <StatTile
              label="Stopped"
              value={stoppedPools.length}
              unit={stoppedPools.length === 1 ? "pool" : "pools"}
              note={stoppedPools.map(displayName).join(", ") || "none"}
            />
          </Stats>

          <div className="kit-split">
            <div className="kit-split__main">
              <Card
                title="Pools"
                aside={
                  <Legend
                    items={KINDS.map((kind) => ({ name: KIND_NAMES[kind], color: KIND_COLORS[kind], shape: "square" }))}
                  />
                }
              >
                {counted.length ? (
                  <AlignedRows
                    columns={COLUMNS}
                    header={["Pool", "In use now", "By kind of work", "Refused · hour", "State"]}
                  >
                    {map(counted, (pool) => (
                      <PoolRow
                        key={pool.name}
                        pool={pool}
                        selected={selected === pool}
                        onSelect={() => setSelectedName(pool.name)}
                      />
                    ))}
                  </AlignedRows>
                ) : (
                  <p className="kit-hint">No data source has its query pool switched on.</p>
                )}
                {unlimited.length > 0 && (
                  <div className="query-pools-unlimited" data-test="UnlimitedPools">
                    <span className="kit-hint">No limit set:</span>
                    <span>
                      {map(unlimited, (pool, i) => (
                        <span key={pool.name}>
                          {i > 0 && ", "}
                          <Link href={`data_sources/${pool.data_sources[0].id}`}>{displayName(pool)}</Link>
                        </span>
                      ))}
                    </span>
                    <span className="kit-hint query-pools-unlimited__hint">
                      Switch a pool on from its data source’s page.
                    </span>
                  </div>
                )}
              </Card>
            </div>
            <div className="kit-split__side">
              <SelectedPool pool={selected} />
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
