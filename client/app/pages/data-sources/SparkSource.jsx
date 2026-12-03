import { map, sortBy } from "lodash";
import React, { useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";

import { Card } from "@/components/kit";
import Group from "@/services/group";
import notification from "@/services/notification";

/*
  The sections of a Spark Connect data source's page
  (plan/mocks/notebooks/SparkSource.dc.html), inside the page every data
  source shares: its header, its section list, its delete card.

  A cluster is notebook compute, never queried, so the sections a warehouse
  has -- queues, the query pool, cost -- are not here, and "who can query" is
  "who can use it".
*/

export const SPARK_TYPE = "spark_connect";

export const SPARK_SECTIONS = [
  { id: "ds-connection", label: "Connection" },
  { id: "ds-files", label: "Files and storage" },
  { id: "ds-access", label: "Who can use it" },
  { id: "ds-danger", label: "Delete this source" },
];

/* "Spark Connect · notebook compute · used by 7 notebooks" */
export function sparkSummary(type, dataSource) {
  const count = dataSource.used_by_notebooks || 0;
  return `${type.name} · notebook compute · used by ${count} ${count === 1 ? "notebook" : "notebooks"}`;
}

/* "30 minutes" in the field; 30 saved. Whole minutes, at least one. */
export function minutesOf(text) {
  const found = /^\s*(\d+)\s*(m|min|mins|minute|minutes)?\s*$/i.exec(String(text === undefined ? "" : text));
  const minutes = found ? parseInt(found[1], 10) : NaN;
  return minutes >= 1 ? minutes : null;
}

export function SparkConnectionCard({ formId, dataSource, onSubmit }) {
  const options = dataSource.options || {};
  const [name, setName] = useState(dataSource.name || "");
  const [url, setUrl] = useState(options.url || "");
  const [token, setToken] = useState(options.token || "");
  const [idle, setIdle] = useState(`${options.idle_minutes || 30} minutes`);
  const [tls, setTls] = useState(options.use_tls !== false);
  const [conf, setConf] = useState(options.spark_conf || "");

  const submit = (event) => {
    event.preventDefault();
    const minutes = minutesOf(idle);
    if (!name.trim()) {
      notification.error("A data source needs a name.");
      return;
    }
    if (!/^sc:\/\//.test(url.trim())) {
      notification.error("The address starts sc://, as in sc://spark-connect:15002.");
      return;
    }
    if (minutes === null) {
      notification.error("Stop an idle session after a whole number of minutes, such as 30.");
      return;
    }
    const values = { name: name.trim(), url: url.trim(), idle_minutes: minutes, use_tls: tls, spark_conf: conf };
    // Sent when there is one, or was: an untouched secret comes back as the
    // server's placeholder and is kept; an emptied one is cleared.
    if (token || options.token) {
      values.token = token;
    }
    onSubmit(
      values,
      (said) => notification.success(said),
      (said) => notification.error(said)
    );
  };

  return (
    <Card
      title="Connection"
      id="ds-connection"
      className="ds-spark"
      aria-label="Connection"
      data-test="SparkConnection"
    >
      <form id={formId} className="ds-spark__form" onSubmit={submit}>
        <div className="ds-field">
          <label htmlFor="ds-spark-name">Name</label>
          <input id="ds-spark-name" value={name} onChange={(e) => setName(e.target.value)} data-test="SparkName" />
        </div>
        <div className="ds-field">
          <label htmlFor="ds-spark-url">Spark Connect address</label>
          <input
            id="ds-spark-url"
            className="ds-field__mono"
            value={url}
            placeholder="sc://spark-connect:15002"
            onChange={(e) => setUrl(e.target.value)}
            data-test="SparkUrl"
          />
          <span className="ds-help" data-test="SparkUrlHelp">
            {"The address of the cluster's Spark Connect server. Start it on the cluster with "}
            <code>start-connect-server.sh</code>
            {"; port 15002 unless you changed it. SQLDesk's interpreter needs a network path to it: the Helm value "}
            <code>notebooks.spark.egress</code>.
          </span>
        </div>
        <div className="ds-spark__pair">
          <div className="ds-field">
            <label htmlFor="ds-spark-token">
              Token <span className="ds-field__aside">(if the server asks for one)</span>
            </label>
            <input
              id="ds-spark-token"
              type="password"
              value={token}
              autoComplete="new-password"
              aria-describedby="ds-spark-token-help"
              onChange={(e) => setToken(e.target.value)}
              data-test="SparkToken"
            />
            <span id="ds-spark-token-help" className="ds-help">
              Stored encrypted, like other data source secrets.
            </span>
          </div>
          <div className="ds-field">
            <label htmlFor="ds-spark-idle">Stop an idle session after</label>
            <input id="ds-spark-idle" value={idle} onChange={(e) => setIdle(e.target.value)} data-test="SparkIdle" />
            <span className="ds-help">{"Frees the cluster's executors. One default, change it here."}</span>
          </div>
        </div>
        <label className="ds-spark__check" data-test="SparkTls">
          <input type="checkbox" checked={tls} onChange={(e) => setTls(e.target.checked)} data-test="SparkTlsBox" />
          Use TLS
        </label>
        <details className="ds-spark__more" open={!!options.spark_conf || undefined} data-test="SparkConf">
          <summary>Spark settings for every session (optional)</summary>
          <div className="ds-field">
            <label htmlFor="ds-spark-conf">One per line</label>
            <textarea
              id="ds-spark-conf"
              value={conf}
              placeholder="spark.sql.session.timeZone=America/Toronto"
              onChange={(e) => setConf(e.target.value)}
            />
          </div>
        </details>
      </form>
    </Card>
  );
}

SparkConnectionCard.propTypes = {
  formId: PropTypes.string.isRequired,
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  onSubmit: PropTypes.func.isRequired,
};

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 8.5L6.5 12L13 4.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/* What Test connection found, check by check. */
export function SparkTestCard({ result }) {
  const checks = result.checks || [];
  const ok = !!result.ok;
  return (
    <Card
      title={ok ? "Connected" : "Not connected"}
      className={cx("ds-spark ds-spark__test", ok ? "is-ok" : "is-failed")}
      aria-label="Test result"
      data-test="SparkTest"
    >
      {checks.length > 0 ? (
        <div className="ds-spark__checks">
          {checks.map((check) => (
            <span
              key={check.text}
              className={cx("ds-spark__checked", { "is-failed": !check.ok })}
              data-test="SparkCheck"
            >
              {check.ok ? <CheckIcon /> : <CrossIcon />}
              {check.text}
            </span>
          ))}
        </div>
      ) : (
        <span className="ds-spark__checked is-failed" data-test="SparkCheck">
          <CrossIcon />
          {result.message || "The test did not finish."}
        </span>
      )}
    </Card>
  );
}

SparkTestCard.propTypes = {
  result: PropTypes.shape({ ok: PropTypes.bool, message: PropTypes.string, checks: PropTypes.array }).isRequired,
};

const STORAGE = [
  { title: "S3 or Ceph", code: "s3a://bucket/path/" },
  { title: "HDFS", code: "hdfs://namenode/path/" },
  { title: "Hive tables", code: 'spark.table("db.events")' },
];

export function SparkFilesCard() {
  return (
    <Card
      title="Files on S3, Ceph and HDFS"
      id="ds-files"
      className="ds-spark"
      aria-label="Files and storage"
      data-test="SparkFiles"
    >
      <p className="ds-spark__lead">
        The cluster reads files itself, with the credentials it already has: an instance role, a Hadoop config, or keys
        in its <code>spark-defaults.conf</code>. SQLDesk never sees or stores storage keys. Anything this cluster can
        read, a notebook using it can read.
      </p>
      <div className="ds-spark__stores">
        {STORAGE.map((one) => (
          <div key={one.title} className="ds-spark__store" data-test="SparkStore">
            <span>{one.title}</span>
            <code>{one.code}</code>
          </div>
        ))}
      </div>
      <span className="ds-help">
        {"Notebooks get these as snippets in the sidebar's Data tab. Test connection does not check storage: " +
          "what the cluster can reach is its own setup."}
      </span>
    </Card>
  );
}

/*
  The groups that may pick this cluster as a notebook's compute, changed
  here rather than on each group's page: for a cluster, this page is where
  somebody comes to ask "who can use it".
*/
export function SparkGroupsCard({ dataSource, groupNames, onChanged }) {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const groups = sortBy(
    map(dataSource.groups || {}, (viewOnly, id) => ({ id, viewOnly, name: groupNames[id] || `Group ${id}` })),
    "name"
  );
  const others = sortBy(
    map(groupNames, (name, id) => ({ id, name })).filter((one) => !(one.id in (dataSource.groups || {}))),
    "name"
  );

  const change = (work, after) => {
    setBusy(true);
    work()
      .then(() => onChanged(after))
      .catch(() => notification.error("That change to who can use it was not saved."))
      .finally(() => setBusy(false));
  };
  const withGroups = (next) => ({ ...dataSource, groups: next });

  return (
    <Card
      title="Who can use it"
      id="ds-access"
      className="ds-spark"
      aria-label="Who can use it"
      data-test="SparkGroups"
    >
      <span className="ds-help">
        {'Same groups as any data source. "Use" lets a notebook pick this cluster as its compute.'}
      </span>
      <div>
        {groups.map((group) => (
          <div className="ds-spark__group" key={group.id} data-test="SparkGroup">
            <span>{group.name}</span>
            <select
              aria-label={`${group.name} access`}
              data-test="SparkAccess"
              value={group.viewOnly ? "view" : "use"}
              disabled={busy}
              onChange={(e) => {
                const viewOnly = e.target.value === "view";
                change(
                  () => Group.updateDataSource({ id: group.id, dataSourceId: dataSource.id }, { view_only: viewOnly }),
                  withGroups({ ...dataSource.groups, [group.id]: viewOnly })
                );
              }}
            >
              <option value="use">Use</option>
              <option value="view">See only</option>
            </select>
            <button
              type="button"
              className="ds-spark__remove"
              data-test="SparkRemove"
              aria-label={`Remove ${group.name}`}
              disabled={busy}
              onClick={() => {
                const next = { ...dataSource.groups };
                delete next[group.id];
                change(() => Group.removeDataSource({ id: group.id, dataSourceId: dataSource.id }), withGroups(next));
              }}
            >
              ×
            </button>
          </div>
        ))}
        <div className="ds-spark__group ds-spark__group--add">
          {adding && others.length > 0 ? (
            <select
              aria-label="Group to add"
              defaultValue=""
              disabled={busy}
              onChange={(e) => {
                const id = e.target.value;
                setAdding(false);
                change(
                  () => Group.addDataSource({ id }, { data_source_id: dataSource.id }),
                  withGroups({ ...dataSource.groups, [id]: false })
                );
              }}
            >
              <option value="" disabled>
                Choose a group
              </option>
              {others.map((one) => (
                <option key={one.id} value={one.id}>
                  {one.name}
                </option>
              ))}
            </select>
          ) : (
            <button
              type="button"
              className="ds-spark__add"
              disabled={busy || others.length === 0}
              onClick={() => setAdding(true)}
              data-test="SparkAddGroup"
            >
              + Add a group
            </button>
          )}
        </div>
      </div>
    </Card>
  );
}

SparkGroupsCard.propTypes = {
  dataSource: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
  groupNames: PropTypes.objectOf(PropTypes.string).isRequired,
  onChanged: PropTypes.func.isRequired,
};
