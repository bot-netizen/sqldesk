import { isFinite } from "lodash";
import { prettySize } from "@/lib/utils";

/*
  What a query used once it ran, in words -- from the account the engine
  returned with the result (`metadata.usage`, Trino's) or the bytes it says it
  scanned (`metadata.data_scanned`: BigQuery, Athena and others), and what that
  cost at the data source's prices (`metadata.price`) where an administrator
  set them. See sqldesk/usage.py.
*/

function aNumber(value) {
  return isFinite(value) && value >= 0;
}

export function cpuTime(ms) {
  if (!aNumber(ms)) {
    return null;
  }
  const seconds = ms / 1000;
  if (seconds < 1) {
    return `${Math.round(ms)} ms`;
  }
  if (seconds < 60) {
    return `${seconds.toFixed(1)} s`;
  }
  const minutes = Math.floor(Math.round(seconds) / 60);
  if (minutes < 60) {
    return `${minutes} m ${Math.round(seconds) % 60} s`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
}

export function size(bytes) {
  if (!aNumber(bytes)) {
    return null;
  }
  return bytes === 0 ? "0 bytes" : prettySize(bytes);
}

/** "$0.08", or "less than $0.01" -- a small cost is not rounded to nothing. */
export function money(price) {
  if (!price || !aNumber(price.amount)) {
    return null;
  }
  // "$0.08" but "CAD 0.08": a code is a word, a symbol is not.
  const given = (price.currency || "$").trim();
  const currency = /[A-Za-z]$/.test(given) ? `${given} ` : given;
  if (price.amount > 0 && price.amount < 0.01) {
    return `less than ${currency}0.01`;
  }
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return `${currency}${price.amount.toLocaleString(undefined, digits)}`;
}

/**
 * `{ cpu, read, price, details }` for the result footer, or null when the
 * engine kept no account. `details` are the lines of its tooltip.
 */
export function describeUsage(metadata) {
  const usage = (metadata && metadata.usage) || {};
  const scanned = aNumber(usage.bytes_read) ? usage.bytes_read : metadata && metadata.data_scanned;
  // Rows with no bytes: a connector that generates its data (Trino's tpch),
  // where "0 bytes" would read as free.
  const rowsOnly = scanned === 0 && aNumber(usage.rows_read) && usage.rows_read > 0;
  const found = {
    cpu: cpuTime(usage.cpu_ms),
    read: rowsOnly ? `${Number(usage.rows_read).toLocaleString()} rows` : size(scanned),
    price: money(metadata && metadata.price),
    details: [],
  };
  if (!found.cpu && !found.read && !found.price) {
    return null;
  }
  const say = (label, value) => value && found.details.push(`${label}: ${value}`);
  say("CPU time across the cluster", found.cpu);
  say("Read", found.read);
  if (aNumber(usage.rows_read) && !rowsOnly) {
    say("Rows read", Number(usage.rows_read).toLocaleString());
  }
  if (aNumber(usage.physical_bytes) && usage.physical_bytes !== usage.bytes_read) {
    say("From storage", size(usage.physical_bytes));
  }
  say("Peak memory", size(usage.peak_memory_bytes));
  if (aNumber(usage.spilled_bytes) && usage.spilled_bytes > 0) {
    say("Spilled to disk", size(usage.spilled_bytes));
  }
  say("Queued", aNumber(usage.queued_ms) ? cpuTime(usage.queued_ms) : null);
  say("Ran for", aNumber(usage.elapsed_ms) ? cpuTime(usage.elapsed_ms) : null);
  if (aNumber(usage.nodes)) {
    say("Nodes", String(usage.nodes));
  }
  // "≈ $0.08", but never "≈ less than $0.01".
  found.approximate = !!found.price && !found.price.startsWith("less");
  if (found.price) {
    const amount = found.approximate ? `About ${found.price}` : `L${found.price.slice(1)}`;
    found.details.push(`${amount} at the prices set on this data source`);
  }
  if (usage.complete === false) {
    found.details.push("Until the rest was cancelled: the result was cut short.");
  }
  if (usage.engine_query_id) {
    say(`${usage.engine === "trino" ? "Trino" : "Engine"} query`, usage.engine_query_id);
  }
  return found;
}
