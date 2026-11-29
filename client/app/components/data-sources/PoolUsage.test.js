import React from "react";
import { mount } from "enzyme";
import { PoolUsage, describeUse } from "./PoolUsage";

const pool = {
  name: "ds:4",
  limit: 8,
  in_use: 3,
  features: {
    interactive: { in_use: 2, floor: 4, ceiling: 8 },
    mcp: { in_use: 1, floor: 0, ceiling: 2 },
    scheduled: { in_use: 0, floor: 2, ceiling: 4 },
  },
  holders: [],
  data_sources: [{ id: 4, name: "Warehouse", paused: false }],
};

describe("PoolUsage", () => {
  it("says how much of the budget is held", () => {
    expect(describeUse(pool)).toBe("3 of 8 slots in use");
  });

  it("says an unlimited pool is unlimited rather than full", () => {
    expect(describeUse({ ...pool, limit: null })).toBe("3 in use, no limit");
  });

  it("says a pool set to 0 is stopped, never that it has no limit", () => {
    expect(describeUse({ ...pool, limit: 0, stopped: true, in_use: 0 })).toBe("Stopped: no new work");
    expect(describeUse({ ...pool, limit: 0, stopped: true, in_use: 2 })).toBe("Stopped: no new work, 2 still running");
  });

  it("names the kinds of work holding it, and only those", () => {
    const text = mount(<PoolUsage pool={pool} />).text();
    expect(text).toContain("people: 2 of at most 8");
    expect(text).toContain("AI clients: 1 of at most 2");
    expect(text).not.toContain("scheduled refreshes");
  });

  it("names a shared pool, and not a source's own", () => {
    expect(mount(<PoolUsage pool={{ ...pool, name: "warehouse" }} />).text()).toContain("pool “warehouse”");
    expect(mount(<PoolUsage pool={pool} />).text()).not.toContain("pool “");
  });
});
