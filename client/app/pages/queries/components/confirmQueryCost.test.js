import { mount } from "enzyme";
import Modal from "antd/lib/modal";
import confirmQueryCost from "./confirmQueryCost";

jest.mock("antd/lib/modal", () => ({ confirm: jest.fn() }));

function shown() {
  return Modal.confirm.mock.calls[Modal.confirm.mock.calls.length - 1][0];
}

describe("confirmQueryCost", () => {
  it("shows the engine's figure and runs only when told to", () => {
    const onRun = jest.fn();
    confirmQueryCost({
      dataSourceName: "Warehouse",
      answer: { estimate: { described: "4.2 TB scanned", rows: 10 } },
      onRun,
    });

    const dialog = shown();
    expect(dialog.title).toBe("Run this query?");
    expect(mount(dialog.content).text()).toContain("Warehouse estimates 4.2 TB scanned");
    expect(onRun).not.toHaveBeenCalled();
    dialog.onOk();
    expect(onRun).toHaveBeenCalled();
  });

  it("says what it would cost at the data source's price, where there is one", () => {
    confirmQueryCost({
      dataSourceName: "Trino",
      answer: { estimate: { described: "1.2 TB scanned", rows: 10, priced: "CAD 6.00" } },
      onRun: jest.fn(),
    });
    expect(mount(shown().content).text()).toContain("At this data source's price, that is about CAD 6.00.");

    confirmQueryCost({
      dataSourceName: "Trino",
      answer: { estimate: { described: "1.2 MB scanned", rows: 10, priced: "less than CAD 0.01" } },
      onRun: jest.fn(),
    });
    expect(mount(shown().content).text()).toContain("that is less than CAD 0.01.");
  });

  it("says when there is no estimate, and still offers the run", () => {
    // The box asks to see the cost, not to be stopped from running.
    confirmQueryCost({
      dataSourceName: "Warehouse",
      answer: { estimate: null, reason: "Only one read statement can be estimated." },
      onRun: jest.fn(),
    });

    const dialog = shown();
    expect(dialog.title).toBe("No estimate for this query");
    expect(mount(dialog.content).text()).toContain("Only one read statement can be estimated.");
    expect(dialog.okText).toBe("Run it");
  });
});
