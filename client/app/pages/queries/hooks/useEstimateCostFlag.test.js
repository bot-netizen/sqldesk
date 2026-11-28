import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import useEstimateCostFlag from "./useEstimateCostFlag";

function Probe({ dataSource, onRender }) {
  onRender(useEstimateCostFlag(dataSource));
  return null;
}

function render(dataSource) {
  let last = null;
  mount(<Probe dataSource={dataSource} onRender={(value) => (last = value)} />);
  return () => last;
}

describe("useEstimateCostFlag", () => {
  beforeEach(() => window.localStorage.clear());

  it("is off until the person turns it on, where it is offered", () => {
    const [available, checked] = render({ cost_unit: "bytes", estimate_cost: true })();
    expect(available).toBe(true);
    expect(checked).toBe(false);
  });

  it("is not offered on a source an administrator has not offered it on", () => {
    window.localStorage.setItem("localOptions:estimateCostFirst", "true");
    const [available, checked] = render({ cost_unit: "bytes", estimate_cost: false })();
    expect(available).toBe(false);
    expect(checked).toBe(false);
  });

  it("is not offered where the engine gives no estimate", () => {
    window.localStorage.setItem("localOptions:estimateCostFirst", "true");
    const [available, checked] = render({ cost_unit: null })();
    expect(available).toBe(false);
    expect(checked).toBe(false);
  });

  it("is remembered once turned on", () => {
    const latest = render({ cost_unit: "cost", estimate_cost: true });
    act(() => latest()[2](true));
    expect(latest()[1]).toBe(true);
    expect(render({ cost_unit: "cost", estimate_cost: true })()[1]).toBe(true);
  });
});
