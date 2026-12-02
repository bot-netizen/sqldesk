import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import PublicNotebookPage from "./PublicNotebook";

jest.mock("@/services/axios", () => ({ axios: { get: jest.fn() } }));
jest.mock("@/services/notebook", () => ({
  cellResult: jest.fn(() => Promise.reject(new Error("a reader has no account"))),
  downloadUrl: () => "signed-in-only",
}));
jest.mock("@/components/visualizations/visualizationComponents", () => ({
  Renderer: function MockRenderer() {
    return null;
  },
}));

const { axios } = require("@/services/axios");
const Notebook = require("@/services/notebook");

const TABLE = {
  data: { columns: [{ name: "week" }, { name: "revenue", type: "float" }], rows: [{ week: "2026-11-23", revenue: 5 }] },
  handed_on: 12,
};

function answering(notebook) {
  axios.get.mockImplementation((url) => Promise.resolve(url === "api/notebooks/public/abc" ? notebook : TABLE));
}

async function open(notebook) {
  answering(notebook);
  let page;
  await act(async () => {
    page = mount(<PublicNotebookPage token="abc" />);
  });
  page.update();
  return page;
}

const published = (cells = []) => ({ id: 1, name: "Weekly revenue", is_draft: false, cells });

/*
  A shared notebook as a reader sees it: the report, and nothing else.

  Read-only by construction rather than by hiding buttons: the report has no
  Run, no code and no editor, and every result is fetched through the link
  itself -- the signed-in endpoint refuses somebody without an account.
*/
describe("a shared notebook", () => {
  beforeEach(() => jest.clearAllMocks());

  it("reads it through the public endpoint, by token", async () => {
    await open(published());

    expect(axios.get).toHaveBeenCalledWith("api/notebooks/public/abc");
  });

  it("shows the report, under the notebook's name", async () => {
    const page = await open(published());

    expect(page.find('[data-test="PublicNotebookPage"]').exists()).toBe(true);
    expect(page.find('[data-test="ReportName"]').text()).toBe("Weekly revenue");
  });

  it("fetches each output through the link, never through the signed-in endpoint", async () => {
    const page = await open(
      published([
        { id: 7, name: "weekly", kind: "sql", position: 0, last_run_at: "x", latest_result_id: 3, options: {} },
      ])
    );

    expect(axios.get).toHaveBeenCalledWith("api/notebooks/public/abc/cells/7/result");
    expect(Notebook.cellResult).not.toHaveBeenCalled();
    expect(page.find('[data-test="ReportTable"]').hostNodes().text()).toContain("1 of 12 rows");
  });

  it("offers no CSV download, since what was shared is the report and not an export", async () => {
    const page = await open(
      published([
        { id: 7, name: "weekly", kind: "sql", position: 0, last_run_at: "x", latest_result_id: 3, options: {} },
      ])
    );

    expect(page.find("a[download]").exists()).toBe(false);
  });

  it("leaves out a cell its author left out of the report", async () => {
    await open(
      published([
        {
          id: 7,
          name: "orders",
          kind: "sql",
          position: 0,
          last_run_at: "x",
          latest_result_id: 3,
          options: { leaveOutOfReport: true },
        },
      ])
    );

    expect(axios.get).not.toHaveBeenCalledWith("api/notebooks/public/abc/cells/7/result");
  });

  it("says so when the link is dead rather than spinning", async () => {
    axios.get.mockRejectedValueOnce(new Error("gone"));
    let page;
    await act(async () => {
      page = mount(<PublicNotebookPage token="abc" />);
    });
    page.update();

    expect(page.text()).toContain("no longer works");
  });
});
