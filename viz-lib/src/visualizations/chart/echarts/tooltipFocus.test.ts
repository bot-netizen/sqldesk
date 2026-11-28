import { buildTooltipFormatter, tooltipRow } from "./buildOption";
import { createFocusTracker, drawnY, focusedFromItems, followCursor } from "./followCursor";

/*
  The row under the cursor, in the tooltip.

  Reported from a stacked area of spend by data centre: eight series, the
  hovered band correctly lifted out of the plot, and a tooltip listing all
  eight in identical weight -- so reading the number you hovered for meant
  matching a colour swatch against a band.

  Two things have to hold for the mark to be right, and they are tested
  separately because they fail separately: the row has to be *marked*, and it
  has to be the *right* row on a chart whose series are stacked.
*/

const OPTIONS = { series: {}, numberFormat: "0,0.00", percentFormat: "0.00%" };

function items(count: number, at = 0) {
  return Array.from({ length: count }, (_unused, i) => ({
    seriesIndex: i,
    seriesName: `series ${i}`,
    dataIndex: at,
    marker: "",
    color: `#00000${i}`,
    axisValueLabel: "x",
    value: [at, i * 10],
  }));
}

describe("tooltipRow", () => {
  it("marks the focused row and leaves the rest alone", () => {
    expect(tooltipRow("body", true, "#ff0000")).toContain("font-weight:700");
    expect(tooltipRow("body", false, "#ff0000")).not.toContain("font-weight:700");
  });

  it("carries the series colour as a rule rather than colouring the text", () => {
    const row = tooltipRow("body", true, "#ff0000");
    expect(row).toContain("border-left:3px solid #ff0000");
    // Colouring the text itself would make a pale series harder to read, not
    // easier, which is the opposite of what was asked for.
    expect(row).not.toContain("color:#ff0000;");
  });

  it("reserves the rule's width on every row, so the list does not shift", () => {
    // A focused row that was 3px wider than its neighbours would nudge the
    // whole tooltip sideways as the cursor moved down it.
    expect(tooltipRow("body", false)).toContain("border-left:3px solid transparent");
    expect(tooltipRow("body", true, "#abc")).toContain("padding:1px 5px");
    expect(tooltipRow("body", false)).toContain("padding:1px 5px");
  });

  it("escapes a colour it is handed", () => {
    expect(tooltipRow("body", true, '"><script>alert(1)</script>')).not.toContain("<script>");
  });
});

describe("the tooltip formatter, asked which row is focused", () => {
  it("marks exactly one row, the one the tracker names", () => {
    const focus = { focusedFrom: () => 2 };
    const html = buildTooltipFormatter(OPTIONS, false, null, focus)(items(4));

    const bold = html.split("<div").filter((chunk: string) => chunk.includes("font-weight:700"));
    expect(bold).toHaveLength(1);
    expect(bold[0]).toContain("series 2");
  });

  it("marks nothing when the cursor is near no line", () => {
    const html = buildTooltipFormatter(OPTIONS, false, null, { focusedFrom: () => null })(items(4));
    expect(html).not.toContain("font-weight:700");
  });

  it("marks nothing when no tracker is wired in at all", () => {
    // Every other caller of buildOption -- the tests, the thumbnailer -- gets
    // the tooltip it always had.
    const html = buildTooltipFormatter(OPTIONS, false, null)(items(4));
    expect(html).not.toContain("font-weight:700");
    expect(html).toContain("series 0");
  });

  it("still renders every row when the tracker throws", () => {
    const focus = {
      focusedFrom: () => {
        throw new Error("chart disposed");
      },
    };
    const html = buildTooltipFormatter(OPTIONS, false, null, focus)(items(3));
    expect(html).toContain("series 0");
    expect(html).toContain("series 2");
    expect(html).not.toContain("font-weight:700");
  });

  it("leaves a single-item tooltip alone", () => {
    // A pie or a box has one thing under the pointer; there is nothing to
    // pick out, and `params` is not an array there.
    const one = items(1)[0];
    const html = buildTooltipFormatter(OPTIONS, false, null, { focusedFrom: () => 0 })(one);
    expect(html).not.toContain("font-weight:700");
  });
});

describe("drawnY", () => {
  function chartWith(points: number[] | null, itemLayout?: any) {
    return {
      getModel: () => ({
        getSeriesByIndex: () => ({
          getData: () => ({
            getLayout: (key: string) => (key === "points" ? points : null),
            getItemLayout: () => itemLayout,
          }),
        }),
      }),
      convertToPixel: () => [0, 999],
    };
  }

  it("reads the drawn position out of the point array", () => {
    // [x0,y0, x1,y1, x2,y2] -- dataIndex 2 is y = 300.
    expect(drawnY(chartWith([0, 100, 10, 200, 20, 300]), 0, 2)).toBe(300);
  });

  it("is the stacked position, not the raw value", () => {
    /*
      This is the whole reason the point array is read rather than the value
      converted. `pointsLayout` substitutes the stack result dimension before
      projecting, so a band in a stacked area is drawn at its cumulative
      height. A chart whose series each report 10 but are drawn at 100, 200
      and 300 is exactly the stacked case, and measuring the cursor against
      the raw 10 would pick a line that is nowhere on screen.
    */
    const stacked = chartWith([0, 100, 10, 200, 20, 300]);
    expect(drawnY(stacked, 0, 1, [10, 10])).toBe(200);
    expect(drawnY(stacked, 0, 1, [10, 10])).not.toBe(999);
  });

  it("measures a bar from its far end, not its base", () => {
    // ECharts lays an upward bar out from its base: y is the bottom and the
    // height is negative. Reading y measured every bar from where it starts,
    // which on a stacked bar is the top of the segment beneath it.
    expect(drawnY(chartWith(null, { x: 5, y: 300, width: 3, height: -100 }), 0, 0)).toBe(200);
    // A negative value hangs below the axis, and its far end is the bottom.
    expect(drawnY(chartWith(null, { x: 5, y: 300, width: 3, height: 50 }), 0, 0)).toBe(350);
  });

  it("falls back to converting the raw point when there is no layout at all", () => {
    expect(drawnY(chartWith(null, null), 0, 0, [1, 2])).toBe(999);
  });

  it("returns null rather than throwing on a disposed chart", () => {
    const dead = {
      getModel: () => {
        throw new Error("disposed");
      },
      convertToPixel: () => {
        throw new Error("disposed");
      },
    };
    expect(drawnY(dead, 0, 0, [1, 2])).toBeNull();
  });
});

describe("focusedFromItems", () => {
  // Three series drawn at y = 100, 200 and 300.
  const chart = {
    getModel: () => ({
      getSeriesByIndex: (i: number) => ({
        getData: () => ({
          getLayout: () => [0, (i + 1) * 100],
          getItemLayout: () => null,
        }),
      }),
    }),
    convertToPixel: () => null,
  };

  it("picks the series the cursor is nearest", () => {
    expect(focusedFromItems(chart, items(3), 205)).toBe(1);
    expect(focusedFromItems(chart, items(3), 95)).toBe(0);
  });

  it("picks nothing when the cursor is far from every line", () => {
    expect(focusedFromItems(chart, items(3), 900)).toBeNull();
  });
});

describe("the tracker", () => {
  it("answers nothing until a chart has installed a resolver", () => {
    const focus = createFocusTracker();
    focus.cursorY = 100;
    expect(focus.focusedFrom(items(3))).toBeNull();
  });

  it("answers nothing while the cursor is off the chart", () => {
    const focus = createFocusTracker();
    focus.resolve = () => 1;
    focus.cursorY = null;
    expect(focus.focusedFrom(items(3))).toBeNull();
  });

  it("answers nothing on a chart with a single series", () => {
    // There is nothing to tell apart, so marking the only row would be noise.
    const focus = createFocusTracker();
    focus.resolve = () => 0;
    focus.cursorY = 10;
    expect(focus.focusedFrom(items(1))).toBeNull();
  });

  it("answers from the resolver once both are set", () => {
    const focus = createFocusTracker();
    focus.resolve = () => 2;
    focus.cursorY = 10;
    expect(focus.focusedFrom(items(3))).toBe(2);
  });
});

/*
  Reported on a stacked bar of queries per user, 28 Nov 2026: the cursor on
  the red segment, the tooltip bolding the green one stacked above it.
*/
describe("a stacked bar", () => {
  // Pixels: blue 250-300 at the bottom, red 50-250 above it, green 10-50 on top.
  const rects = [
    { x: 100, y: 300, width: 40, height: -50 },
    { x: 100, y: 250, width: 40, height: -200 },
    { x: 100, y: 50, width: 40, height: -40 },
  ];
  function barChart(layouts: any[], sideways = false) {
    return {
      getModel: () => ({
        getSeriesByIndex: (i: number) => ({
          getBaseAxis: () => ({ isHorizontal: () => !sideways }),
          getData: () => ({ getLayout: () => null, getItemLayout: () => layouts[i] }),
        }),
      }),
      convertToPixel: () => null,
    };
  }

  it("names the segment the cursor is on, even next to the one above", () => {
    // y = 60 is inside red, 10px from the line it shares with green.
    expect(focusedFromItems(barChart(rects), items(3), 60, 120)).toBe(1);
    expect(focusedFromItems(barChart(rects), items(3), 240, 120)).toBe(1);
    expect(focusedFromItems(barChart(rects), items(3), 30, 120)).toBe(2);
    expect(focusedFromItems(barChart(rects), items(3), 280, 120)).toBe(0);
  });

  it("still names it with the cursor beside the bar in the same column", () => {
    // An axis tooltip follows the whole band, not just the bar's width.
    expect(focusedFromItems(barChart(rects), items(3), 60, 10)).toBe(1);
  });

  it("falls back to the nearest end above the top of the stack", () => {
    expect(focusedFromItems(barChart(rects), items(3), 0, 120)).toBe(2);
    expect(focusedFromItems(barChart(rects), items(3), -200, 120)).toBeNull();
  });

  it("on grouped bars, names the one the cursor is over", () => {
    // Side by side from the same base: the cursor is inside the height of
    // both, and over the second.
    const grouped = [
      { x: 100, y: 300, width: 20, height: -200 },
      { x: 120, y: 300, width: 20, height: -250 },
    ];
    expect(focusedFromItems(barChart(grouped), items(2), 200, 130)).toBe(1);
    expect(focusedFromItems(barChart(grouped), items(2), 200, 110)).toBe(0);
  });

  it("on its side, measures along x", () => {
    // Bars run left to right from x = 0: blue 0-50, red 50-250, green 250-290.
    const sideways = [
      { x: 0, y: 100, width: 50, height: 40 },
      { x: 50, y: 100, width: 200, height: 40 },
      { x: 250, y: 100, width: 40, height: 40 },
    ];
    expect(focusedFromItems(barChart(sideways, true), items(3), 120, 240)).toBe(1);
    expect(focusedFromItems(barChart(sideways, true), items(3), 120, 260)).toBe(2);
  });
});

describe("moving up a column", () => {
  /*
    ECharts reuses the tooltip's HTML while the x under the pointer stays the
    same, so the formatter is not called again as the cursor climbs a column:
    the row bold on the way in stayed bold. The formatter leaves a redraw
    behind, and the cursor uses it.
  */
  const rects = [
    { x: 100, y: 300, width: 40, height: -50 },
    { x: 100, y: 250, width: 40, height: -200 },
    { x: 100, y: 50, width: 40, height: -40 },
  ];

  function liveChart() {
    const zrHandlers: Record<string, (event: any) => void> = {};
    const actions: any[] = [];
    const chart = {
      getZr: () => ({ on: (name: string, fn: any) => (zrHandlers[name] = fn), off: () => undefined }),
      on: () => undefined,
      off: () => undefined,
      dispatchAction: (action: any) => actions.push(action),
      getOption: () => ({ series: [{}, {}, {}] }),
      getModel: () => ({
        getSeriesByIndex: (i: number) => ({
          getBaseAxis: () => ({ isHorizontal: () => true }),
          getData: () => ({ getLayout: () => null, getItemLayout: () => rects[i] }),
        }),
      }),
      convertToPixel: () => null,
    };
    return { chart, zrHandlers, actions };
  }

  it("redraws the tooltip with the new row bold and lights the same series", () => {
    const { chart, zrHandlers, actions } = liveChart();
    const focus = createFocusTracker();
    followCursor(chart, focus);
    const format = buildTooltipFormatter(OPTIONS, false, null, focus);
    const redrawn: string[] = [];

    // Into the column at the top, over green.
    zrHandlers.mousemove({ offsetX: 120, offsetY: 30 });
    const first = format(items(3), "ticket-1", (ticket: string, html: string) => {
      expect(ticket).toBe("ticket-1");
      redrawn.push(html);
    });
    expect(first.split("<div").filter((c: string) => c.includes("font-weight:700"))[0]).toContain("series 2");

    // Down into red, same x: ECharts would not call the formatter again.
    zrHandlers.mousemove({ offsetX: 120, offsetY: 100 });
    expect(redrawn).toHaveLength(1);
    expect(redrawn[0].split("<div").filter((c: string) => c.includes("font-weight:700"))[0]).toContain("series 1");
    expect(actions[actions.length - 1]).toEqual({ type: "highlight", seriesIndex: 1 });

    // Moving within red redraws nothing more.
    zrHandlers.mousemove({ offsetX: 120, offsetY: 120 });
    expect(redrawn).toHaveLength(1);
  });

  it("forgets the tooltip when the cursor leaves the chart", () => {
    const { chart, zrHandlers } = liveChart();
    const focus = createFocusTracker();
    followCursor(chart, focus);
    const format = buildTooltipFormatter(OPTIONS, false, null, focus);
    zrHandlers.mousemove({ offsetX: 120, offsetY: 30 });
    format(items(3), "t", () => undefined);
    zrHandlers.globalout({});
    expect(focus.items).toBeNull();
    expect(focus.rerender).toBeNull();
  });
});
