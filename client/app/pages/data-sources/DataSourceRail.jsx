import { map } from "lodash";
import React from "react";
import PropTypes from "prop-types";

import Link from "@/components/Link";
import { Card, DATA_INK, KIND_COLORS, KIND_NAMES, KeyValues, Meter, Sparkline } from "@/components/kit";

/*
  The right of a data source's page: what its pool holds now and held this
  hour, and the facts somebody looks for first. All of it is already on the
  page or in Redis -- the pool overview the page polls every five seconds --
  so nothing here asks Postgres or the warehouse for more.
*/

const KINDS = ["interactive", "scheduled", "notebook", "mcp"];

export function totalsOf(history) {
  return (history || []).map((minute) => KINDS.reduce((sum, kind) => sum + (minute[kind] || 0), 0));
}

export function RightNow({ pool }) {
  if (!pool || !(pool.limit || pool.stopped)) {
    return null;
  }
  const features = pool.features || {};
  const busy = KINDS.filter((kind) => features[kind] && features[kind].in_use);
  return (
    <Card title="Right now" aside={<Link href="admin/query_pools">All pools</Link>} data-test="DataSourceRightNow">
      {pool.stopped ? (
        <div className="ds-now">
          <span className="ds-now__figure">Stopped</span>
          <span className="kit-hint">
            no new work{pool.in_use ? `, ${pool.in_use} still running` : ""}
            {pool.refused_last_hour ? ` · ${pool.refused_last_hour} refused this hour` : ""}
          </span>
        </div>
      ) : (
        <>
          <div className="ds-now">
            <span className="ds-now__figure">{pool.in_use}</span>
            <span className="kit-hint">
              of {pool.limit} slots in use
              {pool.name.startsWith("ds:") ? "" : ` on “${pool.name}”`}
            </span>
          </div>
          <Meter
            segments={busy.map((kind) => ({ value: features[kind].in_use, color: KIND_COLORS[kind] }))}
            total={pool.limit}
            label={busy.map((kind) => `${KIND_NAMES[kind]} ${features[kind].in_use}`).join(", ") || "nothing running"}
          />
          {pool.history && (
            <>
              <Sparkline
                values={totalsOf(pool.history)}
                limit={pool.limit}
                color={DATA_INK}
                label={`Slots in use over the last 60 minutes, against a limit of ${pool.limit}`}
              />
              <div className="ds-now__axis kit-hint">
                <span>60 min ago</span>
                <span>{pool.refused_last_hour ? `${pool.refused_last_hour} refused this hour` : ""}</span>
                <span>now</span>
              </div>
            </>
          )}
        </>
      )}
    </Card>
  );
}

RightNow.propTypes = { pool: PropTypes.object }; // eslint-disable-line react/forbid-prop-types
RightNow.defaultProps = { pool: null };

export function AtAGlance({ dataSource, groupNames }) {
  const groups = map(
    dataSource.groups || {},
    (viewOnly, id) => `${groupNames[id] || `group ${id}`}${viewOnly ? " (view only)" : ""}`
  );
  const items = [
    { k: "Type", v: dataSource.type },
    { k: "Groups", v: groups.join(", ") || "none" },
    {
      k: "Queues",
      v: `${dataSource.queue_name || "queries"} · ${dataSource.scheduled_queue_name || "scheduled_queries"}`,
    },
  ];
  if (dataSource.paused) {
    items.unshift({ k: "Paused", v: dataSource.pause_reason || "no reason given" });
  }
  return (
    <Card title="At a glance" data-test="DataSourceGlance">
      <KeyValues items={items} />
    </Card>
  );
}

AtAGlance.propTypes = {
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  groupNames: PropTypes.objectOf(PropTypes.string).isRequired,
};
