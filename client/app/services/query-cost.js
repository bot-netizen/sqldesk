import { axios } from "@/services/axios";

/*
  What a query would cost, before it runs -- only when somebody asks.

  The editor's "Estimate cost" box calls this before running and shows the
  answer; nothing calls it on an ordinary run, because an estimate is a round
  trip to a worker and to the warehouse that most runs do not need.

  The same text, parameters and LIMIT the run would send, so the figure is
  for the query that would actually run.
*/
export function estimateQueryCost(query, selectedText) {
  return axios.post("api/query_results/estimate", {
    data_source_id: query.data_source_id,
    query: selectedText || query.query,
    parameters: query.getParameters().getExecutionValues({ joinListValues: true }),
    apply_auto_limit: query.getAutoLimit(),
  });
}

/**
 * "4.2 TB scanned, reading about 1,500,000 rows" -- the engine's figure in
 * words. Rows read where the engine says, because a `count(*)` over a big
 * table reads no column data and returns one row, and either alone would
 * make it look free.
 */
export function describeEstimate(estimate) {
  if (!estimate) {
    return null;
  }
  if (estimate.rows_read) {
    return `${estimate.described}, reading about ${rowsOf(estimate.rows_read)}`;
  }
  const rows = estimate.rows ? `, returning about ${rowsOf(estimate.rows)}` : "";
  return `${estimate.described}${rows}`;
}

function rowsOf(count) {
  const n = Number(count);
  return `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;
}
