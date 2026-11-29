import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import QueryPools, { holdersLine, hourOf, stateOf } from "./QueryPools";
import { axios } from "@/services/axios";

/*
  Admin -> Query Pools shows what the pools record and nothing else: a pool
  with no limit records nothing, so it is a name on one line, never a row of
  zeros; a stopped pool says so; and the side panel draws the hour from the
  samples the scheduler takes once a minute.
*/

function minutes(fill) {
  return Array.from({ length: 60 }, (_, i) => fill(i));
}

function pool(overrides) {
  return {
    name: "warehouse",
    limit: 8,
    stopped: false,
    in_use: 3,
    holders: [{ holder: "job-1", weight: 2, feature: "interactive", owner: "ana@example.com" }],
    features: { interactive: { in_use: 2, floor: 0, ceiling: null }, scheduled: { in_use: 1, floor: 0, ceiling: 4 } },
    data_sources: [
      { id: 1, name: "Trino", paused: false },
      { id: 2, name: "Trino (finance)", paused: false },
    ],
    history: minutes((i) => ({ interactive: i % 3, scheduled: 1 })),
    refused: minutes((i) => (i === 50 ? 2 : 0)),
    refused_last_hour: 2,
    ...overrides,
  };
}

async function render(pools, shared = []) {
  jest
    .spyOn(axios, "get")
    .mockImplementation((url) =>
      Promise.resolve(url === "api/admin/query_pools/shared" ? { pools: shared, default_slots: 8 } : { pools })
    );
  let wrapper;
  await act(async () => {
    wrapper = mount(<QueryPools />);
  });
  wrapper.update();
  return wrapper;
}

describe("the state of a pool", () => {
  test("is named from how full it is", () => {
    expect(stateOf(pool({ in_use: 1 })).label).toBe("OK");
    expect(stateOf(pool({ in_use: 6 })).label).toBe("Busy");
    expect(stateOf(pool({ in_use: 8 })).label).toBe("Full");
    expect(stateOf(pool({ limit: 0, stopped: true, in_use: 0 })).label).toBe("Stopped");
  });
});

describe("who holds a pool", () => {
  test("is counted in queries, one or many: a query is one slot", () => {
    expect(holdersLine([{ weight: 1 }])).toBe("1 query");
    expect(holdersLine([{ weight: 1 }, { weight: 1 }])).toBe("2 queries");
  });
});

describe("the last hour of a pool", () => {
  test("draws a line for each kind that ran, one for all work, and marks the refusals", () => {
    const hour = hourOf(pool());

    expect(hour.series.map((s) => s.name)).toEqual(["People", "Schedules", "All work"]);
    expect(hour.series[2].values[2]).toBe(3);
    expect(hour.markers).toEqual([50]);
    expect(hour.peak).toBe(3);
  });
});

describe("the Query Pools page", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("lists pools with a limit as rows and the ones without on one line", async () => {
    const wrapper = await render([
      pool(),
      pool({
        name: "ds:3",
        limit: null,
        in_use: 0,
        holders: [],
        history: undefined,
        refused: undefined,
        refused_last_hour: 0,
        data_sources: [{ id: 3, name: "Postgres", paused: false }],
      }),
    ]);

    expect(wrapper.find('[data-test="QueryPool-warehouse"]').hostNodes()).toHaveLength(1);
    expect(wrapper.find('[data-test="QueryPool-ds:3"]').hostNodes()).toHaveLength(0);
    expect(wrapper.find('[data-test="UnlimitedPools"]').text()).toContain("Postgres");
  });

  test("shows who holds slots by what is recorded: owner, kind and job", async () => {
    const wrapper = await render([pool()]);
    const text = wrapper.text();

    expect(text).toContain("Holding slots now");
    expect(text).toContain("ana@example.com");
    expect(text).toContain("job-1");
    expect(wrapper.find("svg.kit-chart")).toHaveLength(1);
  });

  test("a stopped pool says it takes no new work, and has no chart", async () => {
    const wrapper = await render([
      pool({
        name: "ds:4",
        limit: 0,
        stopped: true,
        in_use: 0,
        holders: [],
        history: undefined,
        refused: minutes(() => 0),
        refused_last_hour: 0,
        data_sources: [{ id: 4, name: "Vertica", paused: false }],
      }),
    ]);

    expect(wrapper.text()).toContain("Stopped: no new work");
    expect(wrapper.find("svg.kit-chart")).toHaveLength(0);
  });

  test("selecting a row shows that pool on the right", async () => {
    const wrapper = await render([
      pool({ in_use: 7 }),
      pool({ name: "lake", in_use: 1, data_sources: [{ id: 5, name: "Spark", paused: false }], refused_last_hour: 0 }),
    ]);

    expect(wrapper.text()).toContain("warehouse · last 60 minutes");
    await act(async () => {
      wrapper.find('button[data-test="QueryPool-lake"]').simulate("click");
    });
    wrapper.update();
    expect(wrapper.text()).toContain("lake · last 60 minutes");
  });
});

describe("changing pools on the page", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("the selected pool's size is changed here", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    const wrapper = await render([pool({ name: "ds:7", set_in: "own", data_sources: [{ id: 7, name: "Trino" }] })]);
    const size = wrapper.find('[data-test="PoolSize"]').hostNodes();

    expect(size.text()).toContain("This data source’s own pool");
    await act(async () => {
      size.find("input").simulate("change", { target: { value: "12" } });
    });
    wrapper.update();
    await act(async () => {
      wrapper
        .find('[data-test="PoolSize"]')
        .hostNodes()
        .find("button")
        .filterWhere((b) => b.text() === "Save")
        .simulate("click");
    });
    expect(post).toHaveBeenCalledWith("api/admin/query_pools/resize", { pool: "ds:7", slots: 12 });
  });

  test("a pool set by the deployment shows its size and cannot be changed here", async () => {
    const wrapper = await render([pool({ name: "warehouse", set_in: "deployment" })]);
    const size = wrapper.find('[data-test="PoolSize"]').hostNodes();

    expect(size.find("input")).toHaveLength(0);
    expect(size.text()).toContain("SQLDESK_QUERY_POOLS");
  });

  test("shared pools are listed with who is in them, and a new one is made here", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    const wrapper = await render(
      [pool()],
      [
        { name: "warehouse", slots: 8, set_in: "app", data_sources: [{ id: 1, name: "Trino" }] },
        { name: "vendor-api", slots: 2, set_in: "deployment", data_sources: [] },
      ]
    );
    const card = () => wrapper.find('[data-test="SharedPools"]').hostNodes();

    expect(card().find('[data-test="SharedPool-warehouse"]').hostNodes().text()).toContain("Trino");
    expect(card().find('[data-test="SharedPool-vendor-api"]').hostNodes().text()).toContain("set by the deployment");
    // A pool somebody is in cannot be removed until they move.
    expect(card().find('[data-test="SharedPool-warehouse"]').hostNodes().find("button").last().prop("disabled")).toBe(
      true
    );

    await act(async () => {
      card().find('button[data-test="NewSharedPool"]').simulate("click");
    });
    wrapper.update();
    await act(async () => {
      card()
        .find('input[aria-label="Pool name"]')
        .simulate("change", { target: { value: "reporting" } });
    });
    wrapper.update();
    await act(async () => {
      card()
        .find("button")
        .filterWhere((b) => b.text() === "Make it")
        .simulate("click");
    });
    expect(post).toHaveBeenCalledWith("api/admin/query_pools/shared", { name: "reporting", slots: 8 });
  });
});
