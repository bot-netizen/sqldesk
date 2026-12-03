import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import NotebookPage, { countOf, scrollToCell } from "./Notebook";
import { computeOf, describeSchedule, describeSession, runningFor, sessionOf, summarise } from "./NotebookBar";
import { typeWord } from "./NotebookSidebar";

// A factory inside the mock would be an out-of-scope reference, which jest
// refuses: each test supplies what `get` should answer with.
jest.mock("@/services/notebook", () => ({
  get: jest.fn(() => Promise.resolve({})),
  handoffs: jest.fn(() => Promise.resolve({ handoffs: [] })),
  addCell: jest.fn(() => Promise.resolve({ id: 99 })),
  detach: jest.fn(() => Promise.resolve({ detached: true })),
  session: jest.fn(() => Promise.resolve({ state: "none" })),
  save: jest.fn((id, changes) => Promise.resolve({ id, ...changes })),
  runAll: jest.fn(() => Promise.resolve({ job: { id: "j1" } })),
  runCell: jest.fn(() => Promise.resolve({ job: { id: "j2" } })),
  setSchedule: jest.fn(() => Promise.resolve({})),
  share: jest.fn(() => Promise.resolve({ public_url: "http://x/notebooks/public/abc" })),
  unshare: jest.fn(() => Promise.resolve({ public_url: null })),
}));
jest.mock("@/services/query-result", () => ({ fetchDataFromJob: jest.fn(() => Promise.resolve(1)) }));
jest.mock("@/services/data-source", () => ({ query: jest.fn(() => Promise.resolve([])) }));
jest.mock("@/services/notification", () => ({ success: jest.fn(), warning: jest.fn(), error: jest.fn() }));
// Each has its own suite; here they only have to be in the right place.
jest.mock(
  "./NotebookCell",
  () =>
    function MockCell() {
      return null;
    }
);
jest.mock(
  "./NotebookReport",
  () =>
    function MockReport() {
      return null;
    }
);

const Notebook = require("@/services/notebook");

const NOW = new Date(2026, 11, 2, 9, 15).getTime();
const ago = (minutes) => new Date(NOW - minutes * 60 * 1000).toISOString();

function fixture(extras = {}) {
  return {
    id: 5,
    name: "Weekly revenue by region",
    is_draft: true,
    can_edit: true,
    compute: { data_source_id: null, kind: "local", name: "Local Python", spark_version: null },
    compute_choices: [],
    session: { state: "none" },
    cells: [
      { id: 10, name: null, kind: "text", position: 0, source: "## Weekly revenue by region\nWhy.", options: {} },
      { id: 1, name: "orders", kind: "sql", position: 1, source: "SELECT 1", data_source_id: 3, options: {} },
      { id: 2, name: "by_region", kind: "python", position: 2, source: "x", options: {} },
    ],
    ...extras,
  };
}

/*
  Mounted, not shallow. Enzyme's shallow renderer does not run `useEffect`,
  so a page that loads what it shows in one would never load anything.
*/
async function open(notebook = fixture()) {
  Notebook.get.mockResolvedValue(notebook);
  let page;
  await act(async () => {
    page = mount(<NotebookPage notebookId={5} />);
  });
  page.update();
  return page;
}

const textOf = (page, test) => page.find(`[data-test="${test}"]`).hostNodes().text();

describe("opening a notebook", () => {
  beforeEach(() => jest.clearAllMocks());

  it("fetches it once and draws its name, cells and text", async () => {
    const page = await open();

    expect(Notebook.get).toHaveBeenCalledWith(5);
    expect(textOf(page, "NotebookName")).toBe("Weekly revenue by region");
    expect(page.find("MockCell").map((cell) => cell.prop("cell").name)).toEqual(["orders", "by_region"]);
    expect(page.find('[data-test="TextCell"]').hostNodes()).toHaveLength(1);
  });

  it("starts nothing on the way in: no session is asked for when none is running", async () => {
    await open();

    expect(Notebook.session).not.toHaveBeenCalled();
  });

  it("says what a notebook is for when it is empty", async () => {
    const page = await open(fixture({ cells: [] }));

    expect(textOf(page, "NotebookEmpty")).toContain("A notebook is for work one SELECT cannot hold.");
  });

  it("shows the message rather than the page when it cannot be opened", async () => {
    Notebook.get.mockRejectedValue(new Error("404"));
    let page;
    await act(async () => {
      page = mount(<NotebookPage notebookId={5} />);
    });
    page.update();

    expect(page.text()).toContain("This notebook could not be opened.");
    expect(page.find('[data-test="NotebookPage"]').exists()).toBe(false);
  });
});

describe("the outline", () => {
  beforeEach(() => jest.clearAllMocks());

  it("lists a text cell by its heading and code cells by name", async () => {
    const page = await open();

    expect(textOf(page, "OutlineHeading")).toBe("Weekly revenue by region");
    expect(page.find('[data-test="OutlineName"]').map((one) => one.text())).toEqual(["orders", "by_region"]);
    expect(page.find('[data-test="OutlineWhen"]').map((one) => one.text())).toEqual(["not run", "not run"]);
  });

  it("marks the first code cell as the one selected, before anything is clicked", async () => {
    const page = await open();

    const items = page.find('button[data-test="OutlineItem"]');
    expect(items.map((item) => item.hasClass("is-current"))).toEqual([false, true, false]);
  });

  it("jumps to the cell rather than navigating to it", async () => {
    const page = await open();
    const target = document.createElement("section");
    target.id = "cell-2";
    target.scrollIntoView = jest.fn();
    document.body.appendChild(target);

    page.find('button[data-test="OutlineItem"]').at(2).simulate("click");
    page.update();

    expect(target.scrollIntoView).toHaveBeenCalled();
    expect(page.find('button[data-test="OutlineItem"]').at(2).hasClass("is-current")).toBe(true);
    target.remove();
  });
});

describe("adding a cell", () => {
  beforeEach(() => jest.clearAllMocks());

  it("appends from the bar at the bottom, without a position", async () => {
    const page = await open();

    await act(async () => {
      page.find('button[data-test="AddCellKind"]').at(1).simulate("click");
    });

    expect(Notebook.addCell).toHaveBeenCalledWith(5, { kind: "python" });
  });

  it("puts an insert between each pair of cells, and none above the first", async () => {
    const page = await open();

    expect(page.find('[data-test="InsertCell"]').hostNodes()).toHaveLength(2);
  });

  it("sends somebody who wants Scala on Local Python to the compute chip", async () => {
    const page = await open();

    await act(async () => {
      page.find('button[data-test="InsertCellButton"]').at(0).simulate("click");
    });
    page.update();
    expect(page.find('[data-test="AddCellMenu"]').hostNodes()).toHaveLength(1);

    await act(async () => {
      page.find('a[data-test="ChangeCompute"]').simulate("click");
    });
    page.update();

    expect(page.find('button[data-test="ComputeChip"]').prop("aria-expanded")).toBe(true);
    expect(page.find('[data-test="ComputePopover"]').hostNodes()).toHaveLength(1);
  });

  it("offers a reader no way to add one", async () => {
    const page = await open(fixture({ can_edit: false }));

    expect(page.find('[data-test="InsertCell"]').exists()).toBe(false);
    expect(page.find('[data-test="AddBar"]').exists()).toBe(false);
  });
});

describe("the header's actions", () => {
  beforeEach(() => jest.clearAllMocks());

  it("does not offer Run all when there is no code to run", async () => {
    const text = fixture().cells[0];
    const page = await open(fixture({ cells: [text] }));

    expect(page.find('button[data-test="RunAll"]').prop("disabled")).toBe(true);
  });

  it("runs every cell as one job, not one call per cell", async () => {
    const page = await open();

    await act(async () => {
      page.find('button[data-test="RunAll"]').simulate("click");
    });

    expect(Notebook.runAll).toHaveBeenCalledTimes(1);
    expect(Notebook.runCell).not.toHaveBeenCalled();
  });

  it("leaves a failure to the cell that failed, with no toast covering it", async () => {
    const page = await open();
    const { fetchDataFromJob } = require("@/services/query-result");
    const notification = require("@/services/notification");
    const failed = fixture();
    failed.cells[2] = {
      ...failed.cells[2],
      last_run_at: ago(0),
      last_run: {
        state: "failed",
        error: "Traceback (most recent call last):\n  File \"<cell>\", line 2\nKeyError: 'regoin'",
      },
    };
    fetchDataFromJob.mockRejectedValueOnce(new Error("by_region failed: Traceback (most recent call last): ..."));
    Notebook.get.mockResolvedValue(failed);

    await act(async () => {
      page.find('button[data-test="RunAll"]').simulate("click");
    });

    expect(notification.error).not.toHaveBeenCalled();
  });

  it("says so when the run was lost and no cell shows why", async () => {
    const page = await open();
    const { fetchDataFromJob } = require("@/services/query-result");
    const notification = require("@/services/notification");
    fetchDataFromJob.mockRejectedValueOnce(new Error("The job was lost."));

    await act(async () => {
      page.find('button[data-test="RunAll"]').simulate("click");
    });

    expect(notification.error).toHaveBeenCalledWith("The job was lost.");
  });

  it("renames the notebook by clicking its name", async () => {
    const page = await open();

    page.find("span.nb-name-edit").simulate("click");
    const input = page.find('input[data-test="NotebookNameInput"]');
    input.simulate("change", { target: { value: "Monday revenue" } });
    await act(async () => {
      page.find('input[data-test="NotebookNameInput"]').simulate("blur");
    });

    expect(Notebook.save).toHaveBeenCalledWith(5, { name: "Monday revenue" });
  });

  it("keeps the old name when the box is emptied", async () => {
    const page = await open();

    page.find("span.nb-name-edit").simulate("click");
    page.find('input[data-test="NotebookNameInput"]').simulate("change", { target: { value: "  " } });
    await act(async () => {
      page.find('input[data-test="NotebookNameInput"]').simulate("blur");
    });

    expect(Notebook.save).not.toHaveBeenCalled();
  });

  it("publishes a draft, and offers no Publish once it is published", async () => {
    const page = await open();
    await act(async () => {
      page.find('button[data-test="PublishNotebook"]').simulate("click");
    });
    expect(Notebook.save).toHaveBeenCalledWith(5, { is_draft: false });

    const published = await open(fixture({ is_draft: false }));
    expect(published.find('[data-test="PublishNotebook"]').exists()).toBe(false);
    expect(published.find('[data-test="NotebookDraft"]').exists()).toBe(false);
  });

  it("switches to the report and back", async () => {
    const page = await open();

    page.find('button[data-test="ViewReport"]').simulate("click");
    page.update();
    expect(page.find("MockReport").exists()).toBe(true);
    expect(page.find('[data-test="NotebookCells"]').exists()).toBe(false);
  });
});

describe("the summary under the name", () => {
  const me = { id: 1 };

  it("counts the cells, says who ran it last and who can see it", () => {
    const cells = [
      { id: 1, kind: "sql", last_run_at: ago(10), last_run: { user: { id: 2, name: "Priya" } } },
      { id: 2, kind: "python", last_run_at: ago(3), last_run: { user: { id: 1, name: "Dev" } } },
    ];
    expect(summarise({ is_draft: true }, cells, NOW, me)).toBe(
      "2 cells · last run 3 min ago by you · nobody else can see a draft"
    );
    expect(summarise({ is_draft: false }, cells.slice(0, 1), NOW, me)).toBe(
      "1 cell · last run 10 min ago by Priya · published"
    );
  });

  it("says a notebook has not run yet, unless there is nothing in it to run", () => {
    expect(summarise({ is_draft: true }, [{ id: 1, kind: "sql" }], NOW, me)).toBe(
      "1 cell · not run yet · nobody else can see a draft"
    );
    expect(summarise({ is_draft: true }, [{ id: 1, kind: "text" }], NOW, me)).toBe(
      "1 cell · nobody else can see a draft"
    );
  });
});

describe("describing a schedule", () => {
  it("says so when there is none", () => {
    expect(describeSchedule({ schedule: null })).toBe("This notebook runs only when somebody asks.");
  });

  it("carries the expression, so it can be checked", () => {
    expect(describeSchedule({ schedule: "0 6 * * 1" })).toContain("`0 6 * * 1`");
  });

  it("admits when it has never run on its own", () => {
    expect(describeSchedule({ schedule: "0 6 * * 1" })).toContain("It has not run on its own yet.");
  });

  it("says a failing schedule is backing off, which is why it looks quiet", () => {
    expect(describeSchedule({ schedule: "0 6 * * 1", schedule_failures: 2 })).toContain("retried further apart");
  });
});

describe("where Python runs", () => {
  it("is the install's own Python when the API does not say", () => {
    expect(computeOf({})).toEqual(expect.objectContaining({ kind: "local", name: "Local Python" }));
  });

  it("reads a session the old way, from whether the interpreter is attached", () => {
    expect(sessionOf({ interpreter: { attached: true } }, null)).toEqual({ state: "ready" });
    expect(sessionOf({ interpreter: { attached: false } }, null)).toEqual({ state: "none" });
    expect(sessionOf({ session: { state: "starting" } }, null)).toEqual({ state: "starting" });
    expect(sessionOf({ session: { state: "none" } }, { state: "ready" })).toEqual({ state: "ready" });
  });

  const local = { kind: "local", name: "Local Python" };
  const spark = { kind: "spark", name: "Spark (prod)" };

  it("says, in a few words, what the session is doing", () => {
    expect(describeSession(local, { state: "none" }).text).toBe("Starts when a Python cell runs");
    expect(describeSession(local, { state: "ready", memory_mb: 410.2 }).text).toBe("Ready · 410 MB");
    expect(describeSession(spark, { state: "ready", spark_version: "4.0.1" }).text).toBe("Ready · Spark 4.0.1");
    expect(describeSession(spark, { state: "starting", starting_seconds: 12, usual_start_seconds: 40 }).text).toBe(
      "Starting · 12 s, usually about 40 s"
    );
    expect(describeSession(local, { state: "running", running_cell: "daily", running_seconds: 14 }).text).toBe(
      "Running daily · 0:14"
    );
    expect(describeSession(local, { state: "stopped", stopped_reason: "idle", idle_stop_minutes: 30 }).text).toBe(
      "Stopped after 30 min idle"
    );
  });

  it("tells a session that never came up from one that died once it was up", () => {
    expect(describeSession(spark, { state: "failed", failed_at: "start", error: "refused" }).text).toBe(
      "Couldn't start"
    );
    expect(describeSession(spark, { state: "failed", failed_at: "run", error: "out of memory" }).text).toBe(
      "Stopped unexpectedly"
    );
  });
});

describe("how big a notebook is", () => {
  it("counts data sources once however many cells use them", () => {
    expect(countOf([{ data_source_id: 3 }, { data_source_id: 3 }, { data_source_id: null }])).toEqual({
      cells: 3,
      dataSources: 1,
    });
  });
});

describe("jumping to a cell", () => {
  it("does nothing for a cell that is not on the page", () => {
    expect(() => scrollToCell(12345)).not.toThrow();
  });
});

describe("runningFor", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");

  it("says how long the session has been up, as Compute.dc.html does", () => {
    expect(runningFor("2026-12-03T11:48:00Z", now)).toBe("Running for 12 min.");
  });

  it("says under a minute for one just started", () => {
    expect(runningFor("2026-12-03T11:59:30Z", now)).toBe("Running for under a minute.");
  });

  it("says nothing without a start", () => {
    expect(runningFor(null, now)).toBe(null);
  });
});

describe("typeWord", () => {
  it("uses SidebarData's words for a column's type", () => {
    expect(["integer", "float", "string", "datetime"].map(typeWord)).toEqual(["int", "decimal", "text", "timestamp"]);
  });

  it("leaves a type it has no word for as it is", () => {
    expect(typeWord("boolean")).toBe("boolean");
  });
});
