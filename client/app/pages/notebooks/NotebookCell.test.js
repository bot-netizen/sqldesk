import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import NotebookCell, {
  CellHandle,
  CellMeta,
  CellOutput,
  CellSource,
  Pane,
  ResultTable,
  describeChart,
  kindLabel,
  queryableSources,
  splitError,
  explainError,
  codeLine,
} from "./NotebookCell";
import { RUNNING } from "./cellStatus";

jest.mock("@/services/notebook", () => ({
  saveCell: jest.fn((notebookId, cellId, changes) => Promise.resolve({ id: cellId, ...changes })),
  runCell: jest.fn(() => Promise.resolve({ job: { id: "j1" } })),
  stop: jest.fn(() => Promise.resolve({ stopped: true })),
  deleteCell: jest.fn(() => Promise.resolve({})),
  cellResult: jest.fn(() => Promise.resolve(null)),
  downloadUrl: (notebookId, cellId) => `api/notebooks/${notebookId}/cells/${cellId}/download`,
}));
jest.mock("@/services/query-result", () => ({ fetchDataFromJob: jest.fn(() => Promise.resolve(1)) }));
jest.mock("@/services/notification", () => ({ warning: jest.fn(), success: jest.fn(), error: jest.fn() }));
// The editor is Ace, which jsdom cannot draw. A stand-in that takes the ref
// the cell hands it and shows what it was given.
jest.mock("@/components/queries/editor-components", () => {
  const MockReact = require("react");
  const MockEditor = MockReact.forwardRef(function MockEditor() {
    return null;
  });
  return { getEditorComponents: () => ({ QueryEditor: MockEditor }) };
});
jest.mock("@/components/visualizations/visualizationComponents", () => ({
  Renderer: function MockRenderer() {
    return null;
  },
}));
jest.mock("./CellVisualizationDialog", () => ({ showModal: jest.fn(() => ({ onClose: () => {} })) }));

const Notebook = require("@/services/notebook");
const notification = require("@/services/notification");

/*
  The sentences under a cell are the product rather than the chrome: a cell
  that cannot run says why, a cell whose inputs moved on says that, and a
  cell whose input was deleted says something different again -- because
  those need different things done about them.
*/
function aCell(extras = {}) {
  return {
    id: 1,
    notebook_id: 5,
    name: "orders",
    kind: "sql",
    source: "SELECT 1",
    position: 0,
    data_source_id: 3,
    latest_result_id: null,
    last_run_at: null,
    last_run: null,
    stale_because_of: [],
    options: {},
    cannot_run: null,
    reads: [],
    ...extras,
  };
}

const SOURCES = [
  { id: 3, name: "Warehouse (Trino)", type: "trino" },
  { id: 9, name: "Spark", type: "spark_connect" },
];

async function open(cell, props = {}) {
  let page;
  await act(async () => {
    page = mount(
      <NotebookCell
        cell={cell}
        cells={[cell]}
        notebookId={5}
        dataSources={SOURCES}
        canEdit
        onChanged={jest.fn()}
        onRemoved={jest.fn()}
        onRunningChanged={jest.fn()}
        {...props}
      />
    );
  });
  page.update();
  return page;
}

const { QueryEditor: MockEditor } = require("@/components/queries/editor-components").getEditorComponents();
const editorOf = (page) => page.find(MockEditor);
const textOf = (page, test) => page.find(`[data-test="${test}"]`).hostNodes().text();

describe("a cell that cannot run", () => {
  beforeEach(() => jest.clearAllMocks());

  it("says why, in the server's own words, and has Run disabled", async () => {
    const page = await open(aCell({ cannot_run: "Pick a data source to query.", cannot_run_code: "no_source" }));

    expect(textOf(page, "CannotRun")).toBe("Pick a data source to query.");
    expect(page.find('button[data-test="RunCell"]').prop("disabled")).toBe(true);
  });

  it("stops saying a cell is empty the moment something is typed into it", async () => {
    const page = await open(aCell({ source: "", cannot_run: "This cell is empty.", cannot_run_code: "empty" }));
    expect(page.find('[data-test="CannotRun"]').exists()).toBe(true);

    act(() => editorOf(page).prop("onChange")("SELECT 2"));
    page.update();

    expect(page.find('[data-test="CannotRun"]').exists()).toBe(false);
    expect(page.find('button[data-test="RunCell"]').prop("disabled")).toBe(false);
  });

  it("keeps every other refusal while somebody types, because typing does not fix them", async () => {
    const page = await open(aCell({ cannot_run: "Pick a data source to query.", cannot_run_code: "no_source" }));

    act(() => editorOf(page).prop("onChange")("SELECT 2"));
    page.update();

    expect(page.find('[data-test="CannotRun"]').exists()).toBe(true);
  });

  it("cannot be run while another cell is running", async () => {
    const page = await open(aCell(), { running: 2 });

    expect(page.find('button[data-test="RunCell"]').prop("disabled")).toBe(true);
  });

  it("says an input that was deleted cannot be brought back, which is not the same as out of date", async () => {
    const page = await open(aCell({ missing_inputs: ["old_orders"] }));

    expect(textOf(page, "MissingInputs")).toBe("old_orders no longer exists, so this cell cannot be reproduced.");
  });
});

describe("what a cell says about itself", () => {
  beforeEach(() => jest.clearAllMocks());

  it("says it is out of date, why, and offers to run it", async () => {
    const cell = aCell({
      name: "weekly",
      data_source_id: null,
      last_run_at: new Date(2026, 11, 2, 9, 12).toISOString(),
      last_run: { state: "ok", rows: 12 },
      stale_because_of: ["by_region"],
    });
    const page = await open(cell);

    expect(page.find('[data-test="Cell"]').hostNodes().prop("data-state")).toBe("stale");
    expect(textOf(page, "CellNoticeText")).toBe("by_region ran after this did, so the 12 rows below are from 09:12.");
    expect(textOf(page, "CellNoticeAction")).toBe("Run this");
    expect(textOf(page, "CellMeta")).toBe("12 rows · ran at 09:12");
  });

  it("offers to run what a cell that has not run reads, and the cell itself", async () => {
    const byRegion = aCell({ id: 2, name: "by_region", kind: "python", position: 1, data_source_id: null });
    const top = aCell({ id: 4, name: "top_regions", kind: "python", position: 3, data_source_id: null });
    const onRunUpTo = jest.fn();
    const page = await open({ ...top, reads: ["by_region"] }, { cells: [byRegion, top], onRunUpTo });

    expect(textOf(page, "CellNoticeText")).toBe("Reads by_region, which has not run either.");
    page.find('button[data-test="CellNoticeAction"]').simulate("click");
    expect(onRunUpTo).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }));
  });

  it("gives a failed run's last line as the headline, with the line it points at", async () => {
    const error = [
      "Traceback (most recent call last):",
      '  File "<cell>", line 2, in <module>',
      "KeyError: 'regoin'",
    ].join("\n");
    const page = await open(aCell({ kind: "python", last_run: { state: "failed", error, runtime: 0.2 } }));

    expect(page.find(".nb-failed-head").text()).toBe("KeyError: 'regoin'  · line 2");
    expect(page.find(".nb-failed-trace").exists()).toBe(false);
    page.find(".nb-failed-actions button").simulate("click");
    expect(page.find(".nb-failed-trace").text()).toContain("Traceback");
    expect(textOf(page, "CellMeta")).toBe("Failed after 0.2 s");
  });

  it("says what is hidden, so a folded cell does not look broken", async () => {
    const page = await open(aCell({ options: { hideCode: true, leaveOutOfReport: true } }));

    expect(page.find('[data-test="CellCode"]').exists()).toBe(false);
    expect(page.find(".nb-pill").map((pill) => pill.text())).toEqual(["code hidden", "not in the report"]);
  });

  it("names a Python cell's language and the cluster it runs on", () => {
    expect(kindLabel(aCell({ kind: "python" }), { kind: "local" })).toBe("Python");
    expect(kindLabel(aCell({ kind: "python" }), { kind: "spark" })).toBe("Python · Spark");
    expect(kindLabel(aCell({ kind: "sql" }), { kind: "spark" })).toBe("SQL");
  });

  it("offers no data source on a Python cell", async () => {
    const page = await open(aCell({ kind: "python", data_source_id: null }));

    expect(page.find('[data-test="CellSource"]').exists()).toBe(false);
    expect(editorOf(page).prop("syntax")).toBe("python");
  });
});

describe("running one", () => {
  beforeEach(() => jest.clearAllMocks());

  it("saves what is on the screen before running it", async () => {
    const page = await open(aCell());
    act(() => editorOf(page).prop("onChange")("SELECT 2"));
    page.update();

    await act(async () => {
      page.find('button[data-test="RunCell"]').simulate("click");
    });

    expect(Notebook.saveCell).toHaveBeenCalledWith(5, 1, { source: "SELECT 2" });
    expect(Notebook.runCell).toHaveBeenCalledWith(5, 1);
    expect(Notebook.saveCell.mock.invocationCallOrder[0]).toBeLessThan(Notebook.runCell.mock.invocationCallOrder[0]);
  });

  it("does not save when nothing was typed", async () => {
    const page = await open(aCell());

    await act(async () => {
      page.find('button[data-test="RunCell"]').simulate("click");
    });

    expect(Notebook.saveCell).not.toHaveBeenCalled();
    expect(Notebook.runCell).toHaveBeenCalledWith(5, 1);
  });

  it("offers Stop while it is running, not Run", async () => {
    const page = await open(aCell({ last_run: { state: "running" } }));

    expect(page.find('[data-test="RunCell"]').exists()).toBe(false);
    page.find('button[data-test="StopCell"]').simulate("click");
    expect(Notebook.stop).toHaveBeenCalledWith(5);
  });
});

describe("the line at the right of a running cell", () => {
  afterEach(() => jest.restoreAllMocks());

  it("says where it runs, since when, and counts", () => {
    const started = new Date(2026, 11, 2, 9, 12, 0).getTime();
    jest.spyOn(Date, "now").mockReturnValue(started + 14 * 1000);
    const meta = mount(
      <CellMeta cell={aCell()} state={RUNNING} startedAt={started} dataSources={SOURCES} compute={null} />
    );

    expect(meta.text()).toBe("Running on Warehouse (Trino) since 09:12 · 0:14");
    meta.unmount();
  });

  it("names the compute a Python cell runs on", () => {
    const meta = mount(
      <CellMeta cell={aCell({ kind: "python" })} state={RUNNING} compute={{ name: "Spark (prod)" }} />
    );

    expect(meta.text()).toBe("Running on Spark (prod)");
    meta.unmount();
  });
});

describe("what a SQL cell queries", () => {
  it("names the data source", () => {
    const source = mount(<CellSource cell={aCell()} dataSources={SOURCES} onChange={jest.fn()} />);
    expect(source.find('[data-test="CellSourceName"]').text()).toBe("Warehouse (Trino)");
  });

  it("names the cells above as the control does", () => {
    const source = mount(
      <CellSource cell={aCell({ data_source_id: null })} dataSources={SOURCES} onChange={jest.fn()} />
    );
    expect(source.find('[data-test="CellSourceName"]').text()).toBe("Earlier cells");
  });

  it("does not invent a name for a data source the reader cannot see", () => {
    const source = mount(
      <CellSource cell={aCell({ data_source_id: 77 })} dataSources={SOURCES} onChange={jest.fn()} />
    );
    expect(source.find('[data-test="CellSourceName"]').text()).toBe("A data source you cannot see");
  });

  it("never offers a Spark cluster, which is compute and not something to query", () => {
    expect(queryableSources(SOURCES).map((one) => one.name)).toEqual(["Warehouse (Trino)"]);
  });

  it("is a label, not a control, to a reader", () => {
    const source = mount(<CellSource cell={aCell()} dataSources={SOURCES} canEdit={false} onChange={jest.fn()} />);
    expect(source.find("button").prop("disabled")).toBe(true);
  });
});

describe("the name later cells read it by", () => {
  beforeEach(() => jest.clearAllMocks());

  it("renames on a click, saving what was typed, trimmed", () => {
    const onRename = jest.fn(() => Promise.resolve());
    const handle = mount(<CellHandle cell={aCell()} canEdit onRename={onRename} />);

    handle.find("button").simulate("click");
    const input = handle.find('input[data-test="CellHandleInput"]');
    input.simulate("change", { target: { value: "  orders_2026 " } });
    handle.find("input").simulate("blur");

    expect(onRename).toHaveBeenCalledWith("orders_2026");
  });

  it("abandons the edit on Escape, keeping what was there", () => {
    const onRename = jest.fn(() => Promise.resolve());
    const handle = mount(<CellHandle cell={aCell()} canEdit onRename={onRename} />);

    handle.find("button").simulate("click");
    handle.find("input").simulate("change", { target: { value: "nope" } });
    handle.find("input").simulate("keydown", { key: "Escape" });
    handle.find("input").simulate("blur");

    expect(onRename).not.toHaveBeenCalled();
  });

  it("saves nothing when the name did not change", () => {
    const onRename = jest.fn(() => Promise.resolve());
    const handle = mount(<CellHandle cell={aCell()} canEdit onRename={onRename} />);

    handle.find("button").simulate("click");
    handle.find("input").simulate("blur");

    expect(onRename).not.toHaveBeenCalled();
  });

  it("copies it for a reader, who is often about to write a cell of their own", async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const handle = mount(<CellHandle cell={aCell()} canEdit={false} />);

    await act(async () => {
      handle.find("button").simulate("click");
    });

    expect(handle.find("input").exists()).toBe(false);
    expect(writeText).toHaveBeenCalledWith("orders");
    expect(notification.success).toHaveBeenCalledWith("Copied. Cells below this one read it as orders.");
    // eslint-disable-next-line compat/compat
    delete navigator.clipboard;
  });
});

function rowsOf(n) {
  return Array.from({ length: n }, (unused, i) => ({ id: i + 1, city: `City ${i + 1}` }));
}

const COLUMNS = [
  { name: "id", type: "integer" },
  { name: "city", type: "string" },
];

describe("the output", () => {
  it("shows five rows and says what they are a slice of", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x" })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(7) }, handed_on: 1204 }}
      />
    );

    expect(output.find("tbody tr")).toHaveLength(5);
    expect(output.find('[data-test="CellRows"]').text()).toBe(
      "Showing 5 of 1,204 rows. Later cells read all 1,204 as orders."
    );
    expect(output.find('[data-test="CellColumns"]').text()).toBe("id · city");
    expect(output.find('a[data-test="DownloadCell"]').prop("href")).toBe("api/notebooks/5/cells/1/download");
  });

  it("shows more on request, and says so", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x" })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(7) }, handed_on: 1204 }}
      />
    );

    output.find('button[data-test="ShowMoreRows"]').simulate("click");

    expect(output.find("tbody tr")).toHaveLength(7);
    expect(output.find('[data-test="CellRows"]').text()).toBe(
      "Showing the first 7 of 1,204 rows. Later cells read all 1,204 as orders."
    );
    expect(output.find('button[data-test="ShowMoreRows"]').text()).toBe("Show fewer");
  });

  it("says the whole result is shown when it is", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x" })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(3) } }}
      />
    );

    expect(output.find('[data-test="CellRows"]').text()).toBe("3 rows. Later cells read them as orders.");
    expect(output.find('[data-test="ShowMoreRows"]').exists()).toBe(false);
  });

  it("says a Spark DataFrame was brought back from the cluster", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x", name: "daily", options: { fromSpark: true } })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(3) } }}
      />
    );

    expect(output.find('[data-test="CellRows"]').text()).toBe(
      "A Spark DataFrame, brought back from the cluster: 3 rows. Later cells read it as daily."
    );
  });

  it("shows what the cell printed above its table", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ kind: "python", last_run_at: "x" })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(2) }, printed: "48 week-region rows" }}
      />
    );

    expect(output.find('[data-test="CellPrintedText"]').text()).toBe("48 week-region rows");
    expect(output.find('[data-test="CellTable"]').exists()).toBe(true);
  });

  it("shows only the printing when that is all the cell produced, once", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ kind: "python", last_run_at: "x" })}
        notebookId={5}
        produced="text"
        result={{ data: { columns: [{ name: "output" }], rows: [{ output: "hello" }] }, printed: null }}
      />
    );

    expect(output.find('[data-test="CellPrinted"]').hostNodes()).toHaveLength(1);
    expect(output.find('[data-test="CellPrintedText"]').text()).toBe("hello");
    expect(output.find('[data-test="CellTable"]').exists()).toBe(false);
    expect(output.find('[data-test="DownloadCell"]').exists()).toBe(false);
  });

  it("dims an out of date table and offers no views of numbers about to change", () => {
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x" })}
        notebookId={5}
        produced="table"
        stale
        result={{ data: { columns: COLUMNS, rows: rowsOf(2) } }}
      />
    );

    expect(output.find('[data-test="CellOutputBar"]').exists()).toBe(false);
    expect(output.find('[data-test="CellTable"]').hostNodes().hasClass("is-stale")).toBe(true);
  });

  it("draws the chart the cell has, at its height, and says what it draws", () => {
    const visualization = {
      type: "CHART",
      name: "Revenue",
      options: { globalSeriesType: "column", columnMapping: { week: "x", amount: "y", region: "series" } },
    };
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x", options: { visualization, view: "chart", chartHeight: 236 } })}
        notebookId={5}
        produced="table"
        result={{ data: { columns: COLUMNS, rows: rowsOf(2) } }}
      />
    );

    expect(output.find("MockRenderer").prop("type")).toBe("CHART");
    expect(output.find('[data-test="CellChart"]').hostNodes().prop("style")).toEqual({ height: 236 });
    expect(output.find('[data-test="CellColumns"]').text()).toBe("Bars · amount by week, split by region");
    expect(output.find('[data-test="CellTable"]').exists()).toBe(false);
  });

  it("offers to set up a chart on the Chart tab when there is none, and remembers the tab", () => {
    const onView = jest.fn();
    const onVisualize = jest.fn();
    const output = mount(
      <CellOutput
        cell={aCell({ last_run_at: "x" })}
        notebookId={5}
        produced="table"
        canEdit
        onView={onView}
        onVisualize={onVisualize}
        result={{ data: { columns: COLUMNS, rows: rowsOf(2) } }}
      />
    );

    output.find('button[data-test="OutputTab"]').at(1).simulate("click");

    expect(onView).toHaveBeenCalledWith("chart");
    output.find('button[data-test="AddVisualization"]').simulate("click");
    expect(onVisualize).toHaveBeenCalled();
  });

  it("draws nothing before the rows arrive", () => {
    const output = mount(<CellOutput cell={aCell({ last_run_at: "x" })} notebookId={5} produced="table" />);

    expect(output.html()).toBe(null);
  });
});

describe("the table", () => {
  it("writes numbers the way a query table does, aligned as numbers", () => {
    const table = mount(
      <ResultTable
        columns={[
          { name: "region", type: "string" },
          { name: "revenue", type: "float" },
          { name: "units", type: "integer" },
        ]}
        rows={[{ region: "Ontario", revenue: 91965.68000000001, units: 2540 }]}
      />
    );

    expect(table.find("td").map((td) => td.text())).toEqual(["Ontario", "91,965.68", "2,540"]);
    expect(table.find("td").map((td) => td.hasClass("num"))).toEqual([false, true, true]);
  });

  it("leaves a value that is not a number alone, whatever the column says, and says null", () => {
    const table = mount(<ResultTable columns={[{ name: "n", type: "float" }]} rows={[{ n: "NaN" }, { n: null }]} />);

    expect(table.find("td").map((td) => td.text())).toEqual(["NaN", "null"]);
  });
});

describe("describing a chart", () => {
  it("says the shape, what is measured, by what and split by what", () => {
    expect(
      describeChart({
        type: "CHART",
        options: { globalSeriesType: "line", columnMapping: { day: "x", a: "y", b: "y" } },
      })
    ).toBe("Lines · a, b by day");
  });

  it("falls back to the chart's name for something that is not a chart of series", () => {
    expect(describeChart({ type: "COUNTER", name: "Total" })).toBe("Total");
    expect(describeChart(null)).toBe("");
  });
});

describe("a running cell's code, on one line", () => {
  it("joins whole lines while they fit, then says there is more", () => {
    const source = [
      "SELECT o.order_id, c.region, o.placed_at, o.amount",
      "FROM sales.orders o",
      "JOIN sales.customers c ON c.id = o.customer_id",
      "WHERE o.placed_at >= current_date - INTERVAL '8' WEEK",
    ].join("\n");

    expect(codeLine(source)).toBe("SELECT o.order_id, c.region, o.placed_at, o.amount FROM sales.orders o ...");
  });

  it("shows a short cell whole, and a first line however long", () => {
    expect(codeLine("SELECT 1")).toBe("SELECT 1");
    expect(codeLine(`${"x".repeat(120)}\ny`)).toBe(`${"x".repeat(120)} ...`);
    expect(codeLine("")).toBe("");
  });
});

describe("an error, headline first", () => {
  it("keeps a one-line error as it is", () => {
    expect(splitError("Table not found: orderz")).toEqual({ headline: "Table not found: orderz", trace: null });
  });

  it("leads with the first line of a longer error that is not a traceback", () => {
    expect(splitError("Query failed\ndetail one\ndetail two").headline).toBe("Query failed");
  });

  it("says something even when the error is empty", () => {
    expect(splitError("").headline).toBe("This cell failed.");
  });

  it("leads a traceback with its exception and the line of the cell, not with what was printed after", () => {
    const error = [
      "Traceback (most recent call last):",
      '  File "<cell>", line 2, in <module>',
      '  File "/usr/lib/python3/pandas/core/groupby.py", line 900, in get_grouper',
      "    raise KeyError(gpr)",
      "KeyError: 'regoin'",
      "",
      "48 week-region rows",
    ].join("\n");

    expect(splitError(error).headline).toBe("KeyError: 'regoin'  · line 2");
    expect(splitError(error).trace).toContain("groupby.py");
  });
});

describe("explaining a missing column", () => {
  const orders = {
    name: "orders",
    columns: [{ name: "order_id" }, { name: "region" }, { name: "placed_at" }, { name: "amount" }],
  };
  const customers = { name: "customers", columns: [{ name: "id" }, { name: "regoin" }] };

  it("names the cell read that lacks it, and that cell's columns", () => {
    expect(explainError("KeyError: 'regoin'  · line 2", "orders.groupby(['week', 'regoin'])", [orders])).toBe(
      "orders has no column regoin. Its columns: order_id, region, placed_at, amount."
    );
  });

  it("says nothing it cannot be sure of", () => {
    // Not read by this cell.
    expect(explainError("KeyError: 'regoin'", "x = 1", [orders])).toBeNull();
    // Two cells read lack it: which one was meant is a guess.
    expect(
      explainError("KeyError: 'nope'", "orders.join(customers)", [orders, { ...customers, columns: [{ name: "id" }] }])
    ).toBeNull();
    // Not a missing column at all.
    expect(explainError("ZeroDivisionError: division by zero", "orders", [orders])).toBeNull();
  });

  it("finds the one read cell that lacks it when another has it", () => {
    expect(explainError("KeyError: 'regoin'", "orders.merge(customers)", [orders, customers])).toMatch(
      /^orders has no column regoin\./
    );
  });
});

describe("sizing a chart", () => {
  it("offers a handle to whoever can change the notebook, and saves once on release", () => {
    const onResize = jest.fn();
    const pane = mount(
      <Pane height={300} onResize={onResize} test="CellChart">
        <span />
      </Pane>
    );

    pane.find('[data-test="CellChartHandle"]').simulate("mousedown", { clientY: 100 });
    act(() => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientY: 120 }));
      window.dispatchEvent(new MouseEvent("mousemove", { clientY: 150 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    });

    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(350);
  });

  it("will not be dragged smaller than it can be read", () => {
    const onResize = jest.fn();
    const pane = mount(<Pane height={300} onResize={onResize} min={160} test="CellChart" />);

    pane.find('[data-test="CellChartHandle"]').simulate("mousedown", { clientY: 400 });
    act(() => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientY: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    });

    expect(onResize).toHaveBeenCalledWith(160);
  });

  it("offers a reader no handle", () => {
    const pane = mount(<Pane height={300} test="CellChart" />);
    expect(pane.find('[data-test="CellChartHandle"]').exists()).toBe(false);
  });
});
