import { map, maxBy, sumBy } from "lodash";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Button from "antd/lib/button";
import Input from "antd/lib/input";
import InputNumber from "antd/lib/input-number";

import Layout from "@/components/admin/Layout";
import Link from "@/components/Link";
import { usePoolOverview } from "@/components/data-sources/PoolUsage";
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

/** One shared pool: its size, changed in place, and who is in it. */
function SharedPoolRow({ pool, onChanged }) {
  const [slots, setSlots] = useState(pool.slots);
  const [busy, setBusy] = useState(false);
  useEffect(() => setSlots(pool.slots), [pool.slots]);
  const fromApp = pool.set_in === "app";
  const fail = (error, fallback) =>
    notification.error((error.response && error.response.data && error.response.data.message) || fallback);
  const save = () => {
    setBusy(true);
    resize(pool.name, slots)
      .then(() => onChanged())
      .catch((error) => fail(error, "Could not resize the pool."))
      .finally(() => setBusy(false));
  };
  const remove = () => {
    setBusy(true);
    axios
      .delete(`api/admin/query_pools/shared/${encodeURIComponent(pool.name)}`)
      .then(() => onChanged())
      .catch((error) => fail(error, "Could not remove the pool."))
      .finally(() => setBusy(false));
  };
  const users = pool.data_sources;
  return (
    <AlignedRow data-test={`SharedPool-${pool.name}`}>
      <Primary title={pool.name} sub={fromApp ? "made here" : "set by the deployment"} />
      {fromApp ? (
        <span className="query-pools-size">
          <InputNumber min={0} precision={0} value={slots} onChange={setSlots} aria-label={`Slots for ${pool.name}`} />
          {slots !== pool.slots && slots !== null && slots !== undefined && (
            <Button size="small" onClick={save} loading={busy}>
              Save
            </Button>
          )}
        </span>
      ) : (
        <strong>{pool.slots === 0 ? "Stopped" : pool.slots}</strong>
      )}
      <span className="query-pools-users">
        {users.length ? (
          users.map((ds, i) => (
            <span key={ds.id}>
              {i > 0 && ", "}
              <Link href={`data_sources/${ds.id}`}>{ds.name}</Link>
            </span>
          ))
        ) : (
          <span className="kit-hint">no data source yet</span>
        )}
      </span>
      <span className="query-pools-actions">
        {fromApp && (
          <Button
            size="small"
            onClick={remove}
            disabled={busy || users.length > 0}
            title={users.length ? "Move its data sources to another pool first." : null}
          >
            Remove
          </Button>
        )}
      </span>
    </AlignedRow>
  );
}

SharedPoolRow.propTypes = {
  pool: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  onChanged: PropTypes.func.isRequired,
};

/** Shared pools: made, resized and removed here. A data source joins one from its page. */
function SharedPools({ shared, onChanged }) {
  const [making, setMaking] = useState(false);
  const [name, setName] = useState("");
  const [slots, setSlots] = useState(8);
  const [saving, setSaving] = useState(false);
  const make = () => {
    setSaving(true);
    axios
      .post("api/admin/query_pools/shared", { name: name.trim(), slots })
      .then(() => {
        setMaking(false);
        setName("");
        onChanged();
      })
      .catch((error) =>
        notification.error(
          (error.response && error.response.data && error.response.data.message) || "Could not make the pool."
        )
      )
      .finally(() => setSaving(false));
  };
  return (
    <Card
      title={
        <LabelWithInfo
          title="Shared pools"
          info={
            <>
              <p>
                One limit for several data sources on the same warehouse. Two sources with 8 slots each would give the
                warehouse 16 queries at once; in one shared pool of 8, they share 8.
              </p>
              <p>Make a pool here, then choose it under Query pool on each data source’s page.</p>
            </>
          }
        >
          Shared pools
        </LabelWithInfo>
      }
      aside={
        !making && (
          <Button size="small" onClick={() => setMaking(true)} data-test="NewSharedPool">
            New shared pool
          </Button>
        )
      }
      data-test="SharedPools"
    >
      {making && (
        <div className="query-pools-new">
          <Input
            placeholder="Name, like warehouse"
            value={name}
            maxLength={40}
            onChange={(event) => setName(event.target.value)}
            aria-label="Pool name"
          />
          <InputNumber min={0} precision={0} value={slots} onChange={setSlots} aria-label="Slots" />
          <span className="kit-hint">slots</span>
          <Button type="primary" onClick={make} loading={saving} disabled={!name.trim()}>
            Make it
          </Button>
          <Button onClick={() => setMaking(false)}>Cancel</Button>
        </div>
      )}
      {shared && shared.length > 0 ? (
        <AlignedRows
          columns="minmax(0, 1fr) 160px minmax(0, 1.4fr) 100px"
          header={["Pool", "Slots", "Data sources", ""]}
        >
          {shared.map((pool) => (
            <SharedPoolRow key={pool.name} pool={pool} onChanged={onChanged} />
          ))}
        </AlignedRows>
      ) : (
        !making && <p className="kit-hint">None yet. Every data source has a pool of its own until you make one.</p>
      )}
    </Card>
  );
}

SharedPools.propTypes = {
  shared: PropTypes.arrayOf(PropTypes.object), // eslint-disable-line react/forbid-prop-types
  onChanged: PropTypes.func.isRequired,
};
SharedPools.defaultProps = { shared: null };

/**
 * What each kind is always given in a pool of `size`, and the most it can
 * reach when slots are free: what the guarantees above it leave.
 */
export function shareExample(guarantees, size) {
  let above = 0;
  return guarantees.map(({ kind, percent }) => {
    const always = Math.floor(((percent || 0) * size) / 100);
    const upTo = Math.max(0, size - above);
    above += always;
    return { kind, always, upTo };
  });
}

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

/** "People 50% · Schedules 25% · Notebooks 10% · AI clients 0%" */
export function sharingLine(guarantees) {
  return guarantees.map((g) => `${KIND_NAMES[g.kind] || g.kind} ${g.percent || 0}%`).join(" · ");
}

/** The rows: one guaranteed percentage per kind, in priority order, with an example for a pool of `size`. */
function SharingEditor({ guarantees, size, locked, saving, onSave, extra }) {
  const [made, setMade] = useState(guarantees);
  useEffect(() => setMade(guarantees), [guarantees]);
  const total = sumBy(made, (g) => g.percent || 0);
  const changed = made.some((g, i) => g.percent !== guarantees[i].percent);
  const example = shareExample(made, size);
  return (
    <>
      <AlignedRows
        columns="minmax(0, 1.4fr) 150px minmax(0, 1.4fr)"
        header={["In priority order", "Guaranteed", `In a pool of ${size}`]}
      >
        {made.map((g, i) => (
          <AlignedRow key={g.kind} data-test={`Guarantee-${g.kind}`}>
            <Primary title={`${i + 1}. ${KIND_NAMES[g.kind] || g.kind}`} sub={KIND_DESCRIPTIONS[g.kind]} />
            <span className="query-pools-size">
              <InputNumber
                min={0}
                max={100}
                precision={0}
                value={g.percent}
                disabled={locked}
                onChange={(value) =>
                  setMade(made.map((one) => (one.kind === g.kind ? { ...one, percent: value } : one)))
                }
                aria-label={`Guaranteed to ${KIND_NAMES[g.kind] || g.kind}, in percent`}
              />
              <span className="kit-hint">%</span>
            </span>
            <span className="query-pools-example">
              {example[i].always ? `always ${example[i].always}` : "nothing held back"}
              <span className="kit-hint"> · up to {example[i].upTo} when free</span>
            </span>
          </AlignedRow>
        ))}
      </AlignedRows>
      <div className="query-pools-guarantee-foot">
        <span className={total > 100 ? "query-pools-over" : "kit-hint"}>
          {total > 100
            ? `Together ${total}%: at most 100%.`
            : `Guaranteed in all: ${total}%. The other ${100 - total}% goes to whoever asks first.`}
        </span>
        <span className="query-pools-actions">
          {extra}
          {!locked && (
            <Button type="primary" onClick={() => onSave(made)} loading={saving} disabled={!changed || total > 100}>
              Save
            </Button>
          )}
        </span>
      </div>
    </>
  );
}

SharingEditor.propTypes = {
  guarantees: PropTypes.arrayOf(PropTypes.shape({ kind: PropTypes.string, percent: PropTypes.number })).isRequired,
  size: PropTypes.number.isRequired,
  locked: PropTypes.bool,
  saving: PropTypes.bool,
  onSave: PropTypes.func.isRequired,
  extra: PropTypes.node,
};
SharingEditor.defaultProps = { locked: false, saving: false, extra: null };

/** The default: how a pool is shared unless it has its own. */
function Guarantees({ guarantees, setIn, size, onChanged }) {
  const [saving, setSaving] = useState(false);
  const save = (made) => {
    setSaving(true);
    saveGuarantees(made)
      .then(() => {
        notification.success("Saved. Every pool without its own sharing follows it now.");
        onChanged();
      })
      .catch((error) => failed(error, "Could not save."))
      .finally(() => setSaving(false));
  };
  return (
    <Card
      title={
        <LabelWithInfo
          title="Default sharing"
          info={
            <>
              {SHARING_INFO}
              <p>A pool can be shared its own way instead: select it in the list, and open “How it is shared”.</p>
            </>
          }
        >
          Default sharing
        </LabelWithInfo>
      }
      aside={
        setIn === "deployment" ? "set by the deployment (SQLDESK_QUERY_POOL_SHARES)" : "for every pool without its own"
      }
      data-test="Guarantees"
    >
      <SharingEditor
        guarantees={guarantees}
        size={size}
        locked={setIn === "deployment"}
        saving={saving}
        onSave={save}
      />
    </Card>
  );
}

Guarantees.propTypes = {
  guarantees: PropTypes.arrayOf(PropTypes.shape({ kind: PropTypes.string, percent: PropTypes.number })).isRequired,
  setIn: PropTypes.string,
  size: PropTypes.number,
  onChanged: PropTypes.func.isRequired,
};
Guarantees.defaultProps = { setIn: "default", size: 8 };

/** How the selected pool is shared: a line when closed, the rows when opened. */
function PoolSharing({ pool, onChanged }) {
  const [open, setOpen] = useState(false);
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
        notification.success(`${name} follows the default sharing again.`);
        onChanged();
      })
      .catch((error) => failed(error, "Could not reset."))
      .finally(() => setSaving(false));
  };
  return (
    <Card
      title={
        <LabelWithInfo title="How a pool is shared" info={SHARING_INFO}>
          How {name} is shared
        </LabelWithInfo>
      }
      aside={
        <Chip tone={pool.guarantees_own ? "accent" : "neutral"}>{pool.guarantees_own ? "Its own" : "Default"}</Chip>
      }
      data-test="PoolSharing"
    >
      <button
        type="button"
        className="query-pools-disclosure"
        aria-expanded={open ? "true" : "false"}
        onClick={() => setOpen(!open)}
      >
        <span className="query-pools-disclosure__caret" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span>{sharingLine(guarantees)}</span>
      </button>
      {open && (
        <div className="query-pools-disclosure__body">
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
        </div>
      )}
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
  const [shared, setShared] = useState(null);
  const loadShared = useCallback(
    () =>
      axios
        .get("api/admin/query_pools/shared")
        .then((answer) => setShared(answer))
        .catch(() => setShared({ pools: [] })),
    []
  );
  useEffect(() => {
    loadShared();
  }, [loadShared]);
  const changed = useCallback(() => {
    loadShared();
    reload();
  }, [loadShared, reload]);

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
              {selected && <PoolSharing key={selected.name} pool={selected} onChanged={changed} />}
              <SharedPools shared={shared && shared.pools} onChanged={changed} />
              {shared && shared.guarantees && (
                <Guarantees
                  guarantees={shared.guarantees}
                  setIn={shared.guarantees_set_in}
                  size={(selected && selected.limit) || 8}
                  onChanged={changed}
                />
              )}
            </div>
            <div className="kit-split__side">
              <SelectedPool pool={selected} onChanged={changed} />
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
