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

  Offered only on data sources where an administrator turned it on (the
  server says so as `estimate_cost`, and never for an engine with no
  estimate) -- off on every source until then. Where it is offered, still off
  until the person ticks it: an estimate adds a round trip to the run. The
  tick is remembered per browser, like the LIMIT box beside it.
*/
export default function useEstimateCostFlag(dataSource) {
  const available = !!get(dataSource, "estimate_cost");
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
