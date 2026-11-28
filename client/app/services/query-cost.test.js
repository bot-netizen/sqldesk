import { axios } from "@/services/axios";
import { describeEstimate, estimateQueryCost } from "./query-cost";

jest.mock("@/services/axios", () => ({ axios: { post: jest.fn(() => Promise.resolve({ estimate: null })) } }));

describe("estimateQueryCost", () => {
  it("asks for the text, parameters and LIMIT the run would send", () => {
    const query = {
      data_source_id: 7,
      query: "select * from orders where id = {{ id }}",
      getParameters: () => ({ getExecutionValues: () => ({ id: 3 }) }),
      getAutoLimit: () => true,
    };

    estimateQueryCost(query, null);

    expect(axios.post).toHaveBeenCalledWith("api/query_results/estimate", {
      data_source_id: 7,
      query: "select * from orders where id = {{ id }}",
      parameters: { id: 3 },
      apply_auto_limit: true,
    });
  });

  it("estimates the selection when there is one", () => {
    const query = {
      data_source_id: 7,
      query: "select 1; select 2",
      getParameters: () => ({ getExecutionValues: () => ({}) }),
      getAutoLimit: () => false,
    };

    estimateQueryCost(query, "select 2");

    expect(axios.post.mock.calls[axios.post.mock.calls.length - 1][1].query).toBe("select 2");
  });
});

describe("describeEstimate", () => {
  it("says the figure and the rows", () => {
    expect(describeEstimate({ described: "4.2 TB scanned", rows: 1500000 })).toBe(
      `4.2 TB scanned, returning about ${(1500000).toLocaleString()} rows`
    );
  });

  it("says the rows read where the engine gave them, which a count(*) needs", () => {
    expect(describeEstimate({ described: "0 bytes scanned", rows: 1, rows_read: 600037902 })).toBe(
      `0 bytes scanned, reading about ${(600037902).toLocaleString()} rows`
    );
  });

  it("says one row, not one rows", () => {
    expect(describeEstimate({ described: "a plan cost of 6,347", rows: 1 })).toBe(
      "a plan cost of 6,347, returning about 1 row"
    );
  });

  it("leaves out rows it was not given", () => {
    expect(describeEstimate({ described: "a plan cost of 1,234" })).toBe("a plan cost of 1,234");
  });
});
