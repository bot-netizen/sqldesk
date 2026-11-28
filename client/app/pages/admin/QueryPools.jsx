import { map } from "lodash";
import React from "react";
import Table from "antd/lib/table";
import Tag from "antd/lib/tag";

import Layout from "@/components/admin/Layout";
import Link from "@/components/Link";
import { FEATURE_NAMES, PoolUsage, usePoolOverview } from "@/components/data-sources/PoolUsage";

/*
  Admin → Query Pools: what each warehouse allows at once, and who has it now.

  A pool is the cap on a resource rather than on the workers: two data sources
  on one warehouse can share one, and a heavy query may take more than one
  slot when it was estimated (see the data source's "One pool slot per").
  This is where "my query is waiting" gets its answer.
*/

const holderColumns = [
  { title: "Who", dataIndex: "owner", render: (owner) => owner || <span className="text-muted">unknown</span> },
  { title: "For", dataIndex: "feature", render: (feature) => FEATURE_NAMES[feature] || feature },
  { title: "Slots", dataIndex: "weight", align: "right" },
  { title: "Job", dataIndex: "holder", render: (holder) => <code>{holder}</code> },
];

function PoolCard({ pool }) {
  return (
    <div className="bg-white p-15 m-b-15" data-test={`QueryPool-${pool.name}`}>
      <h4 className="m-t-0">
        {map(pool.data_sources, (ds, i) => (
          <span key={ds.id}>
            {i > 0 && ", "}
            <Link href={`data_sources/${ds.id}`}>{ds.name}</Link>
            {ds.paused && (
              <Tag color="orange" className="m-l-5">
                paused
              </Tag>
            )}
          </span>
        ))}
      </h4>
      <PoolUsage pool={pool} />
      {pool.holders.length > 0 && (
        <Table
          className="m-t-10"
          size="small"
          rowKey="holder"
          pagination={false}
          columns={holderColumns}
          dataSource={pool.holders}
        />
      )}
    </div>
  );
}

export default function QueryPools() {
  const { pools, failed } = usePoolOverview();
  return (
    <Layout activeTab="query_pools">
      {failed && <p className="text-muted">Could not read the query pools.</p>}
      {pools && pools.length === 0 && <p className="text-muted">No data sources yet.</p>}
      {map(pools, (pool) => (
        <PoolCard key={pool.name} pool={pool} />
      ))}
    </Layout>
  );
}
