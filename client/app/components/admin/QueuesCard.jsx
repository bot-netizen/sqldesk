import { map, sumBy } from "lodash";
import React from "react";
import PropTypes from "prop-types";

import { AlignedRow, AlignedRows, Card, Chip, DATA_INK, LabelWithInfo, Meter, Primary } from "@/components/kit";

import "./queues-card.less";

/*
  The job queues, one row each: who takes it, what runs, what waits, and a
  state in a word. Shared by System Status (from the Redis gauges) and RQ
  Status (from its own read of the queues and workers), so the two pages say
  the same thing the same way.

  A row is `{ name, waiting, running, workers }`; `running` and `workers` may
  be null where they have not been read.
*/

const STATE_INFO = (
  <>
    <p>Idle: nothing running or waiting. Working: running, nothing waiting.</p>
    <p>
      Waiting: jobs wait for a worker. Backing up: more wait than there are workers to take them. No worker: nothing
      takes this queue, so whatever is sent there waits for ever.
    </p>
  </>
);

/** A queue's state in a word, from what is counted. */
export function queueState({ waiting, running, workers }) {
  if (workers === 0) {
    return waiting ? { label: "No worker", tone: "critical" } : { label: "No worker", tone: "warning" };
  }
  if (waiting && workers !== null && waiting > workers) {
    return { label: "Backing up", tone: "critical" };
  }
  if (waiting) {
    return { label: "Waiting", tone: "warning" };
  }
  if (running) {
    return { label: "Working", tone: "good" };
  }
  return { label: "Idle", tone: "neutral" };
}

function plural(n, one, many) {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function QueueRow({ queue }) {
  const state = queueState(queue);
  const known = queue.workers !== null;
  return (
    <AlignedRow data-test={`Queue-${queue.name}`}>
      <Primary
        title={<code className="queues-card__name">{queue.name}</code>}
        sub={
          known
            ? queue.workers
              ? `${plural(queue.workers, "worker takes", "workers take")} it`
              : "no worker takes it"
            : null
        }
      />
      <span className="queues-card__cell">
        <span>
          {queue.running === null ? (
            <span className="kit-hint">running: not read yet</span>
          ) : (
            <>
              <strong>{queue.running.toLocaleString()}</strong>
              <span className="kit-hint">
                {known ? ` of ${plural(queue.workers, "worker", "workers")} busy` : " running"}
              </span>
            </>
          )}
        </span>
        <Meter
          thin
          segments={[{ value: queue.running || 0, color: DATA_INK }]}
          total={Math.max(queue.workers || 0, queue.running || 0, 1)}
          label={`${queue.running || 0} running`}
        />
      </span>
      <span
        className={queue.waiting ? `queues-card__waiting queues-card__waiting--${state.tone}` : "queues-card__waiting"}
      >
        <strong>{queue.waiting.toLocaleString()}</strong> <span className="kit-hint">waiting</span>
      </span>
      <span>
        <Chip tone={state.tone}>{state.label}</Chip>
      </span>
    </AlignedRow>
  );
}

QueueRow.propTypes = { queue: PropTypes.object.isRequired }; // eslint-disable-line react/forbid-prop-types

export default function QueuesCard({ queues, workers, className, title, info }) {
  const running = sumBy(queues, (q) => q.running || 0);
  const waiting = sumBy(queues, "waiting");
  const aside = workers
    ? `${plural(workers.total, "worker", "workers")} · ${running.toLocaleString()} running · ${waiting.toLocaleString()} waiting`
    : `${waiting.toLocaleString()} waiting`;
  return (
    <Card
      title={info ? <LabelWithInfo info={info}>{title}</LabelWithInfo> : title}
      aside={aside}
      className={className}
      data-test="SystemStatusQueues"
    >
      {queues.length === 0 ? (
        <span className="kit-hint">No queues reported.</span>
      ) : (
        <AlignedRows
          columns="minmax(0, 1.2fr) minmax(0, 1.6fr) 130px 130px"
          header={[
            "Queue",
            "Running",
            "Waiting",
            <LabelWithInfo key="state" title="A queue's state" info={STATE_INFO}>
              State
            </LabelWithInfo>,
          ]}
        >
          {map(queues, (queue) => (
            <QueueRow key={queue.name} queue={queue} />
          ))}
        </AlignedRows>
      )}
    </Card>
  );
}

QueuesCard.propTypes = {
  queues: PropTypes.arrayOf(PropTypes.object).isRequired, // eslint-disable-line react/forbid-prop-types
  workers: PropTypes.shape({ total: PropTypes.number, busy: PropTypes.number }),
  className: PropTypes.string,
  title: PropTypes.node,
  info: PropTypes.node,
};
QueuesCard.defaultProps = { workers: null, className: null, title: "Queues", info: null };
