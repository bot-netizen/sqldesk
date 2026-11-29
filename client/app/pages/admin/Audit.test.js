import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import moment from "moment";

/*
  The audit page's own decisions, as opposed to the numbers the server
  worked out: how a count reads, how the deleted rows are folded into one,
  which days the chart draws, and the four figures across the top.
*/
jest.mock("@/services/recordEvent", () => jest.fn());

const mockGet = jest.fn();
jest.mock("@/services/axios", () => ({ axios: { get: (...args) => mockGet(...args) } }));

// eslint-disable-next-line import/first
import Audit, { LIST_LIMIT, auditStats, count, dataSourceRows, everyDay, queryRows, ticks } from "./Audit";

const AUDIT = {
  window_days: 30,
  executions: 95,
  cache_hit_ratio: 30 / 95,
  from_cache: 30,
  top_users: [
    { id: 1, name: "Dev", executions: 89 },
    { id: 2, name: "test.user", executions: 6 },
  ],
  top_data_sources: [
    { id: 3, name: "Trino (dw test)", executions: 35 },
    { id: 9, name: "deleted", executions: 5 },
    { id: 4, name: "Demo data", executions: 24 },
    { id: 11, name: "deleted", executions: 2 },
  ],
  top_queries: [
    { id: null, name: "ad-hoc", executions: 47 },
    { id: null, name: "notebook cell", executions: 11 },
    { id: 7, name: "Revenue by day", executions: 7 },
    { id: 70, name: "deleted", executions: 4 },
    { id: 71, name: "deleted", executions: 2 },
  ],
  per_day: [],
};

describe("a count somebody reads", () => {
  it("groups the digits", () => {
    expect(count(4200000)).toBe("4,200,000");
  });

  it("is zero rather than blank when nothing ran", () => {
    expect(count(0)).toBe("0");
    expect(count(null)).toBe("0");
    expect(count(undefined)).toBe("0");
  });
});

describe("deleted rows", () => {
  it("fold into one data source row with their total, at the end", () => {
    const rows = dataSourceRows(AUDIT.top_data_sources);

    expect(rows.map((row) => row.name)).toEqual(["Trino (dw test)", "Demo data", "Deleted data sources (2)"]);
    expect(rows[2]).toEqual({ id: null, name: "Deleted data sources (2)", executions: 7, deleted: true });
  });

  it("say 'A deleted data source' when there is one", () => {
    const rows = dataSourceRows([{ id: 9, name: "deleted", executions: 5 }]);

    expect(rows).toEqual([{ id: null, name: "A deleted data source", executions: 5, deleted: true }]);
  });

  it("fold into one query row, and the editor and notebooks are named as themselves", () => {
    const rows = queryRows(AUDIT.top_queries);

    expect(rows.map((row) => row.name)).toEqual([
      "Ad-hoc, in the editor",
      "Notebook cells",
      "Revenue by day",
      "Deleted queries (2)",
    ]);
    expect(rows[3].executions).toBe(6);
  });

  it("leave a list with nothing deleted as it was", () => {
    const rows = [{ id: 3, name: "Trino", executions: 1 }];

    expect(dataSourceRows(rows)).toEqual(rows);
    expect(dataSourceRows(null)).toEqual([]);
  });
});

describe("the days the chart draws", () => {
  const now = moment.utc("2026-11-29T15:00:00Z");

  it("are every day in the window, with the quiet ones as zero", () => {
    const days = everyDay(
      [
        ["2026-11-27", 4],
        ["2026-11-29", 2],
      ],
      7,
      now
    );

    expect(days).toHaveLength(8);
    expect(days[0]).toEqual(["2026-11-22", 0]);
    expect(days.slice(-3)).toEqual([
      ["2026-11-27", 4],
      ["2026-11-28", 0],
      ["2026-11-29", 2],
    ]);
  });

  it("are labelled at the ends and evenly between, never two side by side", () => {
    const week = ticks(everyDay([], 7, now)).map((tick) => tick.at);
    const month = ticks(everyDay([], 30, now)).map((tick) => tick.at);

    expect(week).toEqual([0, 2, 4, 7]);
    expect(month).toEqual([0, 8, 16, 24, 30]);
    expect(ticks(everyDay([], 30, now))[0].text).toBe("30 Oct");
  });

  it("keep a day the server sent from outside the window rather than dropping it", () => {
    const days = everyDay([["2026-11-20", 3]], 7, now);

    expect(days[0]).toEqual(["2026-11-20", 3]);
    expect(days[days.length - 1][0]).toBe("2026-11-29");
  });
});

describe("the four figures", () => {
  it("are worked out from the lists the page shows", () => {
    const stats = auditStats(AUDIT, AUDIT.top_users, dataSourceRows(AUDIT.top_data_sources));

    expect(stats.map((stat) => stat.label)).toEqual([
      "Executions",
      "Served from cache",
      "People",
      "Busiest data source",
    ]);
    expect(stats[1].value).toBe("32%");
    expect(stats[1].note).toBe("30 of 95");
    expect(stats[2].value).toBe("2");
    expect(stats[2].note).toBe("Dev ran 89");
    expect(stats[3].note).toBe("35 executions");
  });

  it("say nothing rather than 0% when nothing ran", () => {
    const stats = auditStats({ executions: 0, cache_hit_ratio: null, from_cache: 0 }, [], []);

    expect(stats[1].value).toBe("—");
    expect(stats[2].value).toBe("0");
    expect(stats[3].value).toBe("—");
  });

  it("say 'at least' when the people list is full", () => {
    const full = Array.from({ length: LIST_LIMIT }, (_, i) => ({ id: i + 1, name: `p${i}`, executions: 1 }));

    expect(auditStats(AUDIT, full, [])[2].value).toBe(`${LIST_LIMIT}+`);
  });
});

describe("the audit page", () => {
  async function render(audit) {
    mockGet.mockResolvedValue(audit);
    let page;
    await act(async () => {
      page = mount(<Audit />);
    });
    page.update();
    return page;
  }

  it("shows one greyed, unlinked row for what was deleted, and links the rest", async () => {
    const page = await render(AUDIT);
    const sources = page.find('[data-test="AuditByDataSource"]').hostNodes();
    const gone = sources.find('[data-test="AuditDeletedRow"]').hostNodes();

    expect(gone).toHaveLength(1);
    expect(gone.text()).toContain("Deleted data sources (2)");
    expect(gone.text()).toContain("7");
    expect(gone.find("a")).toHaveLength(0);
    expect(gone.hasClass("audit-rank__gone")).toBe(true);

    const links = sources.find("a").map((a) => a.prop("href"));
    expect(links).toEqual(["data_sources/3", "data_sources/4"]);

    const queries = page.find('[data-test="AuditByQuery"]').hostNodes();
    expect(queries.find('[data-test="AuditDeletedRow"]').hostNodes().text()).toContain("Deleted queries (2)");
    // The editor and notebook rows are kinds of work, not pages to open.
    expect(queries.find("a").map((a) => a.prop("href"))).toEqual(["queries/7"]);
  });

  it("draws a bar for every day in the window", async () => {
    const page = await render({ ...AUDIT, per_day: [[moment.utc().format("YYYY-MM-DD"), 95]] });
    const chart = page.find('[data-test="AuditPerDay"]').hostNodes();

    // 30 days back and today; only the day with executions draws a rect.
    expect(chart.find("g")).toHaveLength(31);
    expect(chart.find("rect")).toHaveLength(1);
    expect(chart.text()).toContain("Busiest:");
  });

  it("says so when nothing ran, rather than drawing an empty chart", async () => {
    const page = await render({
      ...AUDIT,
      executions: 0,
      cache_hit_ratio: null,
      from_cache: 0,
      top_users: [],
      top_data_sources: [],
      top_queries: [],
    });

    expect(page.text()).toContain("Nothing ran in this window.");
    expect(page.find("svg.kit-chart")).toHaveLength(0);
    expect(page.text()).toContain("Nobody ran anything in this window.");
  });
});
