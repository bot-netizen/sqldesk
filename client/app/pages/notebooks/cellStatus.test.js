import {
  FAILED,
  NOT_RUN,
  RAN,
  RUNNING,
  STALE,
  TEXT,
  cellMeta,
  cellNotice,
  cellState,
  clock,
  outlineWhen,
  rowsLabel,
  seconds,
  since,
  sinceShort,
  stopwatch,
  textHeading,
  waitingOn,
} from "./cellStatus";

// Local times, so the clock reads the same in the suite's own time zone.
const NOW = new Date(2026, 11, 2, 9, 15).getTime();
const AT_0912 = new Date(2026, 11, 2, 9, 12).toISOString();

function aCell(extras = {}) {
  return {
    id: 1,
    name: "orders",
    kind: "sql",
    position: 0,
    last_run_at: null,
    last_run: null,
    stale_because_of: [],
    reads: [],
    ...extras,
  };
}

describe("the one state a cell is in", () => {
  it("is text for a text cell, which never runs", () => {
    expect(cellState(aCell({ kind: "text", name: null }))).toBe(TEXT);
  });

  it("is running while this page runs it, whatever it did last", () => {
    const failed = aCell({ last_run_at: AT_0912, last_run: { state: "failed" } });
    expect(cellState(failed, { running: 1 })).toBe(RUNNING);
  });

  it("is running when the server says so, as when a schedule started it", () => {
    expect(cellState(aCell({ last_run: { state: "running" } }))).toBe(RUNNING);
  });

  it("is failed when its last run failed, even with an older good result on screen", () => {
    expect(cellState(aCell({ last_run_at: AT_0912, last_run: { state: "failed" } }))).toBe(FAILED);
  });

  it("has not run when there is no result", () => {
    expect(cellState(aCell())).toBe(NOT_RUN);
  });

  it("is out of date when something it reads ran after it", () => {
    expect(cellState(aCell({ last_run_at: AT_0912, stale_because_of: ["by_region"] }))).toBe(STALE);
  });

  it("ran, otherwise", () => {
    expect(cellState(aCell({ last_run_at: AT_0912, last_run: { state: "ok" } }))).toBe(RAN);
  });
});

describe("times and counts, in the page's words", () => {
  it("says how long ago, short enough for the outline", () => {
    expect(sinceShort(NOW - 20 * 1000, NOW)).toBe("now");
    expect(sinceShort(NOW - 3 * 60 * 1000, NOW)).toBe("3 min");
    expect(sinceShort(NOW - 2 * 3600 * 1000, NOW)).toBe("2 h");
    expect(sinceShort(NOW - 4 * 86400 * 1000, NOW)).toBe("4 d");
    expect(sinceShort(null, NOW)).toBeNull();
  });

  it("never says a time in the future, when the clocks disagree", () => {
    expect(sinceShort(NOW + 60 * 1000, NOW)).toBe("now");
  });

  it("adds 'ago' for the header", () => {
    expect(since(NOW - 3 * 60 * 1000, NOW)).toBe("3 min ago");
    expect(since(NOW, NOW)).toBe("just now");
  });

  it("gives the clock time zero padded", () => {
    expect(clock(new Date(2026, 11, 2, 9, 5))).toBe("09:05");
    expect(clock("not a date")).toBeNull();
  });

  it("gives a runtime in tenths only while the tenths matter", () => {
    expect(seconds(0.43)).toBe("0.4 s");
    expect(seconds(12.4)).toBe("12 s");
    expect(seconds(125)).toBe("2 min 5 s");
    expect(seconds(null)).toBeNull();
  });

  it("counts a running cell like a stopwatch", () => {
    expect(stopwatch(14 * 1000)).toBe("0:14");
    expect(stopwatch((60 * 60 + 2 * 60 + 3) * 1000)).toBe("1:02:03");
    expect(stopwatch(-500)).toBe("0:00");
  });

  it("writes row counts the way a reader expects, singular where it should be", () => {
    expect(rowsLabel(1204)).toBe("1,204 rows");
    expect(rowsLabel(1)).toBe("1 row");
  });
});

describe("the line at the right of a cell's header", () => {
  const ran = { state: "ok", rows: 1204, runtime: 1.8 };

  it("gives a SQL cell its rows, how long it took and when", () => {
    const cell = aCell({ last_run_at: NOW - 3 * 60 * 1000, last_run: ran });
    expect(cellMeta(cell, RAN, NOW)).toBe("1,204 rows · 1.8 s · 3 min ago");
  });

  it("says a Python cell succeeded, since its rows are not the point", () => {
    const cell = aCell({ kind: "python", last_run_at: NOW - 3 * 60 * 1000, last_run: { state: "ok", runtime: 0.4 } });
    expect(cellMeta(cell, RAN, NOW)).toBe("Succeeded in 0.4 s · 3 min ago");
  });

  it("gives an out of date cell the clock time its rows are from", () => {
    const cell = aCell({ last_run_at: AT_0912, last_run: { state: "ok", rows: 12 }, stale_because_of: ["by_region"] });
    expect(cellMeta(cell, STALE, NOW)).toBe("12 rows · ran at 09:12");
  });

  it("says how long a failed run went on", () => {
    expect(cellMeta(aCell({ last_run: { state: "failed", runtime: 3 } }), FAILED, NOW)).toBe("Failed after 3.0 s");
  });

  it("says a cell has not run yet", () => {
    expect(cellMeta(aCell(), NOT_RUN, NOW)).toBe("Not run yet");
  });

  it("leaves out what it does not know, rather than printing a blank", () => {
    const cell = aCell({ last_run_at: NOW - 3 * 60 * 1000 });
    expect(cellMeta(cell, RAN, NOW)).toBe("3 min ago");
  });
});

describe("the outline", () => {
  it("says when, or what is wrong, in a word or two", () => {
    const cell = aCell({ last_run_at: NOW - 3 * 60 * 1000 });
    expect(outlineWhen(cell, RAN, NOW)).toBe("3 min");
    expect(outlineWhen(cell, STALE, NOW)).toBe("out of date");
    expect(outlineWhen(cell, NOT_RUN, NOW)).toBe("not run");
    expect(outlineWhen(cell, FAILED, NOW)).toBe("failed");
    expect(outlineWhen(cell, RUNNING, NOW)).toBe("running");
  });

  it("lists a text cell by its first heading, without the Markdown", () => {
    expect(textHeading("Some intro\n## Weekly revenue by **region**\nmore")).toBe("Weekly revenue by region");
  });

  it("falls back to the first line when there is no heading", () => {
    expect(textHeading("\n  Notes for Monday\nmore")).toBe("Notes for Monday");
    expect(textHeading("")).toBe("");
  });
});

describe("the notice under a cell", () => {
  const orders = aCell({ id: 1, name: "orders", position: 0, last_run_at: AT_0912 });
  const byRegion = aCell({ id: 2, name: "by_region", kind: "python", position: 1 });

  it("says why an out of date cell's rows are old, and from when", () => {
    const weekly = aCell({
      id: 3,
      name: "weekly",
      position: 2,
      last_run_at: AT_0912,
      last_run: { state: "ok", rows: 12 },
      stale_because_of: ["by_region"],
    });
    expect(cellNotice(weekly, STALE, [])).toBe("by_region ran after this did, so the 12 rows below are from 09:12.");
  });

  it("says 'have run' when more than one moved on", () => {
    const weekly = aCell({ last_run_at: AT_0912, stale_because_of: ["orders", "by_region"] });
    expect(cellNotice(weekly, STALE, [])).toBe(
      "orders, by_region have run after this did, so the rows below are from 09:12."
    );
  });

  it("names what a cell that has not run reads", () => {
    const top = aCell({ id: 4, name: "top_regions", position: 3, reads: ["by_region"] });
    const ranByRegion = { ...byRegion, last_run_at: AT_0912 };
    expect(cellNotice(top, NOT_RUN, [orders, ranByRegion, top])).toBe(
      "Reads by_region. Nothing to show until it runs."
    );
  });

  it("says when what it reads has not run either", () => {
    const top = aCell({ id: 4, name: "top_regions", position: 3, reads: ["by_region"] });
    expect(cellNotice(top, NOT_RUN, [orders, byRegion, top])).toBe("Reads by_region, which has not run either.");
  });

  it("names only the ones still waiting, when some have run", () => {
    const top = aCell({ id: 4, name: "top_regions", position: 3, reads: ["orders", "by_region"] });
    expect(cellNotice(top, NOT_RUN, [orders, byRegion, top])).toBe(
      "Reads orders, by_region. by_region has not run either."
    );
  });

  it("says nothing for a cell that reads nothing, or that ran", () => {
    expect(cellNotice(aCell(), NOT_RUN, [])).toBeNull();
    expect(cellNotice(orders, RAN, [])).toBeNull();
  });

  it("waits only on code cells above it that it reads", () => {
    const below = aCell({ id: 9, name: "later", position: 9 });
    const top = aCell({ id: 4, name: "top_regions", position: 3, reads: ["by_region", "later"] });
    expect(waitingOn(top, [orders, byRegion, below, top]).map((one) => one.name)).toEqual(["by_region"]);
  });
});
