import { map, sumBy, toPairs } from "lodash";
import React, { useCallback, useEffect, useState } from "react";
import PropTypes from "prop-types";
import Progress from "antd/lib/progress";
import Tag from "antd/lib/tag";
import { axios } from "@/services/axios";

/*
  "3 of 8 slots in use on Warehouse" -- the answer to the question somebody
  asks while a query waits, which until now only Redis had.

  Refreshed every five seconds while it is on screen: the endpoint reads Redis
  and the data sources' settings, never the warehouse, so watching it costs the
  warehouse nothing.
*/

export const FEATURE_NAMES = {
  interactive: "people",
  scheduled: "scheduled refreshes",
  notebook: "notebooks",
  mcp: "AI clients",
};

export function usePoolOverview(dataSourceId = null, everyMs = 5000) {
  const [pools, setPools] = useState(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    const params = dataSourceId ? { data_source_id: dataSourceId } : {};
    return axios
      .get("api/admin/query_pools", { params })
      .then((data) => {
        setPools(data.pools);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, [dataSourceId]);

  useEffect(() => {
    load();
    const timer = setInterval(load, everyMs);
    return () => clearInterval(timer);
  }, [load, everyMs]);

  return { pools, failed, reload: load };
}

export function describeUse(pool) {
  // Set to 0 by an administrator: nothing new runs. Never "no limit", which
  // is what a limit of 0 used to be read as.
  if (pool.stopped) {
    return pool.in_use ? `Stopped: no new work, ${pool.in_use} still running` : "Stopped: no new work";
  }
  if (!pool.limit) {
    return `${pool.in_use} in use, no limit`;
  }
  return `${pool.in_use} of ${pool.limit} slots in use`;
}

export function PoolUsage({ pool }) {
  const busy = toPairs(pool.features).filter(([, use]) => use.in_use > 0);
  const percent = pool.limit ? Math.min(100, Math.round((100 * pool.in_use) / pool.limit)) : 0;
  return (
    <div className="pool-usage" data-test="PoolUsage">
      <div>
        <strong>{describeUse(pool)}</strong>
        {pool.name.startsWith("ds:") ? null : <span className="text-muted"> · pool “{pool.name}”</span>}
      </div>
      {pool.limit ? (
        <Progress percent={percent} showInfo={false} size="small" status={percent >= 100 ? "exception" : "normal"} />
      ) : null}
      {busy.length > 0 && (
        <div className="m-t-5">
          {map(busy, ([feature, use]) => (
            <Tag key={feature}>
              {FEATURE_NAMES[feature] || feature}: {use.in_use}
              {use.ceiling ? ` of at most ${use.ceiling}` : ""}
            </Tag>
          ))}
        </div>
      )}
    </div>
  );
}

PoolUsage.propTypes = {
  pool: PropTypes.shape({
    name: PropTypes.string.isRequired,
    limit: PropTypes.number,
    stopped: PropTypes.bool,
    in_use: PropTypes.number.isRequired,
    features: PropTypes.object, // eslint-disable-line react/forbid-prop-types
  }).isRequired,
};

/** The pool one data source draws from, live -- for that source's own page. */
export function DataSourcePoolUsage({ dataSourceId }) {
  const { pools, failed } = usePoolOverview(dataSourceId);
  if (failed) {
    return <p className="text-muted">Could not read this source’s query pool.</p>;
  }
  if (!pools || pools.length === 0) {
    return null;
  }
  return (
    <div className="m-t-15">
      <h4>Query pool, now</h4>
      {map(pools, (pool) => (
        <PoolUsage key={pool.name} pool={pool} />
      ))}
      {sumBy(pools, (pool) => pool.data_sources.length) > 1 && (
        <p className="text-muted m-t-5">
          Shared with{" "}
          {map(
            pools[0].data_sources.filter((ds) => ds.id !== Number(dataSourceId)),
            "name"
          ).join(", ")}
          .
        </p>
      )}
    </div>
  );
}

DataSourcePoolUsage.propTypes = {
  dataSourceId: PropTypes.oneOfType([PropTypes.string, PropTypes.number]).isRequired,
};
