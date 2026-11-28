import React, { useCallback } from "react";
import PropTypes from "prop-types";
import Checkbox from "antd/lib/checkbox";
import Tooltip from "@/components/Tooltip";

export default function EstimateCostCheckbox({ checked, onChange }) {
  const handleClick = useCallback(() => onChange(!checked), [checked, onChange]);

  return (
    <Tooltip
      placement="top"
      title="Before running, ask the engine what this query will cost and show it, so you can decide. Adds a few seconds to each run, so it is off unless you turn it on."
    >
      <Checkbox className="query-editor-controls-checkbox" onClick={handleClick} checked={checked}>
        Estimate cost
      </Checkbox>
    </Tooltip>
  );
}

EstimateCostCheckbox.propTypes = {
  checked: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
};
