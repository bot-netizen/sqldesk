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
import { Card, Chip, Info, KIND_COLORS, KIND_DESCRIPTIONS, KIND_NAMES, LabelWithInfo } from "@/components/kit";

/*
  The cards on a data source's page that are SQLDesk's settings about the
  source rather than the connection's own: its queues, its query pool, and
  what a run cost. Each is controlled by the page, which saves them with the
  connection in one go.
*/

const KINDS = ["interactive", "scheduled", "notebook", "mcp"];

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

function Shares({ pool }) {
  const [open, setOpen] = useState(false);
  const features = pool.features || {};
  const { limit } = pool;
  const guaranteed = KINDS.filter((kind) => features[kind])
    .map((kind) => `${KIND_NAMES[kind]} ${features[kind].floor || 0}`)
    .join(" · ");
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
          <strong>{pool.guarantees_own ? "Shared its own way" : "Shared the default way"}</strong>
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
          {KINDS.filter((kind) => features[kind]).map((kind) => {
            const { floor, ceiling } = features[kind];
            const most = ceiling || limit;
            return (
              <div className="ds-shares__row" key={kind}>
                <span>
                  <LabelWithInfo info={KIND_DESCRIPTIONS[kind]}>{KIND_NAMES[kind]}</LabelWithInfo>
                </span>
                <span className="ds-shares__bar" aria-hidden="true">
                  <span style={{ width: `${(100 * most) / limit}%`, background: KIND_COLORS[kind], opacity: 0.25 }} />
                  <span style={{ width: `${(100 * (floor || 0)) / limit}%`, background: KIND_COLORS[kind] }} />
                </span>
                <span className="kit-hint">{shareLine(floor, ceiling, limit)}</span>
              </div>
            );
          })}
          <Link href="admin/query_pools" className="ds-shares__link">
            Change how this pool is shared on Admin › Query Pools
          </Link>
        </div>
      )}
    </div>
  );
}

Shares.propTypes = { pool: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

const OWN = "";

export function PoolCard({ settings, pool, shared, defaultSlots, onChange }) {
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
      {on && pool && pool.limit ? <Shares pool={pool} /> : null}
    </Card>
  );
}

PoolCard.propTypes = {
  settings: SettingsType.isRequired,
  pool: PropTypes.object, // eslint-disable-line react/forbid-prop-types
  shared: PropTypes.arrayOf(PropTypes.object), // eslint-disable-line react/forbid-prop-types
  defaultSlots: PropTypes.number,
  onChange: PropTypes.func.isRequired,
};
PoolCard.defaultProps = { pool: null, shared: null, defaultSlots: 8 };

/** What this data source's engine can do for cost, and why not where it cannot. */
export function costSupport(dataSource) {
  const reported = dataSource.usage_reported || [];
  const bytes = reported.includes("bytes") || dataSource.cost_unit === "bytes";
  return {
    usage: reported.length ? null : "This data source doesn’t report what a run used.",
    cpu: reported.includes("cpu") ? null : "This data source doesn’t report CPU time.",
    bytes: bytes ? null : "This data source doesn’t report the data a query reads.",
    estimate: dataSource.cost_unit ? null : "This data source can’t estimate a query before it runs.",
    askAi:
      dataSource.cost_unit === "bytes"
        ? null
        : "This data source can’t price a query before it runs: that needs an estimate of the data it reads.",
  };
}

export function CostCard({ dataSource, settings, onChange }) {
  const no = costSupport(dataSource);
  const currency = (settings.price_currency || "").trim() || "$";
  const noPriceYet = !no.askAi && !settings.price_per_tb_read;
  return (
    <Card
      title={
        <LabelWithInfo
          title="Cost and usage"
          info={
            <>
              <p>What a query used and what it cost, in your own prices, under each result and to AI clients.</p>
              <p>
                Each part works where this data source’s engine reports the figure it needs; the rest is shown but
                switched off, with the reason.
              </p>
            </>
          }
        >
          Cost and usage
        </LabelWithInfo>
      }
      id="ds-cost"
      data-test="DataSourceCost"
    >
      <h3 className="ds-subhead">After a run</h3>
      <div className="ds-fields">
        <Toggle
          label="Show what each run used"
          help="Under each result, and to AI clients: the engine’s own figures, like CPU time and data read, and what they cost at the prices below."
          checked={settings.show_usage !== false}
          onChange={(checked) => onChange({ show_usage: checked })}
          testId="ShowUsage"
          unsupported={no.usage}
        />
        <Field label="Price per CPU hour" help={no.cpu || "The engine’s own count, across every worker."}>
          <InputNumber
            min={0}
            value={settings.price_per_cpu_hour}
            placeholder={no.cpu ? "not reported" : "no price"}
            disabled={!!no.cpu}
            onChange={(value) => onChange({ price_per_cpu_hour: value })}
            data-test="PricePerCpuHour"
          />
        </Field>
        <Field label="Price per TB read" help={no.bytes || "A TB is 1024⁴ bytes, as BigQuery and Athena bill."}>
          <InputNumber
            min={0}
            value={settings.price_per_tb_read}
            placeholder={no.bytes ? "not reported" : "no price"}
            disabled={!!no.bytes}
            onChange={(value) => onChange({ price_per_tb_read: value })}
            data-test="PricePerTbRead"
          />
        </Field>
        <Field label="Currency" help="Shown before the amount, like $ or CAD.">
          <Input
            value={settings.price_currency || ""}
            placeholder="$"
            maxLength={8}
            disabled={!!(no.cpu && no.bytes)}
            onChange={(event) => onChange({ price_currency: event.target.value })}
            data-test="PriceCurrency"
          />
        </Field>
      </div>

      <h3 className="ds-subhead">Before a run</h3>
      <div className="ds-fields">
        <Toggle
          label="Offer “Estimate cost” in the query editor"
          help="A person who ticks it sees the engine’s estimate before their query runs, and decides. Off: nothing is estimated."
          checked={!!settings.estimate_cost}
          onChange={(checked) => onChange({ estimate_cost: checked })}
          testId="EstimateCost"
          unsupported={no.estimate}
        />
        <Field
          wide
          label="Ask before an AI client runs a query costing more than"
          info={
            <>
              <p>
                The engine estimates what the query will read, priced at your price per TB read. Above this amount, the
                AI client is told the figure and must ask its person before the query runs.
              </p>
              <p>Empty: AI clients are never asked, and nothing is estimated for them.</p>
            </>
          }
          help={no.askAi || (noPriceYet ? "Set a price per TB read first." : null)}
        >
          <InputNumber
            min={0}
            value={settings.ask_ai_above}
            placeholder={no.askAi ? "not available" : "never ask"}
            disabled={!!no.askAi || noPriceYet}
            formatter={(value) => (value === "" || value === undefined || value === null ? "" : `${currency} ${value}`)}
            parser={(value) => String(value || "").replace(/[^0-9.]/g, "")}
            onChange={(value) => onChange({ ask_ai_above: value })}
            data-test="AskAiAbove"
            className="ds-money"
          />
        </Field>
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
