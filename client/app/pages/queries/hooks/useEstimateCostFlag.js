import { useCallback, useState } from "react";
import { get } from "lodash";
import localOptions from "@/lib/localOptions";

const KEY = "estimateCostFirst";

function remembered() {
  try {
    return !!localOptions.get(KEY, false);
  } catch (e) {
    return false;
  }
}

/*
  Whether to ask the engine what a query will cost before running it.

  Off unless the person turns it on: an estimate adds a round trip to every
  run, and most runs do not need one. Remembered per browser, like the LIMIT
  box beside it, and offered only where the engine gives an estimate.
*/
export default function useEstimateCostFlag(dataSource) {
  const available = !!get(dataSource, "cost_unit");
  const [checked, setChecked] = useState(remembered);

  const setEstimateFirst = useCallback((state) => {
    setChecked(state);
    try {
      localOptions.set(KEY, state);
    } catch (e) {
      // A browser that will not keep it still has it for this page.
    }
  }, []);

  return [available, available && checked, setEstimateFirst];
}
