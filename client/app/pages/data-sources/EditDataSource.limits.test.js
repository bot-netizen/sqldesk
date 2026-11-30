import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import { DataSourceLayout, initialSettings, settingsToSave, splitLimits } from "./EditDataSource";
import { costSupport, poolIsOn, shareLine } from "./DataSourceCards";
import { axios } from "@/services/axios";

describe("the pool and cost settings on a data source's form", () => {
  const values = {
    name: "Warehouse",
    host: "trino",
    query_slots: "8",
    query_pool: "",
    ask_ai_above: 5,
  };

  it("are taken out of the connection's own settings", () => {
    // Saving the connection replaces its options wholesale; these must not
    // ride along in them.
    const { connection } = splitLimits(values);
    expect(connection).toEqual({ name: "Warehouse", host: "trino" });
  });

  it("are kept as entered: slots, prices and the AI line in money", () => {
    const { limits } = splitLimits(values);
    expect(limits).toEqual({ query_slots: 8, query_pool: null, ask_ai_above: 5 });
  });

  it("leaves alone what the form did not show", () => {
    expect(splitLimits({ name: "Shop" }).limits).toEqual({});
  });
});

describe("offering estimates and pricing runs, on a data source's form", () => {
  it("keeps the estimate switch as true or false", () => {
    expect(splitLimits({ estimate_cost: true }).limits.estimate_cost).toBe(true);
    expect(splitLimits({ estimate_cost: undefined }).limits.estimate_cost).toBe(false);
  });

  it("keeps the usage switch as true or false", () => {
    expect(splitLimits({ show_usage: false }).limits.show_usage).toBe(false);
    expect(splitLimits({ show_usage: true }).limits.show_usage).toBe(true);
  });

  it("keeps prices as numbers, an empty one as none, and the currency trimmed", () => {
    const { limits, connection } = splitLimits({
      host: "trino",
      price_per_cpu_hour: "0.42",
      price_per_tb_read: "",
      price_currency: " CAD ",
    });
    expect(limits).toEqual({ price_per_cpu_hour: 0.42, price_per_tb_read: null, price_currency: "CAD" });
    expect(connection).toEqual({ host: "trino" });
  });
});

describe("what a data source's engine can do for cost", () => {
  it("is everything on Trino, which reports what a run used and estimates the data it reads", () => {
    const can = costSupport({ cost_unit: "bytes", usage_reported: ["cpu", "bytes"] });
    expect(can).toEqual({ usage: null, estimate: null, estimatePriced: true, askAi: null });
  });

  it("is said in words where it cannot, rather than hidden", () => {
    const can = costSupport({ cost_unit: null, usage_reported: [] });
    expect(can.usage).toMatch(/doesn’t report what a run used/);
    expect(can.estimate).toMatch(/gives no estimate SQLDesk can read/);
    expect(can.askAi).toMatch(/can’t price a query before it runs/);
  });

  it("estimates a plan cost on Postgres, which is shown but cannot be priced, so AI clients cannot be asked", () => {
    const can = costSupport({ cost_unit: "cost", usage_reported: [] });
    expect(can.estimate).toBeNull();
    expect(can.estimatePriced).toBe(false);
    expect(can.askAi).toMatch(/plan cost, not the data a query reads/);
  });
});

describe("the query pool switch, on a data source's form", () => {
  it("is kept as true or false once set, and left unset when never touched", () => {
    expect(splitLimits({ pool_enabled: true }).limits.pool_enabled).toBe(true);
    expect(splitLimits({ pool_enabled: false }).limits.pool_enabled).toBe(false);
    expect(splitLimits({ name: "Shop" }).limits).toEqual({});
  });

  it("is not saved until somebody switches it", () => {
    const source = { cost_unit: null, usage_reported: [], limits: {} };
    expect(settingsToSave(source, initialSettings(source))).not.toHaveProperty("pool_enabled");
    expect(settingsToSave(source, { ...initialSettings(source), pool_enabled: false })).toHaveProperty(
      "pool_enabled",
      false
    );
  });

  it("reads as on for a source capped before the switch existed", () => {
    expect(poolIsOn({ pool_enabled: undefined, query_slots: 4 }, null)).toBe(true);
    expect(poolIsOn({ pool_enabled: undefined }, { limit: 8 })).toBe(true);
    expect(poolIsOn({ pool_enabled: undefined }, { limit: null, stopped: false })).toBe(false);
    expect(poolIsOn({ pool_enabled: false, query_slots: 4 }, { limit: 4 })).toBe(false);
  });
});

describe("what the cards save", () => {
  it("prices on any source, and the rest only where the engine can use it", () => {
    const source = {
      cost_unit: "bytes",
      usage_reported: ["cpu"],
      queue_name: "queries",
      scheduled_queue_name: "scheduled_queries",
      limits: { query_slots: 4, ask_ai_above: 2, show_usage: false },
    };
    const settings = initialSettings(source);
    expect(settings.ask_ai_above).toBe(2);
    expect(settings.show_usage).toBe(false);

    const { limits, connection } = splitLimits(settingsToSave(source, settings));
    expect(Object.keys(limits).sort()).toEqual(
      [
        "ask_ai_above",
        "estimate_cost",
        "price_currency",
        "price_per_cpu_hour",
        "price_per_tb_read",
        "query_pool",
        "query_slots",
        "show_usage",
      ].sort()
    );
    expect(connection).toEqual({ queue_name: "queries", scheduled_queue_name: "scheduled_queries" });

    const mysql = { cost_unit: null, usage_reported: [], limits: { price_per_tb_read: 5 } };
    const saved = splitLimits(settingsToSave(mysql, initialSettings(mysql))).limits;
    expect(Object.keys(saved).sort()).toEqual(
      ["price_currency", "price_per_cpu_hour", "price_per_tb_read", "query_pool", "query_slots"].sort()
    );
    expect(saved.price_per_tb_read).toBe(5);
  });
});

describe("a data source's page", () => {
  const type = {
    type: "trino",
    name: "Trino",
    configuration_schema: {
      type: "object",
      properties: { host: { type: "string", title: "Host" }, port: { type: "number", title: "Port" } },
      order: ["host", "port"],
      required: ["host"],
    },
  };

  function source(limits = {}) {
    return {
      id: 7,
      name: "Warehouse",
      type: "trino",
      options: { host: "trino", port: 8080 },
      groups: { 2: false, 3: true },
      queue_name: "queries",
      scheduled_queue_name: "scheduled_queries",
      cost_unit: null,
      usage_reported: ["cpu", "bytes"],
      limits,
    };
  }

  const pool = {
    name: "ds:7",
    limit: 8,
    stopped: false,
    in_use: 3,
    holders: [],
    features: {
      interactive: { in_use: 2, floor: 4, ceiling: null },
      scheduled: { in_use: 1, floor: 2, ceiling: 4 },
    },
    data_sources: [{ id: 7, name: "Warehouse", paused: false }],
    history: Array.from({ length: 60 }, () => ({ interactive: 1 })),
    refused: Array.from({ length: 60 }, () => 0),
    refused_last_hour: 0,
  };

  const DEFAULT_SHARING = [
    { kind: "interactive", percent: 50 },
    { kind: "scheduled", percent: 25 },
    { kind: "notebook", percent: 10 },
    { kind: "mcp", percent: 0 },
  ];

  async function render(dataSource, pools, shared = [], byPool = {}) {
    jest
      .spyOn(axios, "get")
      .mockImplementation((url) =>
        Promise.resolve(
          url === "api/admin/query_pools/shared"
            ? { pools: shared, default_slots: 8, guarantees: DEFAULT_SHARING, by_pool: byPool }
            : { pools }
        )
      );
    const props = {
      dataSource,
      type,
      groupNames: { 2: "admin", 3: "analysts" },
      settings: initialSettings(dataSource),
      busy: {},
      onSettingsChange: jest.fn(),
      onSubmit: jest.fn(),
      onTest: jest.fn(),
      onPause: jest.fn(),
      onResume: jest.fn(),
      onDelete: jest.fn(),
    };
    let wrapper;
    await act(async () => {
      wrapper = mount(<DataSourceLayout {...props} />);
    });
    wrapper.update();
    return { wrapper, props };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("puts the connection, groups, queues, pool and cost in cards, and the pool's hour on the right", async () => {
    const { wrapper } = await render(source({ pool_enabled: true, query_slots: 8 }), [pool]);
    const text = wrapper.text();

    expect(wrapper.find('[data-test="DataSource"]').hostNodes()).toHaveLength(1);
    expect(wrapper.find("input#host").prop("value")).toBe("trino");
    expect(text).toContain("admin");
    expect(text).toContain("View only");
    // Open below the pool: how it is shared, and what each kind is guaranteed.
    const shares = () => wrapper.find('[data-test="PoolShares"]').hostNodes();
    expect(shares().text()).toContain("Shared the default way");
    expect(shares().text()).toContain("People 4");
    expect(shares().text()).toContain("How the 8 slots are shared");
    shares().find("button.ds-shares__toggle").simulate("click");
    expect(shares().text()).not.toContain("How the 8 slots are shared");
    expect(wrapper.find('[data-test="DataSourceRightNow"]').hostNodes().text()).toContain("of 8 slots in use");
    expect(wrapper.find('[data-test="DataSourceCost"]').hostNodes()).toHaveLength(1);
    expect(wrapper.find('[data-test="PricePerTbRead"]').hostNodes()).toHaveLength(1);
  });

  it("shows nothing on the right for a pool that is off, which records nothing", async () => {
    const { wrapper } = await render(source({ pool_enabled: false }), [
      { ...pool, limit: null, history: undefined, refused: undefined },
    ]);

    expect(wrapper.find('[data-test="DataSourceRightNow"]').hostNodes()).toHaveLength(0);
    expect(wrapper.find('[data-test="QuerySlots"]').hostNodes()).toHaveLength(0);
    expect(wrapper.text()).toContain("Off: queries run as fast as the workers take them.");
  });

  it("the switch says what changed, and the header's Save submits the connection form", async () => {
    const { wrapper, props } = await render(source({ pool_enabled: false }), [{ ...pool, limit: null }]);

    wrapper.find('button[data-test="PoolEnabled"]').simulate("click");
    expect(props.onSettingsChange).toHaveBeenCalledWith({ pool_enabled: true });

    const save = wrapper.find('button[data-test="SaveDataSource"]');
    expect(save.prop("type")).toBe("submit");
    expect(save.prop("form")).toBe(wrapper.find("form").prop("id"));
  });

  it("a source in a shared pool shows the pool's size, set on the admin page, not slots of its own", async () => {
    const { wrapper } = await render(
      source({ pool_enabled: true, query_pool: "warehouse" }),
      [],
      [{ name: "warehouse", slots: 6, set_in: "app", data_sources: [] }]
    );

    expect(wrapper.find('[data-test="QuerySlots"]').hostNodes()).toHaveLength(0);
    expect(wrapper.find('[data-test="SharedPoolSize"]').hostNodes().text()).toContain("6");
    expect(wrapper.find('[data-test="SharedPoolSize"]').hostNodes().text()).toContain("Admin › Query Pools");
  });

  it("a source whose engine reports nothing takes prices, and shows the rest switched off, saying why", async () => {
    const { wrapper } = await render({ ...source({}), type: "mysql", usage_reported: [], cost_unit: null }, []);
    const card = wrapper.find('[data-test="DataSourceCost"]').hostNodes();

    expect(card).toHaveLength(1);
    expect(card.find('[data-test="PricePerCpuHour"]').hostNodes().find("input").prop("disabled")).toBeFalsy();
    expect(card.text()).toContain("doesn’t report what a run used");
    expect(card.text()).toContain("gives no estimate SQLDesk can read");
    expect(card.find('[data-test="AskAiAbove"]').hostNodes().find("input").prop("disabled")).toBe(true);
  });

  it("before a run, it says an estimate is one extra round trip, and only for whoever asks", async () => {
    const { wrapper } = await render({ ...source({ price_per_tb_read: 5 }), cost_unit: "bytes" }, []);
    const card = wrapper.find('[data-test="DataSourceCost"]').hostNodes();

    expect(card.text()).toContain("one extra round trip");
    expect(card.text()).toContain("an extra round trip an agent doesn’t notice");
  });

  it("switching a pool on shows its breakdown at once, before any save", async () => {
    const { wrapper } = await render(source({}), []);
    expect(wrapper.find('[data-test="PoolShares"]').hostNodes()).toHaveLength(0);

    wrapper.setProps({ settings: { ...initialSettings(source({})), pool_enabled: true, query_slots: 12 } });
    wrapper.update();
    const shares = wrapper.find('[data-test="PoolShares"]').hostNodes();
    expect(shares.text()).toContain("How the 12 slots are shared");
    expect(shares.text()).toContain("Guaranteed 6 · up to all 12 when free");
  });

  it("choosing a shared pool shows that pool's size and its own sharing", async () => {
    const agents = [
      { kind: "interactive", percent: 20 },
      { kind: "scheduled", percent: 10 },
      { kind: "notebook", percent: 0 },
      { kind: "mcp", percent: 50 },
    ];
    const { wrapper } = await render(
      source({ pool_enabled: true, query_pool: "agents" }),
      [],
      [{ name: "agents", slots: 10, set_in: "app", data_sources: [] }],
      { agents }
    );
    const shares = wrapper.find('[data-test="PoolShares"]').hostNodes();

    expect(shares.text()).toContain("Shared its own way");
    expect(shares.text()).toContain("How the 10 slots are shared");
    expect(shares.text()).toContain("Guaranteed 5 · up to 7 when free");
  });

  it("a pool at 0 slots says it is stopped instead", async () => {
    const { wrapper } = await render(source({ pool_enabled: true, query_slots: 0 }), []);

    expect(wrapper.find('[data-test="PoolShares"]').hostNodes().text()).toContain("Stopped");
  });

  it("an own pool's slots say what empty means: the default", async () => {
    const { wrapper } = await render(source({ pool_enabled: true }), [pool]);
    const slots = wrapper.find('[data-test="QuerySlots"]').hostNodes().find("input");

    expect(slots.prop("placeholder")).toBe("default, 8");
  });
});

describe("how a pool's slots are shared, in words", () => {
  it("says what each kind is guaranteed and how far it may go when slots are free", () => {
    expect(shareLine(4, 8, 8)).toBe("Guaranteed 4 · up to all 8 when free");
    expect(shareLine(2, 4, 8)).toBe("Guaranteed 2 · up to 4 when free");
    expect(shareLine(0, 2, 8)).toBe("Nothing guaranteed · up to 2 when free");
  });
});
