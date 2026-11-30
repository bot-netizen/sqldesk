import { map } from "lodash";
import React, { useState } from "react";
import PropTypes from "prop-types";
import Checkbox from "antd/lib/checkbox";
import Input from "antd/lib/input";
import InputNumber from "antd/lib/input-number";
import Select from "antd/lib/select";
import Switch from "antd/lib/switch";

import Link from "@/components/Link";
import { useUniqueId } from "@/lib/hooks/useUniqueId";
import { shareExample, sharingFor } from "@/components/data-sources/poolSharing";
import { Card, Chip, Info, KIND_COLORS, KIND_DESCRIPTIONS, KIND_NAMES, LabelWithInfo } from "@/components/kit";

/*
  The cards on a data source's page that are SQLDesk's settings about the
  source rather than the connection's own: its queues, its query pool, and
  what a run cost. Each is controlled by the page, which saves them with the
  connection in one go.
*/


function Field({ label, help, info, wide, children }) {
  const id = useUniqueId("ds-field");
  return (
    <div className={wide ? "ds-field ds-field--wide" : "ds-field"}>
      <span className="ds-field__label">
        <label htmlFor={id}>{label}</label>
        {info && <Info title={typeof label === "string" ? label : null}>{info}</Info>}
      </span>
      {React.isValidElement(children) ? React.cloneElement(children, { id }) : children}
      {help && <span className="kit-hint">{help}</span>}
    </div>
  );
}

Field.propTypes = {
  label: PropTypes.node.isRequired,
  help: PropTypes.node,
  info: PropTypes.node,
  wide: PropTypes.bool,
  children: PropTypes.node,
};
Field.defaultProps = { help: null, info: null, wide: false, children: null };

function Toggle({ label, help, checked, onChange, testId, unsupported }) {
  return (
    <div
      className={
        unsupported ? "ds-field ds-field--wide ds-toggle ds-field--unsupported" : "ds-field ds-field--wide ds-toggle"
      }
    >
      <Checkbox
        checked={!unsupported && checked}
        disabled={!!unsupported}
        onChange={(event) => onChange(event.target.checked)}
        data-test={testId}
      >
        {label}
      </Checkbox>
      <span className="kit-hint">{unsupported || help}</span>
    </div>
  );
}

Toggle.propTypes = {
  label: PropTypes.node.isRequired,
  help: PropTypes.node,
  checked: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
  testId: PropTypes.string,
  /** Why this data source cannot have it; shown instead of the help, with the box disabled. */
  unsupported: PropTypes.node,
};
Toggle.defaultProps = { help: null, testId: null, unsupported: null };

const SettingsType = PropTypes.object; // eslint-disable-line react/forbid-prop-types

export function QueuesCard({ settings, onChange }) {
  return (
    <Card title="Queues" id="ds-queues" data-test="DataSourceQueues">
      <p className="kit-hint ds-card-lede">
        A queue of this source’s own, for a warehouse slow enough to starve the rest. A worker has to be running with
        that name in its QUEUES, or nothing on it runs.
      </p>
      <div className="ds-fields">
        <Field label="Queue">
          <Input
            value={settings.queue_name || ""}
            placeholder="queries"
            onChange={(event) => onChange({ queue_name: event.target.value })}
            data-test="QueueName"
          />
        </Field>
        <Field
          label="Scheduled queue"
          help="Keeping refreshes apart stops a refresh storm delaying somebody waiting at a dashboard."
        >
          <Input
            value={settings.scheduled_queue_name || ""}
            placeholder="scheduled_queries"
            onChange={(event) => onChange({ scheduled_queue_name: event.target.value })}
            data-test="ScheduledQueueName"
          />
        </Field>
      </div>
    </Card>
  );
}

QueuesCard.propTypes = { settings: SettingsType.isRequired, onChange: PropTypes.func.isRequired };

/** Whether the pool caps this source, as the switch should show it. */
export function poolIsOn(settings, pool) {
  if (typeof settings.pool_enabled === "boolean") {
    return settings.pool_enabled;
  }
  // Never switched: before the switch existed, a source was capped when it
  // had slots of its own, a shared pool, or the install's default applied.
  if (pool) {
    return !!(pool.limit || pool.stopped);
  }
  return !!(settings.query_slots || settings.query_slots === 0 || settings.query_pool);
}

/** "Guaranteed 4 · up to all 8 when free", or "Nothing guaranteed · up to 2 when free". */
export function shareLine(floor, ceiling, limit) {
  const most = ceiling === null || ceiling === undefined ? limit : ceiling;
  const upTo = most >= limit ? `up to all ${limit} when free` : `up to ${most} when free`;
  return floor ? `Guaranteed ${floor} · ${upTo}` : `Nothing guaranteed · ${upTo}`;
}

/**
 * How the chosen pool's slots are shared: worked out here from its size and
 * its sharing, so it shows the moment the pool is switched on or another is
 * chosen -- before a save, and the same on every data source.
 */
function Shares({ size, guarantees, own }) {
  const [open, setOpen] = useState(true);
  const rows = shareExample(guarantees, size);
  const limit = size;
  const guaranteed = rows.map((row) => `${KIND_NAMES[row.kind] || row.kind} ${row.always}`).join(" · ");
  return (
    <div className="ds-shares" data-test="PoolShares">
      <button
        type="button"
        className="ds-shares__toggle"
        aria-expanded={open ? "true" : "false"}
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>
          <strong>{own ? "Shared its own way" : "Shared the default way"}</strong>
          <span className="kit-hint"> · guaranteed: {guaranteed}</span>
        </span>
      </button>
      {open && (
        <div className="ds-shares__body">
          <div className="ds-shares__title">
            <LabelWithInfo
              title="How the slots are shared"
              info={
                <>
                  <p>
                    Each kind of work is guaranteed a share of the pool, and any free slot can be used by whoever asks,
                    in priority order: people, then schedules, notebooks and AI clients.
                  </p>
                  <p>
                    The one rule: a query never takes a slot still guaranteed to a kind above it. Nothing already
                    running is stopped.
                  </p>
                  <p>Set on Admin › Query Pools: a default for every pool, or a pool’s own.</p>
                </>
              }
            >
              How the {limit} slots are shared
            </LabelWithInfo>
          </div>
          {rows.map(({ kind, always, upTo }) => (
            <div className="ds-shares__row" key={kind}>
              <span>
                <LabelWithInfo info={KIND_DESCRIPTIONS[kind]}>{KIND_NAMES[kind]}</LabelWithInfo>
              </span>
              <span className="ds-shares__bar" aria-hidden="true">
                <span style={{ width: `${(100 * upTo) / limit}%`, background: KIND_COLORS[kind], opacity: 0.25 }} />
                <span style={{ width: `${(100 * always) / limit}%`, background: KIND_COLORS[kind] }} />
              </span>
              <span className="kit-hint">{shareLine(always, upTo, limit)}</span>
            </div>
          ))}
          <Link href="admin/query_pools" className="ds-shares__link">
            Change how this pool is shared on Admin › Query Pools
          </Link>
        </div>
      )}
    </div>
  );
}

Shares.propTypes = {
  size: PropTypes.number.isRequired,
  guarantees: PropTypes.arrayOf(PropTypes.shape({ kind: PropTypes.string, percent: PropTypes.number })).isRequired,
  own: PropTypes.bool,
};
Shares.defaultProps = { own: false };

const OWN = "";

/** The chosen pool's name, size and sharing, as the form stands now. */
export function chosenPool(dataSourceId, settings, shared, defaultSlots, sharing) {
  const chosen = settings.query_pool || OWN;
  const name = chosen || `ds:${dataSourceId}`;
  const sharedPool = chosen ? (shared || []).find((one) => one.name === chosen) : null;
  let size;
  if (chosen) {
    size = sharedPool ? sharedPool.slots : defaultSlots;
  } else {
    size = settings.query_slots === null || settings.query_slots === undefined ? defaultSlots : settings.query_slots;
  }
  return { name, size, ...sharingFor(name, sharing) };
}

export function PoolCard({ dataSourceId, settings, pool, shared, defaultSlots, sharing, onChange }) {
  const on = poolIsOn(settings, pool);
  const chosen = settings.query_pool || OWN;
  const sharedPool = chosen ? (shared || []).find((one) => one.name === chosen) : null;
  return (
    <Card
      title={
        <LabelWithInfo
          title="Query pool"
          info={
            <>
              <p>A cap on how many queries run on this warehouse at the same time, however many workers there are.</p>
              <p>
                With 8 slots, at most 8 queries run at once. A ninth waits a few seconds for one to finish, then is
                refused with a message, instead of piling onto the warehouse.
              </p>
            </>
          }
        >
          Query pool
        </LabelWithInfo>
      }
      id="ds-pool"
      aside={<Chip tone={on ? "accent" : "neutral"}>{on ? "On" : "Off"}</Chip>}
      data-test="DataSourcePool"
    >
      <div className="ds-switch">
        <Switch checked={on} onChange={(checked) => onChange({ pool_enabled: checked })} data-test="PoolEnabled" />
        <span>
          <strong>Limit how many queries run at once</strong>
          <span className="kit-hint">
            {on
              ? " Its last hour shows on Admin › Query pools."
              : " Off: queries run as fast as the workers take them."}
          </span>
        </span>
      </div>
      {on && (
        <div className="ds-fields">
          <Field
            label="Pool"
            info={
              <>
                <p>
                  Its own pool, or a shared one. Two data sources on the same warehouse should share a pool, so the
                  warehouse gets one limit rather than one each.
                </p>
                <p>Shared pools are made and resized on Admin › Query Pools.</p>
              </>
            }
            help={<Link href="admin/query_pools">Shared pools are on Admin › Query Pools</Link>}
          >
            <Select
              value={chosen}
              onChange={(value) => onChange({ query_pool: value })}
              data-test="QueryPool"
              className="ds-pool-select"
            >
              <Select.Option value={OWN}>This source’s own</Select.Option>
              {(shared || []).map((one) => (
                <Select.Option key={one.name} value={one.name}>
                  {one.name} · shared, {one.slots === 0 ? "stopped" : `${one.slots} slots`}
                  {one.set_in === "deployment" ? " (deployment)" : ""}
                </Select.Option>
              ))}
              {chosen && !sharedPool && shared && <Select.Option value={chosen}>{chosen} · not made yet</Select.Option>}
            </Select>
          </Field>
          {chosen ? (
            <Field label="Slots">
              <span className="ds-pool-size" data-test="SharedPoolSize">
                {sharedPool ? (
                  <>
                    <strong>{sharedPool.slots === 0 ? "Stopped" : sharedPool.slots}</strong>
                    <span className="kit-hint">
                      {" "}
                      {sharedPool.set_in === "deployment"
                        ? "set by the deployment (SQLDESK_QUERY_POOLS)"
                        : "set on Admin › Query Pools, for every source in it"}
                    </span>
                  </>
                ) : (
                  <span className="kit-hint">Make this pool on Admin › Query Pools, or choose another.</span>
                )}
              </span>
            </Field>
          ) : (
            <Field
              label="Slots"
              info={
                <>
                  <p>How many of this source’s queries run at once.</p>
                  <p>
                    Empty follows the default on Settings › General ({defaultSlots}), and changes when it does. 0 stops
                    new work, like Pause.
                  </p>
                </>
              }
            >
              <InputNumber
                min={0}
                precision={0}
                value={settings.query_slots}
                placeholder={`default, ${defaultSlots}`}
                onChange={(value) => onChange({ query_slots: value })}
                data-test="QuerySlots"
              />
            </Field>
          )}
        </div>
      )}
      {on && <PoolBreakdown chosen={chosenPool(dataSourceId, settings, shared, defaultSlots, sharing)} />}
    </Card>
  );
}

/** Under the pool: how its slots are shared, or that it is stopped. */
function PoolBreakdown({ chosen }) {
  if (!chosen.guarantees.length) {
    return null;
  }
  if (chosen.size === 0) {
    return (
      <div className="ds-shares" data-test="PoolShares">
        <strong>Stopped:</strong> <span className="kit-hint">0 slots, so nothing new runs on this pool.</span>
      </div>
    );
  }
  return <Shares size={chosen.size} guarantees={chosen.guarantees} own={chosen.own} />;
}

PoolBreakdown.propTypes = { chosen: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

PoolCard.propTypes = {
  settings: SettingsType.isRequired,
  pool: PropTypes.object, // eslint-disable-line react/forbid-prop-types
  shared: PropTypes.arrayOf(PropTypes.object), // eslint-disable-line react/forbid-prop-types
  defaultSlots: PropTypes.number,
  dataSourceId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  sharing: PropTypes.shape({ guarantees: PropTypes.array, byPool: PropTypes.object }), // eslint-disable-line react/forbid-prop-types
  onChange: PropTypes.func.isRequired,
};
PoolCard.defaultProps = { pool: null, shared: null, defaultSlots: 8, sharing: null };

/** What this data source's engine can do for cost, and why not where it cannot. */
export function costSupport(dataSource) {
  const reported = dataSource.usage_reported || [];
  return {
    usage: reported.length
      ? null
      : "This data source doesn’t report what a run used, so there is nothing to show after one.",
    estimate: dataSource.cost_unit
      ? null
      : "This data source’s engine gives no estimate SQLDesk can read before a query runs.",
    // A plan cost compares queries on one database; it is not data, so it has no price.
    estimatePriced: dataSource.cost_unit === "bytes",
    askAi:
      dataSource.cost_unit === "bytes"
        ? null
        : dataSource.cost_unit
          ? "This engine estimates a plan cost, not the data a query reads, so a query can’t be priced before it runs."
          : "This data source can’t price a query before it runs: its engine doesn’t estimate the data a query reads.",
  };
}

const DEFAULT_ASK_AI = 5;

export function CostCard({ dataSource, settings, onChange }) {
  const no = costSupport(dataSource);
  const currency = (settings.price_currency || "").trim() || "$";
  const asking = settings.ask_ai_above !== null && settings.ask_ai_above !== undefined && settings.ask_ai_above !== "";
  const noPriceYet = !settings.price_per_tb_read;
  return (
    <Card
      title={
        <LabelWithInfo
          title="Cost and usage"
          info={
            <>
              <p>
                Your prices first, then what to do with them: show what each run used and cost, estimate a query before
                it runs, and ask before an AI client runs an expensive one.
              </p>
              <p>What this data source’s engine cannot do is shown switched off, with the reason.</p>
            </>
          }
        >
          Cost and usage
        </LabelWithInfo>
      }
      id="ds-cost"
      data-test="DataSourceCost"
    >
      <h3 className="ds-subhead">Your prices</h3>
      <div className="ds-fields">
        <Field label="Price per CPU hour" help="Prices a run by the CPU it used, where the engine reports it.">
          <InputNumber
            min={0}
            value={settings.price_per_cpu_hour}
            placeholder="no price"
            onChange={(value) => onChange({ price_per_cpu_hour: value })}
            data-test="PricePerCpuHour"
          />
        </Field>
        <Field
          label="Price per TB read"
          help="Prices a run by the data it read, and an estimate by the data it would read. A TB is 1024⁴ bytes."
        >
          <InputNumber
            min={0}
            value={settings.price_per_tb_read}
            placeholder="no price"
            onChange={(value) => onChange({ price_per_tb_read: value })}
            data-test="PricePerTbRead"
          />
        </Field>
        <Field label="Currency" help="Shown before the amount, like $ or CAD.">
          <Input
            value={settings.price_currency || ""}
            placeholder="$"
            maxLength={8}
            onChange={(event) => onChange({ price_currency: event.target.value })}
            data-test="PriceCurrency"
          />
        </Field>
      </div>

      <h3 className="ds-subhead">After a run</h3>
      <div className="ds-fields">
        <Toggle
          label="Show what each run used, and what it cost"
          help="Under each result, and to AI clients: the engine’s own figures, like CPU time and data read, priced above. Costs nothing extra: the engine sends them with the result."
          checked={settings.show_usage !== false}
          onChange={(checked) => onChange({ show_usage: checked })}
          testId="ShowUsage"
          unsupported={no.usage}
        />
      </div>

      <h3 className="ds-subhead">Before a run</h3>
      <div className="ds-fields">
        <Toggle
          label="Offer “Estimate cost” in the query editor"
          help={
            <>
              Runs an EXPLAIN against the warehouse before the query: one extra round trip, and only when the person
              ticks the box, so nobody waits who didn’t ask.
              {no.estimatePriced
                ? " Priced at the price per TB read."
                : " This engine estimates a plan cost and rows, not data read: shown, but not priced."}
            </>
          }
          checked={!!settings.estimate_cost}
          onChange={(checked) => onChange({ estimate_cost: checked })}
          testId="EstimateCost"
          unsupported={no.estimate}
        />
        <div
          className={
            no.askAi ? "ds-field ds-field--wide ds-toggle ds-field--unsupported" : "ds-field ds-field--wide ds-toggle"
          }
        >
          <span className="ds-ask-ai">
            <Checkbox
              checked={!no.askAi && asking}
              disabled={!!no.askAi || noPriceYet}
              onChange={(event) => onChange({ ask_ai_above: event.target.checked ? DEFAULT_ASK_AI : null })}
              data-test="AskAi"
            >
              Ask before an AI client runs a query costing more than
            </Checkbox>
            <InputNumber
              min={0}
              value={asking ? settings.ask_ai_above : undefined}
              placeholder={no.askAi ? "not available" : "amount"}
              disabled={!!no.askAi || noPriceYet || !asking}
              formatter={(value) =>
                value === "" || value === undefined || value === null ? "" : `${currency} ${value}`
              }
              parser={(value) => String(value || "").replace(/[^0-9.]/g, "")}
              onChange={(value) => onChange({ ask_ai_above: value })}
              data-test="AskAiAbove"
              className="ds-money"
              aria-label="The amount, in the currency above"
            />
          </span>
          <span className="kit-hint">
            {no.askAi ||
              (noPriceYet
                ? "Set a price per TB read above first."
                : "Runs an EXPLAIN before each AI client’s query on this source: an extra round trip an agent doesn’t notice. Above the amount, the agent must ask its person first.")}
          </span>
        </div>
      </div>
    </Card>
  );
}

CostCard.propTypes = {
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  settings: SettingsType.isRequired,
  onChange: PropTypes.func.isRequired,
};

/** Who can query this source: its groups, as kept on the source. Changed from each group's page. */
export function GroupsCard({ dataSource, groupNames }) {
  const groups = map(dataSource.groups || {}, (viewOnly, id) => ({
    id,
    viewOnly,
    name: groupNames[id] || `Group ${id}`,
  }));
  return (
    <Card title="Who can query" id="ds-access" data-test="DataSourceGroups">
      {groups.length ? (
        <div className="ds-groups">
          {groups.map((group) => (
            <div className="ds-groups__row" key={group.id}>
              <Link href={`groups/${group.id}/data_sources`}>{group.name}</Link>
              <Chip tone={group.viewOnly ? "neutral" : "good"}>{group.viewOnly ? "View only" : "Full access"}</Chip>
            </div>
          ))}
        </div>
      ) : (
        <p className="kit-hint">No group can query this source yet.</p>
      )}
      <p className="kit-hint ds-card-foot">A group’s access is changed on that group’s Data Sources tab.</p>
    </Card>
  );
}

GroupsCard.propTypes = {
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  groupNames: PropTypes.objectOf(PropTypes.string).isRequired,
};
