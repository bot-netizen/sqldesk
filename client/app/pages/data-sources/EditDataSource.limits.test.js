import { splitLimits } from "./EditDataSource";

describe("the pool and cost settings on a data source's form", () => {
  const values = {
    name: "Warehouse",
    host: "trino",
    query_slots: "8",
    query_pool: "",
    confirm_cost_above: 1024,
    cost_per_slot: "",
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
      cost_per_slot: null,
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
