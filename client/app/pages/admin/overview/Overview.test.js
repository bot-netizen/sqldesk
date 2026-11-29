import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

/*
  The overview answers "is anything about to run out, and what needs doing".
  What is running now is a page of its own. Two reads on two clocks: gauges
  from Redis every ten seconds, the rest once a minute -- and only figures
  SQLDesk counts.
*/
jest.mock("@/services/auth", () => ({ clientConfig: { mcpEnabled: false }, currentUser: {} }));
jest.mock("@/services/recordEvent", () => jest.fn());

const mockGet = jest.fn();
jest.mock("@/services/axios", () => ({ axios: { get: (...args) => mockGet(...args), post: jest.fn() } }));

// eslint-disable-next-line import/first
import Overview, { headroomRows, summaryOf } from "./Overview";

function overview(extra = {}) {
  return {
    queues: { queries: { queued: 0, started: 0 } },
    workers: { total: 2, busy: 0 },
    limits: {
      postgres: { used: 3, max: 100, used_here: 1 },
      redis: { app: { used_memory: 1000, max_memory: null }, rq: { used_memory: 1000, max_memory: null } },
    },
    storage: { database: 1000, query_results: 500, events: 100 },
    activity: {
      window_minutes: 60,
      executions: 3,
      from_cache: 1,
      cache_hit_ratio: 1 / 3,
      people: 1,
      top_users: [{ id: 1, name: "ana", executions: 3 }],
      hour: Array.from({ length: 60 }, (_, i) => (i === 59 ? [2, 1] : [0, 0])),
    },
    attention: [],
    ...extra,
  };
}

const GAUGES = {
  queues: { queries: { queued: 5, started: 2 } },
  workers: { total: 2, busy: 2 },
  redis: { app: { used_memory: 2000, max_memory: null }, rq: { used_memory: 2000, max_memory: null } },
};

async function render(data = overview(), gauges = null) {
  mockGet.mockImplementation((url) =>
    Promise.resolve(url.endsWith("/gauges") ? gauges || { ...data, redis: data.limits.redis } : data)
  );
  let wrapper;
  await act(async () => {
    wrapper = mount(<Overview />);
  });
  await act(async () => {});
  wrapper.update();
  return wrapper;
}

describe("admin Overview", () => {
  afterEach(() => mockGet.mockReset());

  test("says it is healthy when every gauge is fine and nothing waits", async () => {
    const wrapper = await render();

    expect(wrapper.find('[data-test="OverviewSummary"]').hostNodes().text()).toContain("Healthy · nothing is waiting");
    expect(wrapper.text()).toContain("Postgres connections");
    expect(wrapper.text()).toContain("No limit set");
  });

  test("reads the gauges and the hour on two clocks", async () => {
    await render();

    expect(mockGet).toHaveBeenCalledWith("/api/admin/overview");
    expect(mockGet).toHaveBeenCalledWith("/api/admin/overview/gauges");
  });

  test("the ten-second gauges win over the minute's read", async () => {
    const wrapper = await render(overview(), GAUGES);
    const headroom = wrapper.find('[data-test="OverviewHeadroom"]').hostNodes().text();

    expect(headroom).toContain("Backing up");
    expect(wrapper.find('[data-test="OverviewSummary"]').hostNodes().text()).toContain("Waiting in the queues");
  });

  test("lists what needs doing, fixes first", async () => {
    const wrapper = await render(
      overview({
        attention: [
          { level: "fix", kind: "mail", text: "Mail isn’t set up: alerts and invitations can’t be sent." },
          { level: "note", kind: "stopped", text: "Vertica’s query pool is stopped: 0 slots" },
        ],
      })
    );
    const summary = wrapper.find('[data-test="OverviewSummary"]').hostNodes().text();

    expect(summary).toContain("One thing to fix");
    expect(summary).toContain("Mail isn’t set up");
    expect(summary).toContain("Vertica’s query pool is stopped");
  });

  test("draws the hour and who is asking, and not what is running", async () => {
    const wrapper = await render();

    expect(wrapper.find('[data-test="OverviewHour"] svg.kit-chart')).toHaveLength(1);
    expect(wrapper.find('[data-test="OverviewPeople"]').hostNodes().text()).toContain("ana");
    expect(wrapper.text()).not.toContain("Running now");
  });
});

describe("the headroom rows", () => {
  test("measure what waits against the workers that would take it", () => {
    const rows = headroomRows({ ...overview(), queues: { queries: { queued: 3, started: 0 } } });
    const waiting = rows.find((row) => row.waiting);

    expect(waiting.used).toBe(3);
    expect(waiting.limit).toBe(2);
    expect(summaryOf(rows, []).tone).toBe("warning");
  });
});
