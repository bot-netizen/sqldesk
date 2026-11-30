import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import QueryPools, { holdersLine, hourOf, shareExample, sharingLine, stateOf } from "./QueryPools";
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

const GUARANTEES = [
  { kind: "interactive", percent: 50 },
  { kind: "scheduled", percent: 25 },
  { kind: "notebook", percent: 10 },
  { kind: "mcp", percent: 0 },
];

async function render(pools, shared = [], guarantees = GUARANTEES, setIn = "default") {
  jest
    .spyOn(axios, "get")
    .mockImplementation((url) =>
      Promise.resolve(
        url === "api/admin/query_pools/shared"
          ? { pools: shared, default_slots: 8, guarantees, guarantees_set_in: setIn }
          : { pools }
      )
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

describe("how every pool is shared", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("each kind is always given its share, and may reach what the kinds above leave", () => {
    expect(shareExample(GUARANTEES, 8)).toEqual([
      { kind: "interactive", always: 4, upTo: 8 },
      { kind: "scheduled", always: 2, upTo: 4 },
      { kind: "notebook", always: 0, upTo: 2 },
      { kind: "mcp", always: 0, upTo: 2 },
    ]);
  });

  test("the guarantees are changed here and saved for every pool", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    const wrapper = await render([pool()]);
    const card = () => wrapper.find('[data-test="Guarantees"]').hostNodes();

    expect(card().find('[data-test="Guarantee-interactive"]').hostNodes().text()).toContain("always 4");
    await act(async () => {
      card()
        .find('[data-test="Guarantee-mcp"]')
        .hostNodes()
        .find("input")
        .simulate("change", { target: { value: "5" } });
    });
    wrapper.update();
    expect(card().text()).toContain("Guaranteed in all: 90%");
    await act(async () => {
      card()
        .find("button")
        .filterWhere((b) => b.text() === "Save")
        .simulate("click");
    });
    expect(post).toHaveBeenCalledWith("api/admin/query_pools/guarantees", {
      interactive: 50,
      scheduled: 25,
      notebook: 10,
      mcp: 5,
    });
  });

  test("more than 100% in all cannot be saved", async () => {
    const wrapper = await render([pool()]);
    const card = () => wrapper.find('[data-test="Guarantees"]').hostNodes();

    await act(async () => {
      card()
        .find('[data-test="Guarantee-scheduled"]')
        .hostNodes()
        .find("input")
        .simulate("change", { target: { value: "60" } });
    });
    wrapper.update();
    expect(card().text()).toContain("Together 120%: at most 100%.");
    expect(
      card()
        .find("button")
        .filterWhere((b) => b.text() === "Save")
        .prop("disabled")
    ).toBe(true);
  });

  test("set by the deployment, they are shown and not changed here", async () => {
    const wrapper = await render([pool()], [], GUARANTEES, "deployment");
    const card = wrapper.find('[data-test="Guarantees"]').hostNodes();

    expect(card.text()).toContain("set by the deployment");
    expect(card.find("input").first().prop("disabled")).toBe(true);
  });
});

describe("a pool shared its own way", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const agents = [
    { kind: "interactive", percent: 20 },
    { kind: "scheduled", percent: 10 },
    { kind: "notebook", percent: 0 },
    { kind: "mcp", percent: 50 },
  ];

  test("is one line until opened, and says whether it is the default", async () => {
    const wrapper = await render([pool({ guarantees: GUARANTEES, guarantees_own: false })]);
    const section = wrapper.find('[data-test="PoolSharing"]').hostNodes();

    expect(section.text()).toContain("How warehouse is shared");
    expect(section.text()).toContain("Default");
    expect(section.text()).toContain(sharingLine(GUARANTEES));
    expect(section.find('[data-test="Guarantee-mcp"]')).toHaveLength(0);
  });

  test("opened, it is changed for this pool alone", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    const wrapper = await render([pool({ guarantees: GUARANTEES, guarantees_own: false })]);
    const section = () => wrapper.find('[data-test="PoolSharing"]').hostNodes();

    await act(async () => {
      section().find("button.query-pools-disclosure").simulate("click");
    });
    wrapper.update();
    await act(async () => {
      section()
        .find('[data-test="Guarantee-mcp"]')
        .hostNodes()
        .find("input")
        .simulate("change", { target: { value: "15" } });
    });
    wrapper.update();
    await act(async () => {
      section()
        .find("button")
        .filterWhere((b) => b.text() === "Save")
        .simulate("click");
    });
    expect(post).toHaveBeenCalledWith("api/admin/query_pools/guarantees", {
      pool: "warehouse",
      interactive: 50,
      scheduled: 25,
      notebook: 10,
      mcp: 15,
    });
  });

  test("a pool with its own can go back to the default", async () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    const wrapper = await render([pool({ guarantees: agents, guarantees_own: true })]);
    const section = () => wrapper.find('[data-test="PoolSharing"]').hostNodes();

    expect(section().text()).toContain("Its own");
    expect(section().text()).toContain("AI clients 50%");
    await act(async () => {
      section().find("button.query-pools-disclosure").simulate("click");
    });
    wrapper.update();
    await act(async () => {
      section()
        .find("button")
        .filterWhere((b) => b.text() === "Use the default")
        .simulate("click");
    });
    expect(post).toHaveBeenCalledWith("api/admin/query_pools/guarantees", { pool: "warehouse", reset: true });
  });
});
