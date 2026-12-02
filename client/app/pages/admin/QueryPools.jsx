import { map, maxBy, sumBy } from "lodash";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Button from "antd/lib/button";
import Input from "antd/lib/input";
import InputNumber from "antd/lib/input-number";
import Modal from "antd/lib/modal";

import Layout from "@/components/admin/Layout";
import Link from "@/components/Link";
import { usePoolOverview } from "@/components/data-sources/PoolUsage";
import { shareExample } from "@/components/data-sources/poolSharing";
import { axios } from "@/services/axios";
import notification from "@/services/notification";
import {
  AlignedRow,
  AlignedRows,
  Card,
  Chip,
  DATA_INK,
  KIND_COLORS,
  KIND_DESCRIPTIONS,
  KIND_NAMES,
  LabelWithInfo,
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
const COLUMNS = "minmax(0, 1.7fr) minmax(0, 1.2fr) minmax(0, 1.3fr) 140px 110px";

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
  return names.length ? names.join(" · ") : "no data source yet";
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
  return plural(holders.length, "query", "queries");
}

const X_LABELS = [
  { at: 0, text: "60 min" },
  { at: 15, text: "45" },
  { at: 30, text: "30" },
  { at: 45, text: "15" },
  { at: 59, text: "now" },
];

const SET_IN = {
  own: "This data source’s own pool. Also set on its page.",
  app: "A shared pool, made here. Every source in it shares these slots.",
  deployment: "Set by the deployment (SQLDESK_QUERY_POOLS). Change it there.",
  undefined: "A shared pool nobody has made yet: it uses the default size.",
};

export function resize(pool, slots) {
  return axios.post("api/admin/query_pools/resize", { pool, slots });
}

/** Delete a shared pool made here, after saying which data sources go back to pools of their own. */
export function confirmDelete(pool, onChanged) {
  const users = map(pool.data_sources, "name");
  Modal.confirm({
    title: `Delete ${pool.name}?`,
    content: users.length
      ? `${users.join(", ")} ${users.length === 1 ? "goes" : "go"} back to a pool of ${
          users.length === 1 ? "its" : "their"
        } own, at its own slots or the default size.`
      : "No data source uses it.",
    okText: "Delete",
    okType: "danger",
    cancelText: "Keep it",
    onOk: () =>
      axios
        .delete(`api/admin/query_pools/shared/${encodeURIComponent(pool.name)}?move_sources=true`)
        .then(() => {
          notification.success(`${pool.name} is deleted.`);
          onChanged();
        })
        .catch((error) => failed(error, "Could not delete the pool.")),
  });
}

/** Switch a data source's own pool off: its queries are no longer capped. */
export function confirmTurnOff(pool, onChanged) {
  const name = displayName(pool);
  Modal.confirm({
    title: `Stop limiting ${name}?`,
    content: "Its queries run as fast as the workers take them, and nothing is recorded for its pool.",
    okText: "Turn the limit off",
    cancelText: "Keep it",
    onOk: () =>
      axios
        .post("api/admin/query_pools/turn_off", { pool: pool.name })
        .then(() => {
          notification.success(`${name} is no longer limited.`);
          onChanged();
        })
        .catch((error) => failed(error, "Could not turn it off.")),
  });
}

/** The selected pool's size, changed here; no redeploy. */
function PoolSize({ pool, onChanged }) {
  const [slots, setSlots] = useState(pool.limit || 0);
  const [saving, setSaving] = useState(false);
  useEffect(() => setSlots(pool.limit || 0), [pool.name, pool.limit]);
  const editable = pool.set_in === "own" || pool.set_in === "app";
  const save = () => {
    setSaving(true);
    resize(pool.name, slots)
      .then(() => {
        notification.success(
          slots === 0 ? `${displayName(pool)} is stopped.` : `${displayName(pool)} has ${slots} slots.`
        );
        onChanged();
      })
      .catch((error) =>
        notification.error(
          (error.response && error.response.data && error.response.data.message) || "Could not resize the pool."
        )
      )
      .finally(() => setSaving(false));
  };
  return (
    <Card
      title={
        <LabelWithInfo
          title="Size"
          info={
            <>
              <p>How many queries run on this pool at once. A query takes a slot while it runs.</p>
              <p>0 stops new work, like Pause: queries already running finish, anything new is refused.</p>
            </>
          }
        >
          Size
        </LabelWithInfo>
      }
      data-test="PoolSize"
    >
      {editable ? (
        <div className="query-pools-size">
          <InputNumber min={0} precision={0} value={slots} onChange={(value) => setSlots(value)} aria-label="Slots" />
          <span className="kit-hint">slots</span>
          <Button
            onClick={save}
            loading={saving}
            disabled={slots === pool.limit || slots === null || slots === undefined}
          >
            Save
          </Button>
        </div>
      ) : (
        <strong>{pool.stopped ? "Stopped" : `${pool.limit} slots`}</strong>
      )}
      <p className="kit-hint query-pools-size__note">{SET_IN[pool.set_in] || SET_IN.own}</p>
      {(pool.set_in === "app" || pool.set_in === "own") && (
        <div className="query-pools-danger">
          {pool.set_in === "app" ? (
            <Button danger onClick={() => confirmDelete(pool, onChanged)} data-test="DeletePool">
              Delete pool
            </Button>
          ) : (
            <Button onClick={() => confirmTurnOff(pool, onChanged)} data-test="TurnPoolOff">
              Turn the limit off
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

PoolSize.propTypes = {
  pool: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  onChanged: PropTypes.func.isRequired,
};

function SelectedPool({ pool, onChanged }) {
  const [chartRef, chartWidth] = useWidth(320);
  if (!pool) {
    return null;
  }
  const name = displayName(pool);
  const hour = pool.history ? hourOf(pool) : null;
  return (
    <>
      <PoolSize pool={pool} onChanged={onChanged} />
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
          </div>
        ))}
      </Card>
    </>
  );
}

SelectedPool.propTypes = {
  pool: PropTypes.object, // eslint-disable-line react/forbid-prop-types
  onChanged: PropTypes.func.isRequired,
};
SelectedPool.defaultProps = { pool: null };

/** Making a shared pool: a name and a size, at the top of the Pools card. */
function NewSharedPool({ onMade, onCancel }) {
  const [name, setName] = useState("");
  const [slots, setSlots] = useState(8);
  const [saving, setSaving] = useState(false);
  const make = () => {
    const made = name.trim();
    setSaving(true);
    axios
      .post("api/admin/query_pools/shared", { name: made, slots })
      .then(() => {
        notification.success(`${made} is made. Choose it under Query pool on a data source’s page.`);
        onMade(made);
      })
      .catch((error) => {
        // Only on failure: on success the form closes, and nothing is left to update.
        setSaving(false);
        failed(error, "Could not make the pool.");
      });
  };
  return (
    <div className="query-pools-new" data-test="NewSharedPoolForm">
      <Input
        placeholder="Name, like warehouse"
        value={name}
        maxLength={40}
        onChange={(event) => setName(event.target.value)}
        onPressEnter={() => name.trim() && make()}
        aria-label="Pool name"
        autoFocus
      />
      <InputNumber min={0} precision={0} value={slots} onChange={setSlots} aria-label="Slots" />
      <span className="kit-hint">slots</span>
      <Button type="primary" onClick={make} loading={saving} disabled={!name.trim()}>
        Make it
      </Button>
      <Button onClick={onCancel} disabled={saving}>
        Cancel
      </Button>
    </div>
  );
}

NewSharedPool.propTypes = {
  onMade: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired,
};

const POOLS_INFO = (
  <>
    <p>
      Each data source with a limit has a pool of its own. A shared pool is one limit for several data sources on the
      same warehouse: two sources with 8 slots each would let it run 16 queries at once; in one shared pool of 8, they
      share 8.
    </p>
    <p>
      Make one with New shared pool, then choose it under Query pool on each data source’s page. Select a row to resize,
      share out or delete its pool.
    </p>
  </>
);

export { shareExample };

const SHARING_INFO = (
  <>
    <p>Each kind of work is guaranteed a share of the pool. Free slots go to whoever asks, in the order below.</p>
    <p>
      The one rule: a query never takes a slot still guaranteed to a kind above it. People can use what schedules are
      guaranteed while schedules are quiet; an AI client never uses what people are guaranteed. Nothing already running
      is stopped.
    </p>
  </>
);

function saveGuarantees(made, pool) {
  return axios.post(
    "api/admin/query_pools/guarantees",
    made.reduce((body, g) => ({ ...body, [g.kind]: g.percent || 0 }), pool ? { pool } : {})
  );
}

function failed(error, fallback) {
  notification.error((error.response && error.response.data && error.response.data.message) || fallback);
}

/** "people" from "People", but "AI clients" stays as it is. */
function lower(name) {
  return /^[A-Z][A-Z]/.test(name) ? name : name.charAt(0).toLowerCase() + name.slice(1);
}

/** The guaranteed slots in a sentence: "Of 10 slots, people always get 5 and schedules 2. The other 3 go …" */
export function keptLine(example, size) {
  const kept = example
    .filter((e) => e.always)
    .map((e, i) => `${lower(KIND_NAMES[e.kind] || e.kind)}${i === 0 ? " always get" : ""} ${e.always}`);
  const free = Math.max(0, size - sumBy(example, "always"));
  if (!kept.length) {
    return `No kind is kept any of the ${size} slots: whoever asks first gets one.`;
  }
  const list = kept.length > 1 ? `${kept.slice(0, -1).join(", ")} and ${kept[kept.length - 1]}` : kept[0];
  const rest = free
    ? `The other ${free} ${free === 1 ? "goes" : "go"} to whoever asks first.`
    : "None is left over: a quiet kind lends its slots in priority order.";
  return `Of ${size} slots, ${list}. ${rest}`;
}

/** The guaranteed slots as one bar, a colour per kind, with what is left for anyone in grey. */
function SlotMap({ example, size }) {
  const kept = example.filter((e) => e.always);
  const free = Math.max(0, size - sumBy(example, "always"));
  return (
    <div className="query-pools-slotmap" data-test="SlotMap">
      <p className="query-pools-slotmap__line">{keptLine(example, size)}</p>
      <Meter
        segments={kept
          .map((e) => ({ value: e.always, color: KIND_COLORS[e.kind] }))
          .concat(free ? [{ value: free, color: "var(--color-border)" }] : [])}
        total={size}
        label={keptLine(example, size)}
      />
      <Legend
        items={kept
          .map((e) => ({ name: `${KIND_NAMES[e.kind]} ${e.always}`, color: KIND_COLORS[e.kind], shape: "square" }))
          .concat(free ? [{ name: `Anyone ${free}`, color: "var(--color-border)", shape: "square" }] : [])}
      />
    </div>
  );
}

SlotMap.propTypes = {
  example: PropTypes.arrayOf(PropTypes.object).isRequired, // eslint-disable-line react/forbid-prop-types
  size: PropTypes.number.isRequired,
};

const GUARANTEED_INFO =
  "The share of the pool kept for this kind while it has queries waiting. Rounded down to whole slots.";
const UP_TO_INFO =
  "The most this kind can hold when the pool is otherwise quiet: every slot not still kept for a kind above it.";

/** One guaranteed percentage per kind, in priority order, with what it means for a pool of `size`. */
function SharingEditor({ guarantees, size, saving, onSave, extra }) {
  const [made, setMade] = useState(guarantees);
  // Keyed on the figures, not the array: the page re-reads the pools every few
  // seconds, and a new array with the same figures must not wipe what is typed.
  const figures = guarantees.map((g) => `${g.kind}:${g.percent}`).join(",");
  useEffect(() => setMade(guarantees), [figures]); // eslint-disable-line react-hooks/exhaustive-deps
  const total = sumBy(made, (g) => g.percent || 0);
  const changed = made.some((g, i) => g.percent !== guarantees[i].percent);
  const example = shareExample(made, size);
  return (
    <>
      <SlotMap example={example} size={size} />
      <AlignedRows
        columns="minmax(0, 1.7fr) 140px minmax(0, 1fr) minmax(0, 1fr)"
        header={[
          "In priority order",
          <LabelWithInfo key="guaranteed" title="Guaranteed" info={GUARANTEED_INFO}>
            Guaranteed
          </LabelWithInfo>,
          "Always kept",
          <LabelWithInfo key="upto" title="Up to, when free" info={UP_TO_INFO}>
            Up to, when free
          </LabelWithInfo>,
        ]}
        className="query-pools-sharing"
      >
        {made.map((g, i) => (
          <AlignedRow key={g.kind} data-test={`Guarantee-${g.kind}`}>
            <Primary
              title={
                <span className="query-pools-kind">
                  <span className="query-pools-kind__swatch" style={{ background: KIND_COLORS[g.kind] }} />
                  {`${i + 1}. ${KIND_NAMES[g.kind] || g.kind}`}
                </span>
              }
              sub={KIND_DESCRIPTIONS[g.kind]}
            />
            <span className="query-pools-size">
              <InputNumber
                min={0}
                max={100}
                precision={0}
                value={g.percent}
                onChange={(value) =>
                  setMade(made.map((one) => (one.kind === g.kind ? { ...one, percent: value } : one)))
                }
                aria-label={`Guaranteed to ${KIND_NAMES[g.kind] || g.kind}, in percent`}
              />
              <span className="kit-hint">%</span>
            </span>
            <span className="query-pools-figure">
              {example[i].always ? plural(example[i].always, "slot", "slots") : <span className="kit-hint">none</span>}
            </span>
            <span className="query-pools-figure">{plural(example[i].upTo, "slot", "slots")}</span>
          </AlignedRow>
        ))}
      </AlignedRows>
      <div className="query-pools-guarantee-foot">
        <span className={total > 100 ? "query-pools-over" : "kit-hint"}>
          {total > 100
            ? `Together ${total}%: at most 100%.`
            : `${total}% guaranteed; the other ${100 - total}% goes to whoever asks first.`}
        </span>
        <span className="query-pools-actions">
          {extra}
          <Button type="primary" onClick={() => onSave(made)} loading={saving} disabled={!changed || total > 100}>
            Save
          </Button>
        </span>
      </div>
    </>
  );
}

SharingEditor.propTypes = {
  guarantees: PropTypes.arrayOf(PropTypes.shape({ kind: PropTypes.string, percent: PropTypes.number })).isRequired,
  size: PropTypes.number.isRequired,
  saving: PropTypes.bool,
  onSave: PropTypes.func.isRequired,
  extra: PropTypes.node,
};
SharingEditor.defaultProps = { saving: false, extra: null };

/** How the selected pool is shared, under the Pools card: its own, or the default until it has one. */
function PoolSharing({ pool, onChanged }) {
  const [saving, setSaving] = useState(false);
  const guarantees = pool.guarantees || [];
  if (!guarantees.length || !pool.limit) {
    return null;
  }
  const name = displayName(pool);
  const save = (made) => {
    setSaving(true);
    saveGuarantees(made, pool.name)
      .then(() => {
        notification.success(`${name} is shared its own way now.`);
        onChanged();
      })
      .catch((error) => failed(error, "Could not save."))
      .finally(() => setSaving(false));
  };
  const reset = () => {
    setSaving(true);
    axios
      .post("api/admin/query_pools/guarantees", { pool: pool.name, reset: true })
      .then(() => {
        notification.success(`${name} is shared the default way again.`);
        onChanged();
      })
      .catch((error) => failed(error, "Could not reset."))
      .finally(() => setSaving(false));
  };
  return (
    <Card
      title={
        <LabelWithInfo title="How a pool is shared" info={SHARING_INFO}>
          {name} · how its {pool.limit} slots are shared
        </LabelWithInfo>
      }
      aside={
        <Chip tone={pool.guarantees_own ? "accent" : "neutral"}>{pool.guarantees_own ? "Its own" : "Default"}</Chip>
      }
      data-test="PoolSharing"
    >
      <SharingEditor
        guarantees={guarantees}
        size={pool.limit}
        saving={saving}
        onSave={save}
        extra={
          pool.guarantees_own ? (
            <Button onClick={reset} disabled={saving}>
              Use the default
            </Button>
          ) : null
        }
      />
    </Card>
  );
}

PoolSharing.propTypes = {
  pool: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  onChanged: PropTypes.func.isRequired,
};

const INFO = {
  inUse: "Queries running now in pools that have a limit, out of all their slots together.",
  refused:
    "Queries that found their pool full, waited a few seconds for a slot, then were refused with a message. Each counts once.",
  busiest: "The pool with the largest share of its slots in use right now.",
  stopped: "Pools set to 0 slots. They take no new work, like Pause, and say so to anyone who tries.",
  kinds:
    "Who holds the slots in use: people, scheduled refreshes, notebooks or AI clients. Each kind always has some slots and may borrow spare ones.",
  state: "OK under three quarters full, Busy from three quarters, Full when every slot is taken, Stopped at 0 slots.",
};

export default function QueryPools() {
  const { pools, failed, reload } = usePoolOverview();
  const [selectedName, setSelectedName] = useState(null);
  const [making, setMaking] = useState(false);
  const made = useCallback(
    (name) => {
      setMaking(false);
      setSelectedName(name);
      reload();
    },
    [reload]
  );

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
              label={<LabelWithInfo info={INFO.inUse}>Slots in use now</LabelWithInfo>}
              value={sumBy(limited, "in_use")}
              unit={`of ${sumBy(limited, "limit")}`}
              note={limited.length ? "across pools with a limit" : "no pool has a limit"}
            />
            <StatTile
              label={<LabelWithInfo info={INFO.refused}>Refused, last hour</LabelWithInfo>}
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
              label={<LabelWithInfo info={INFO.busiest}>Busiest pool</LabelWithInfo>}
              value={busiest ? `${Math.round((100 * busiest.in_use) / busiest.limit)}%` : "—"}
              unit={busiest ? displayName(busiest) : null}
              tone={busiest && busiest.in_use / busiest.limit >= 0.75 ? "warning" : null}
              note={busiest ? `${busiest.in_use} of ${busiest.limit} slots` : "no pool has a limit"}
            />
            <StatTile
              label={<LabelWithInfo info={INFO.stopped}>Stopped</LabelWithInfo>}
              value={stoppedPools.length}
              unit={stoppedPools.length === 1 ? "pool" : "pools"}
              note={stoppedPools.map(displayName).join(", ") || "none"}
            />
          </Stats>

          <div className="kit-split">
            <div className="kit-split__main">
              <Card
                title={
                  <LabelWithInfo title="Pools" info={POOLS_INFO}>
                    Pools
                  </LabelWithInfo>
                }
                aside={
                  <span className="query-pools-aside">
                    <Legend
                      items={KINDS.map((kind) => ({
                        name: KIND_NAMES[kind],
                        color: KIND_COLORS[kind],
                        shape: "square",
                      }))}
                    />
                    {!making && (
                      <Button size="small" onClick={() => setMaking(true)} data-test="NewSharedPool">
                        New shared pool
                      </Button>
                    )}
                  </span>
                }
                data-test="Pools"
              >
                {making && <NewSharedPool onMade={made} onCancel={() => setMaking(false)} />}
                {counted.length ? (
                  <AlignedRows
                    columns={COLUMNS}
                    header={[
                      "Pool",
                      "In use now",
                      <LabelWithInfo key="kinds" title="By kind of work" info={INFO.kinds}>
                        By kind of work
                      </LabelWithInfo>,
                      <LabelWithInfo key="refused" title="Refused in the last hour" info={INFO.refused}>
                        Refused · hour
                      </LabelWithInfo>,
                      <LabelWithInfo key="state" title="State" info={INFO.state}>
                        State
                      </LabelWithInfo>,
                    ]}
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
                  <p className="kit-hint">
                    No pool has a limit yet. Switch one on from a data source’s page, or make a shared pool.
                  </p>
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
              {selected && <PoolSharing key={selected.name} pool={selected} onChanged={reload} />}
            </div>
            <div className="kit-split__side">
              <SelectedPool pool={selected} onChanged={reload} />
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
