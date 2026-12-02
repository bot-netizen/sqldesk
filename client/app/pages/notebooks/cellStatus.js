/*
  What a cell's state is, in the words the page uses for it.

  One place, because the same state is said in four: the dot in the outline,
  the line at the right of the cell's header, the notice under its code and
  the notebook's summary. Worked out separately they drifted -- a cell the
  header called out of date was "ran" in the outline.

  Every sentence that carries live values is built as one string. The page is
  checked against its mock with the live words swapped for the mock's, which
  works text node for text node, and JSX splits `{a} of {b}` into five.
*/

export const TEXT = "text";
export const RUNNING = "running";
export const FAILED = "failed";
export const STALE = "stale";
export const RAN = "ran";
export const NOT_RUN = "notrun";

export function isText(cell) {
  return cell.kind === "text";
}

export function lastRun(cell) {
  return cell.last_run || null;
}

/*
  The one state a cell is in, most pressing first: a cell that is running is
  running whatever it last did, and one whose last run failed is failed even
  if the result on screen is an older, good one.
*/
export function cellState(cell, { running = null } = {}) {
  if (isText(cell)) {
    return TEXT;
  }
  const last = lastRun(cell);
  if (running === cell.id || (last && last.state === "running")) {
    return RUNNING;
  }
  if (last && last.state === "failed") {
    return FAILED;
  }
  if (!cell.last_run_at) {
    return NOT_RUN;
  }
  if ((cell.stale_because_of || []).length > 0) {
    return STALE;
  }
  return RAN;
}

function toDate(value) {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/*
  How long ago, short: "3 min", "2 h", "4 d". The outline has room for that
  and no more; the header adds "ago".
*/
export function sinceShort(value, now = Date.now()) {
  const date = toDate(value);
  if (!date) {
    return null;
  }
  const seconds = Math.max(0, (now - date.getTime()) / 1000);
  if (seconds < 60) {
    return "now";
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} h`;
  }
  return `${Math.floor(hours / 24)} d`;
}

export function since(value, now = Date.now()) {
  const short = sinceShort(value, now);
  if (short === null) {
    return null;
  }
  return short === "now" ? "just now" : `${short} ago`;
}

/* "09:12": when a result that is now out of date was made. */
export function clock(value) {
  const date = toDate(value);
  if (!date) {
    return null;
  }
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* A run's length: "0.4 s", "12 s", "2 min 5 s". */
export function seconds(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1)} s`;
  }
  if (value < 60) {
    return `${Math.round(value)} s`;
  }
  const minutes = Math.floor(value / 60);
  return `${minutes} min ${Math.round(value - minutes * 60)} s`;
}

/* "0:14", "1:02:09": a clock that is still going. */
export function stopwatch(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function rowsLabel(n) {
  return `${Number(n).toLocaleString("en-US")} ${n === 1 ? "row" : "rows"}`;
}

/*
  The line at the right of a cell's header, for every state but running
  (which has its own, with a clock and a Stop button).
*/
export function cellMeta(cell, state, now = Date.now()) {
  const last = lastRun(cell) || {};
  const sql = cell.kind === "sql";
  const rows = last.rows !== null && last.rows !== undefined ? rowsLabel(last.rows) : null;
  const took = seconds(last.runtime);
  if (state === NOT_RUN) {
    return "Not run yet";
  }
  if (state === FAILED) {
    return took ? `Failed after ${took}` : "Failed";
  }
  if (state === STALE) {
    const at = clock(cell.last_run_at);
    return sql && rows ? `${rows} · ran at ${at}` : `Ran at ${at}`;
  }
  const ago = since(cell.last_run_at, now);
  if (sql) {
    return [rows, took, ago].filter(Boolean).join(" · ");
  }
  return [took ? `Succeeded in ${took}` : "Succeeded", ago].filter(Boolean).join(" · ");
}

/* The outline's few characters on the right of a name. */
export function outlineWhen(cell, state, now = Date.now()) {
  if (state === RUNNING) {
    return "running";
  }
  if (state === FAILED) {
    return "failed";
  }
  if (state === STALE) {
    return "out of date";
  }
  if (state === NOT_RUN) {
    return "not run";
  }
  return sinceShort(cell.last_run_at, now);
}

/*
  The first heading of a text cell, or its first line: what the outline
  lists it as.
*/
export function textHeading(source) {
  const lines = (source || "").split("\n").map((line) => line.trim());
  const heading = lines.find((line) => /^#{1,6}\s+\S/.test(line));
  const first = heading || lines.find(Boolean) || "";
  return first.replace(/^#{1,6}\s+/, "").replace(/[*_`]/g, "");
}

/*
  The cells above `cell` that it reads and that have no result, in order.
  What "Run up to here" has to run first, and what the waiting notice names.
*/
export function waitingOn(cell, cells) {
  const reads = cell.reads || [];
  return cells.filter(
    (one) => one.position < cell.position && reads.includes(one.name) && !one.last_run_at && !isText(one)
  );
}

/*
  The sentence under a cell that is out of date or has nothing to show yet.
  Null when there is nothing to say.
*/
export function cellNotice(cell, state, cells) {
  if (state === STALE) {
    const because = cell.stale_because_of || [];
    const names = because.join(", ");
    const verb = because.length === 1 ? "ran" : "have run";
    const rows = (lastRun(cell) || {}).rows;
    const what = rows !== null && rows !== undefined ? `the ${rowsLabel(rows)} below are` : "the rows below are";
    return `${names} ${verb} after this did, so ${what} from ${clock(cell.last_run_at)}.`;
  }
  if (state === NOT_RUN) {
    const reads = cell.reads || [];
    if (!reads.length) {
      return null;
    }
    const waiting = waitingOn(cell, cells);
    if (waiting.length) {
      const verb = waiting.length === 1 ? "has" : "have";
      if (waiting.length === reads.length) {
        return `Reads ${reads.join(", ")}, which ${verb} not run either.`;
      }
      const names = waiting.map((one) => one.name).join(", ");
      return `Reads ${reads.join(", ")}. ${names} ${verb} not run either.`;
    }
    return `Reads ${reads.join(", ")}. Nothing to show until it runs.`;
  }
  return null;
}
