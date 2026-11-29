import { useCallback, useEffect, useRef, useState } from "react";
import { axios } from "@/services/axios";

/*
  The query pools as they are now and over the last hour, for Admin -> Query
  Pools and a data source's own page.

  Refreshed every five seconds while it is on screen: the endpoint reads Redis
  and the data sources' settings, never the warehouse, so watching it costs the
  warehouse nothing. Given a data source, it reads only that source's pool.
*/
export function usePoolOverview(dataSourceId = null, everyMs = 5000) {
  const [pools, setPools] = useState(null);
  const [failed, setFailed] = useState(false);
  // A reply that lands after the page has gone is dropped, not set.
  const live = useRef(true);

  const load = useCallback(() => {
    const params = dataSourceId ? { data_source_id: dataSourceId } : {};
    return axios
      .get("api/admin/query_pools", { params })
      .then((data) => {
        if (live.current) {
          setPools(data.pools);
          setFailed(false);
        }
      })
      .catch(() => live.current && setFailed(true));
  }, [dataSourceId]);

  useEffect(() => {
    live.current = true;
    load();
    const timer = setInterval(load, everyMs);
    return () => {
      live.current = false;
      clearInterval(timer);
    };
  }, [load, everyMs]);

  return { pools, failed, reload: load };
}
