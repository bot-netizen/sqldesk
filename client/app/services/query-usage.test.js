import { cpuTime, describeUsage, money } from "./query-usage";

describe("what a query used, in words", () => {
  it("says CPU time at a scale a person reads", () => {
    expect(cpuTime(850)).toBe("850 ms");
    expect(cpuTime(12300)).toBe("12.3 s");
    expect(cpuTime(134000)).toBe("2 m 14 s");
    expect(cpuTime(2 * 3600 * 1000 + 5 * 60 * 1000)).toBe("2 h 5 m");
    expect(cpuTime(null)).toBe(null);
  });

  it("does not round a small cost to nothing", () => {
    expect(money({ amount: 0.0004, currency: "$" })).toBe("less than $0.01");
    expect(money({ amount: 1234.5, currency: "CAD " })).toBe(
      `CAD ${(1234.5).toLocaleString(undefined, { minimumFractionDigits: 2 })}`
    );
    expect(money(null)).toBe(null);
  });

  it("reads Trino's account", () => {
    const used = describeUsage({
      usage: {
        cpu_ms: 134000,
        bytes_read: 5 * 1024 ** 3,
        rows_read: 600037902,
        peak_memory_bytes: 1024 ** 3,
        engine: "trino",
        engine_query_id: "20261128_0001",
        complete: true,
      },
      price: { amount: 0.08, currency: "$" },
    });
    expect(used.cpu).toBe("2 m 14 s");
    expect(used.read).toBe("5 GB");
    expect(used.price).toBe("$0.08");
    expect(used.details).toContain(`Rows read: ${(600037902).toLocaleString()}`);
    expect(used.details).toContain("Trino query: 20261128_0001");
  });

  it("reads the bytes BigQuery and others scanned", () => {
    const used = describeUsage({ data_scanned: 0 });
    expect(used.read).toBe("0 bytes");
    expect(used.cpu).toBe(null);
  });

  it("says the rows where the engine read rows and no bytes, once", () => {
    const used = describeUsage({ usage: { cpu_ms: 6448, bytes_read: 0, rows_read: 6001215 } });
    expect(used.read).toBe(`${(6001215).toLocaleString()} rows`);
    expect(used.details.filter((line) => line.includes((6001215).toLocaleString()))).toHaveLength(1);
  });

  it("does not call a tiny price approximate", () => {
    const tiny = describeUsage({ usage: { cpu_ms: 5 }, price: { amount: 0.0001, currency: "CAD" } });
    expect(tiny.approximate).toBe(false);
    expect(tiny.details).toContain("Less than CAD 0.01 at the prices set on this data source");
    const some = describeUsage({ usage: { cpu_ms: 5 }, price: { amount: 2, currency: "$" } });
    expect(some.approximate).toBe(true);
    expect(some.details).toContain("About $2.00 at the prices set on this data source");
  });

  it("spaces a currency code but not a symbol", () => {
    expect(money({ amount: 0.5, currency: "CAD" })).toBe("CAD 0.50");
    expect(money({ amount: 0.5, currency: "$" })).toBe("$0.50");
    expect(money({ amount: 0.001, currency: "CAD" })).toBe("less than CAD 0.01");
  });

  it("says when a result was cut short", () => {
    expect(describeUsage({ usage: { cpu_ms: 5, complete: false } }).details.join(" ")).toMatch(/cancelled/);
  });

  it("says nothing where the engine kept no account", () => {
    expect(describeUsage({})).toBe(null);
    expect(describeUsage(undefined)).toBe(null);
  });
});
