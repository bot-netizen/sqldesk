import React from "react";
import Modal from "antd/lib/modal";
import { describeEstimate } from "@/services/query-cost";

/*
  The engine's estimate, and the choice: run it or not.

  Shown only when the person asked for it with the "Estimate cost" box. With
  no estimate to show -- an engine that had none for this query, or a worker
  that took too long -- it says so and still offers the run: the box asks to
  see the cost, not to be stopped from running.
*/
export default function confirmQueryCost({ dataSourceName, answer, onRun }) {
  const estimate = answer && answer.estimate;
  const reason = answer && answer.reason;
  Modal.confirm({
    title: estimate ? "Run this query?" : "No estimate for this query",
    content: estimate ? (
      <div data-test="QueryCostEstimate">
        <p>
          {dataSourceName} estimates <strong>{describeEstimate(estimate)}</strong>.
        </p>
        {estimate.priced && (
          <p data-test="QueryCostPrice">
            At this data source&apos;s price, that is{" "}
            <strong>{estimate.priced.startsWith("less") ? estimate.priced : `about ${estimate.priced}`}</strong>.
          </p>
        )}
        <p className="text-muted m-b-0">The engine&apos;s own planner says so, before anything runs.</p>
      </div>
    ) : (
      <p data-test="QueryCostEstimate">{reason || "The engine gave no estimate."} Run it anyway?</p>
    ),
    okText: "Run it",
    cancelText: "Don't run",
    onOk: onRun,
  });
}
