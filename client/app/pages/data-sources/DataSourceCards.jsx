import { map } from "lodash";
import React from "react";
import PropTypes from "prop-types";
import Checkbox from "antd/lib/checkbox";
import Input from "antd/lib/input";
import InputNumber from "antd/lib/input-number";
import Select from "antd/lib/select";
import Switch from "antd/lib/switch";

import Link from "@/components/Link";
import { useUniqueId } from "@/lib/hooks/useUniqueId";
import { Card, Chip, Info, KIND_COLORS, KIND_NAMES, LabelWithInfo } from "@/components/kit";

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

function Toggle({ label, help, checked, onChange, testId }) {
  return (
    <div className="ds-field ds-field--wide ds-toggle">
      <Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)} data-test={testId}>
        {label}
      </Checkbox>
      {help && <span className="kit-hint">{help}</span>}
    </div>
  );
}

Toggle.propTypes = {
  label: PropTypes.node.isRequired,
  help: PropTypes.node,
  checked: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
  testId: PropTypes.string,
};
Toggle.defaultProps = { help: null, testId: null };

const SettingsType = PropTypes.object; // eslint-disable-line react/forbid-prop-types

function costUnitLabel(dataSource) {
  return dataSource.cost_unit === "bytes" ? "GB scanned" : "plan cost";
}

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

const KIND_INFO = {
  interactive: "People at a dashboard or the editor. First in line: the others leave their slots alone.",
  scheduled: "Scheduled refreshes. Capped so a burst of refreshes cannot crowd people out.",
  notebook: "Notebook SQL cells.",
  mcp: "AI clients. They only use slots nobody else needs, and never more than a quarter.",
};

/** "Always has 4 · up to all 8", or "Spare slots only · up to 2" for a kind with nothing held back. */
export function shareLine(floor, ceiling, limit) {
  const most = ceiling || limit;
  const upTo = most >= limit ? `up to all ${limit}` : `up to ${most}`;
  return floor ? `Always has ${floor} · ${upTo}` : `Spare slots only · ${upTo}`;
}

function Shares({ pool }) {
  const features = pool.features || {};
  const { limit } = pool;
  return (
    <div className="ds-shares" data-test="PoolShares">
      <div className="ds-shares__title">
        <LabelWithInfo
          title="How the slots are shared"
          info={
            <>
              <p>
                Each kind of work always has some slots, and can use more when they are free. The kinds are in order:
                people first, then schedules, notebooks and AI clients.
              </p>
              <p>
                A kind may borrow spare slots, but never the ones held for a kind above it. Nothing already running is
                stopped.
              </p>
              <p>The split is the same for every pool.</p>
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
              <LabelWithInfo info={KIND_INFO[kind]}>{KIND_NAMES[kind]}</LabelWithInfo>
            </span>
            <span className="ds-shares__bar" aria-hidden="true">
              <span style={{ width: `${(100 * most) / limit}%`, background: KIND_COLORS[kind], opacity: 0.25 }} />
              <span style={{ width: `${(100 * (floor || 0)) / limit}%`, background: KIND_COLORS[kind] }} />
            </span>
            <span className="kit-hint">{shareLine(floor, ceiling, limit)}</span>
          </div>
        );
      })}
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

/** Shown only where the engine estimates a query or reports what a run used. */
export function hasCostSettings(dataSource) {
  return !!dataSource.cost_unit || (dataSource.usage_reported || []).length > 0;
}

export function CostCard({ dataSource, settings, onChange }) {
  const reported = dataSource.usage_reported || [];
  const priced = reported.length > 0;
  return (
    <Card title="Cost and usage" id="ds-cost" data-test="DataSourceCost">
      <div className="ds-fields">
        {dataSource.cost_unit && (
          <Toggle
            label="Offer “Estimate cost” in the query editor"
            help="Off: nobody is offered it, and nothing is estimated before a run. On: a person who ticks it sees the engine’s estimate before their query runs."
            checked={!!settings.estimate_cost}
            onChange={(checked) => onChange({ estimate_cost: checked })}
            testId="EstimateCost"
          />
        )}
        {priced && (
          <Toggle
            label="Show what each run used"
            help="Under each result, and to AI clients: the engine’s own figures, like CPU time and data read, and the price below where one is set."
            checked={settings.show_usage !== false}
            onChange={(checked) => onChange({ show_usage: checked })}
            testId="ShowUsage"
          />
        )}
        {reported.includes("cpu") && (
          <Field label="Price per CPU hour" help="The engine’s own count across every worker.">
            <InputNumber
              min={0}
              value={settings.price_per_cpu_hour}
              placeholder="no price"
              onChange={(value) => onChange({ price_per_cpu_hour: value })}
              data-test="PricePerCpuHour"
            />
          </Field>
        )}
        {reported.includes("bytes") && (
          <Field label="Price per TB read" help="A TB is 1024⁴ bytes, as BigQuery and Athena bill.">
            <InputNumber
              min={0}
              value={settings.price_per_tb_read}
              placeholder="no price"
              onChange={(value) => onChange({ price_per_tb_read: value })}
              data-test="PricePerTbRead"
            />
          </Field>
        )}
        {priced && (
          <Field label="Currency" help="Shown before the amount, like $ or CAD.">
            <Input
              value={settings.price_currency || ""}
              placeholder="$"
              maxLength={8}
              onChange={(event) => onChange({ price_currency: event.target.value })}
              data-test="PriceCurrency"
            />
          </Field>
        )}
        {dataSource.cost_unit && (
          <Field
            label={`Ask AI clients first above (${costUnitLabel(dataSource)})`}
            help="An agent’s query estimated past this is put to its person before it runs. Empty: agents are not asked."
          >
            <InputNumber
              min={0}
              value={settings.confirm_cost_above}
              placeholder="never ask"
              onChange={(value) => onChange({ confirm_cost_above: value })}
              data-test="ConfirmCostAbove"
            />
          </Field>
        )}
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
