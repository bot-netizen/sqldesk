import React from "react";
import { mount } from "enzyme";
import { act } from "react-dom/test-utils";
import {
  AlignedRow,
  AlignedRows,
  Chip,
  KeyValues,
  LabelWithInfo,
  LineChart,
  Meter,
  StatTile,
  linePoints,
  scaleFor,
} from ".";

describe("the shared page pieces", () => {
  it("scales a chart to the larger of its values and its limit", () => {
    expect(scaleFor([{ values: [1, 3, 2] }], 8)).toBe(8);
    expect(scaleFor([{ values: [1, 11, 2] }], 8)).toBe(11);
    expect(scaleFor([{ values: [] }], null)).toBe(1);
  });

  it("draws a line from the bottom up, clipped at the top", () => {
    const points = linePoints([0, 4, 99], 4, 100, 50).split(" ");
    expect(points).toHaveLength(3);
    const ys = points.map((p) => Number(p.split(",")[1]));
    expect(ys[0]).toBeGreaterThan(ys[1]);
    expect(ys[1]).toBe(ys[2]);
  });

  it("draws the limit and a marker for each refusal", () => {
    const chart = mount(
      <LineChart series={[{ name: "all", values: [1, 2, 3], color: "#000" }]} limit={4} markers={[1]} label="usage" />
    );
    expect(chart.find("polyline")).toHaveLength(1);
    expect(chart.find("circle")).toHaveLength(1);
    expect(chart.text()).toContain("limit 4");
  });

  it("fills a meter to each part's share and says so", () => {
    const meter = mount(
      <Meter
        segments={[
          { value: 3, color: "#000" },
          { value: 1, color: "#111" },
        ]}
        total={8}
      />
    );
    const widths = meter.find(".kit-meter__segment").map((s) => s.prop("style").width);
    expect(widths).toEqual(["37.5%", "12.5%"]);
    expect(meter.find("[role='img']").prop("aria-label")).toBe("50%");
  });

  it("makes a selectable row a pressed button, and a plain one a div", () => {
    const onSelect = jest.fn();
    const rows = mount(
      <AlignedRows columns="1fr 1fr" header={["A", "B"]}>
        <AlignedRow onSelect={onSelect} selected>
          <span>a</span>
          <span>b</span>
        </AlignedRow>
        <AlignedRow>
          <span>c</span>
          <span>d</span>
        </AlignedRow>
      </AlignedRows>
    );
    const button = rows.find("button");
    expect(button.prop("aria-pressed")).toBe("true");
    button.simulate("click");
    expect(onSelect).toHaveBeenCalled();
    expect(rows.find("div.kit-rows__row")).toHaveLength(1);
  });

  it("renders tiles, chips and key-values", () => {
    const page = mount(
      <div>
        <StatTile label="Slots in use" value="7" unit="of 12" tone="warning" />
        <Chip tone="critical">Stopped</Chip>
        <KeyValues items={[{ k: "Version", v: "0.8.7" }]} />
      </div>
    );
    expect(page.find(".kit-stat--warning")).toHaveLength(1);
    expect(page.find(".kit-chip--critical").text()).toBe("Stopped");
    expect(page.find("dd").text()).toBe("0.8.7");
  });
});

describe("the info mark", () => {
  test("is a button that says what it is about, and shows its text when pressed", async () => {
    const wrapper = mount(
      <LabelWithInfo info="With 8 slots, at most 8 queries run at once.">Query slots</LabelWithInfo>
    );
    const button = wrapper.find("button.kit-info");

    expect(button.prop("aria-label")).toBe("About query slots");
    await act(async () => {
      button.simulate("click");
    });
    wrapper.update();
    expect(document.body.textContent).toContain("With 8 slots, at most 8 queries run at once.");
    wrapper.unmount();
  });
});
