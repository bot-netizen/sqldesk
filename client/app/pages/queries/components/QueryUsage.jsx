import React from "react";
import PropTypes from "prop-types";
import Tooltip from "@/components/Tooltip";
import { describeUsage } from "@/services/query-usage";

/*
  What the last run used and, where a price is set on the data source, what
  it cost -- beside the row count and runtime, from the engine's own account.
  Nothing at all for an engine that keeps none.
*/
export default function QueryUsage({ metadata }) {
  const used = describeUsage(metadata);
  if (!used) {
    return null;
  }
  return (
    <Tooltip
      overlayStyle={{ maxWidth: 420 }}
      title={
        <div className="query-usage-details">
          {used.details.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
      }
    >
      <span className="query-usage" data-test="QueryUsage">
        {used.cpu && (
          <span className="m-l-5">
            CPU <strong>{used.cpu}</strong>
          </span>
        )}
        {used.read && (
          <span className="m-l-5 hidden-xs">
            Read <strong>{used.read}</strong>
          </span>
        )}
        {used.price && (
          <span className="m-l-5">
            {used.approximate && <>&asymp; </>}
            <strong>{used.price}</strong>
          </span>
        )}
      </span>
    </Tooltip>
  );
}

QueryUsage.propTypes = {
  metadata: PropTypes.object, // eslint-disable-line react/forbid-prop-types
};

QueryUsage.defaultProps = {
  metadata: {},
};
