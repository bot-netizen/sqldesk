import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";

import { DataSourceLayout, initialSettings, settingsToSave, splitLimits } from "./EditDataSource";
import { poolIsOn, shareLine } from "./DataSourceCards";
import { axios } from "@/services/axios";

describe("the pool and cost settings on a data source's form", () => {
  const values = {
    name: "Warehouse",
    host: "trino",
    query_slots: "8",
    query_pool: "",
    confirm_cost_above: 1024,
  };

  it("are taken out of the connection's own settings", () => {
    // Saving the connection replaces its options wholesale; these must not
    // ride along in them.
    const { connection } = splitLimits({ cost_unit: "bytes" }, values);
    expect(connection).toEqual({ name: "Warehouse", host: "trino" });
  });

  it("are stored in the engine's unit, a byte estimate entered in GB", () => {
    const { limits } = splitLimits({ cost_unit: "bytes" }, values);
    expect(limits).toEqual({
      query_slots: 8,
      query_pool: null,
      confirm_cost_above: 1024 * 1024 ** 3,
    });
  });

  it("keeps a plan cost as it was typed", () => {
    expect(splitLimits({ cost_unit: "cost" }, { confirm_cost_above: 5000 }).limits.confirm_cost_above).toBe(5000);
  });

  it("leaves alone what the form did not show", () => {
    expect(splitLimits({ cost_unit: null }, { name: "Shop" }).limits).toEqual({});
  });
});

describe("offering estimates and pricing runs, on a data source's form", () => {
  it("keeps the estimate switch as true or false", () => {
    expect(splitLimits({ cost_unit: "bytes" }, { estimate_cost: true }).limits.estimate_cost).toBe(true);
    expect(splitLimits({ cost_unit: "bytes" }, { estimate_cost: undefined }).limits.estimate_cost).toBe(false);
  });

  it("keeps the usage switch as true or false", () => {
    expect(splitLimits({ cost_unit: "bytes" }, { show_usage: false }).limits.show_usage).toBe(false);
    expect(splitLimits({ cost_unit: "bytes" }, { show_usage: true }).limits.show_usage).toBe(true);
  });

  it("keeps prices as numbers, an empty one as none, and the currency trimmed", () => {
    const { limits, connection } = splitLimits(
      { cost_unit: "bytes" },
      { host: "trino", price_per_cpu_hour: "0.42", price_per_tb_read: "", price_currency: " CAD " }
    );
    expect(limits).toEqual({ price_per_cpu_hour: 0.42, price_per_tb_read: null, price_currency: "CAD" });
    expect(connection).toEqual({ host: "trino" });
  });
});

describe("the query pool switch, on a data source's form", () => {
  it("is kept as true or false once set, and left unset when never touched", () => {
    expect(splitLimits({}, { pool_enabled: true }).limits.pool_enabled).toBe(true);
    expect(splitLimits({}, { pool_enabled: false }).limits.pool_enabled).toBe(false);
    expect(splitLimits({}, { name: "Shop" }).limits).toEqual({});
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
  it("only the settings the page shows for this source, in stored units", () => {
    const source = {
      cost_unit: "bytes",
      usage_reported: ["cpu"],
      queue_name: "queries",
      scheduled_queue_name: "scheduled_queries",
      limits: { query_slots: 4, confirm_cost_above: 2 * 1024 ** 3, show_usage: false },
    };
    const settings = initialSettings(source);
    expect(settings.confirm_cost_above).toBe(2);
    expect(settings.show_usage).toBe(false);

    const { limits, connection } = splitLimits(source, settingsToSave(source, settings));
    expect(Object.keys(limits).sort()).toEqual(
      [
        "confirm_cost_above",
        "estimate_cost",
        "price_currency",
        "price_per_cpu_hour",
        "query_pool",
        "query_slots",
        "show_usage",
      ].sort()
    );
    expect(limits.confirm_cost_above).toBe(2 * 1024 ** 3);
    expect(connection).toEqual({ queue_name: "queries", scheduled_queue_name: "scheduled_queries" });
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

  async function render(dataSource, pools, shared = []) {
    jest
      .spyOn(axios, "get")
      .mockImplementation((url) =>
        Promise.resolve(url === "api/admin/query_pools/shared" ? { pools: shared, default_slots: 8 } : { pools })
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
    expect(wrapper.find('[data-test="PoolShares"]').hostNodes().text()).toContain("How the 8 slots are shared");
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

  it("an own pool's slots say what empty means: the default", async () => {
    const { wrapper } = await render(source({ pool_enabled: true }), [pool]);
    const slots = wrapper.find('[data-test="QuerySlots"]').hostNodes().find("input");

    expect(slots.prop("placeholder")).toBe("default, 8");
  });
});

describe("how a pool's slots are shared, in words", () => {
  it("says what each kind always has and the most it may use", () => {
    expect(shareLine(4, null, 8)).toBe("Always has 4 · up to all 8");
    expect(shareLine(2, 4, 8)).toBe("Always has 2 · up to 4");
    expect(shareLine(0, 2, 8)).toBe("Spare slots only · up to 2");
  });
});
