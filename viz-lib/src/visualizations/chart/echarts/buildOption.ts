import escapeHtml from "@/lib/escapeHtml";
import { each, extend, filter, flatMap, isNil, map, max, min, range, reduce, some, sortBy, uniq } from "lodash";
import { AllColorPaletteArrays, resolveColorScheme } from "@/visualizations/ColorPalette";
import { createNumberFormatter, formatSimpleTemplate } from "@/lib/value-format";
import chooseTextColorForBackground from "@/lib/chooseTextColorForBackground";
import {
  cleanNumber,
  echartsAxisType,
  getSeriesAxisIndex,
  normalizeX,
  seriesId,
  sortCategories,
  timeAxisFormatter,
  timeAxisInterval,
  timeAxisTicks,
  timePointerFormatter,
  timeSpan,
} from "./utils";
import { DEFAULT_HEAT_RAMP, HEAT_RAMPS } from "./heatRamps";
import { SANS } from "@/visualizations/shared/valueOptions";
import { buildBoxSeries } from "./boxplot";
import { BAR_LAYOUT, barCentreOffset, buildErrorBarSeries } from "./errorBars";
import { applyWindow, addReferences, zoomComponents } from "./references";
import { ECHARTS_MOTION } from "@/visualizations/shared/motion";
import { dashPattern } from "../lineDash";
import { measureAxisIndex, panelBoxes, panelCount, seriesPanel } from "../panels";
import { Rollup, addToRollup, finishRollup, rollupMode, startRollup } from "../rollup";

/** What ECharts asks for on a value axis when nobody tells it otherwise. */
const ECHARTS_SPLIT_NUMBER = 5;

/** Roughly what the x axis takes out of the plot: labels, tick and gap. */
const X_AXIS_HEIGHT = 24;

/** What the axis name below the plot needs beyond the labels' own room. */
const X_AXIS_NAME_ROOM = 18;

/** Below this, labels stop reading as a scale and start reading as a stack. */
const LABEL_BREATHING_ROOM = 55;

/**
 * How many intervals a value axis should be cut into.
 *
 * ECharts asks for five whatever the height, so a widget two rows tall ends
 * up with six labels a dozen pixels apart. This only ever takes labels away:
 * a tall chart hits the cap and looks exactly as it did before, and a chart
 * that has not been measured yet is left alone entirely.
 */
export function valueAxisSplitNumber(plotHeight: number): number | undefined {
  if (!plotHeight || plotHeight <= 0) {
    return undefined;
  }
  return Math.min(ECHARTS_SPLIT_NUMBER, Math.max(2, Math.round(plotHeight / LABEL_BREATHING_ROOM)));
}

// Deliberately free of any `echarts` import. Keeping the option builder pure
// means it is unit-testable without a canvas, and without Jest having to
// transform ECharts' ESM build.

export interface BuiltOption {
  option: any;
  /**
   * The shape of the chart: its series and its categories. When this is
   * unchanged between renders, new data can be merged in and ECharts animates
   * from the old values to the new ones. When it changes, the points no longer
   * mean the same thing and merging would tween between unrelated values.
   */
  signature: string;
}

const AXIS_LABEL_LIMIT = 120;

/**
 * Past this many bars, a label each is not legible at any angle, so ECharts
 * goes back to showing the ones that fit. Mush helps nobody.
 */
export const MAX_LABELLED_CATEGORIES = 50;

/**
 * How far to tip the category labels so all of them fit.
 *
 * Showing every label means they can collide, and ECharts will not rotate on
 * its own. This is an estimate from the labels themselves -- roughly seven
 * pixels a character at the default font -- because the real width of the
 * chart is not known until it is drawn.
 *
 * 45 degrees and nothing steeper: tried against the real renderer, upright
 * labels collide well before that, and at 90 they read bottom-to-top, which is
 * worse than tilted even though it packs tighter.
 */
export function categoryLabelRotation(categories: any[]): number {
  const needed = reduce(categories, (total, category) => total + Math.min(String(category).length, 20) * 7 + 12, 0);
  return needed > 700 ? 45 : 0;
}

/**
 * The min and max somebody typed into the axis editor, if they typed any.
 *
 * The editor has written `rangeMin` and `rangeMax` into the options since the
 * fork and **nothing ever read them**, so setting either did nothing at all --
 * on every chart type, not only the bubble chart it was noticed on.
 *
 * `isFinite` rather than a truthiness check, because 0 is a perfectly ordinary
 * bound and the obvious `axisOptions.rangeMin ? ...` would drop it. Each side
 * is independent: a minimum of 0 with no maximum leaves the top automatic,
 * which is what somebody pinning an axis to zero actually wants.
 */
/** An axis title, however it was saved. */
function nameOf(axisOptions: any) {
  if (!axisOptions || !axisOptions.title) {
    return undefined;
  }
  return axisOptions.title.text || axisOptions.title || undefined;
}

/**
 * Room for a rotated axis name, outside whatever the labels take.
 *
 * `containLabel` reserves space for the tick *labels* and not for the axis
 * name, which ECharts draws `nameGap` further out again -- so on a chart whose
 * labels are short ("0", "25", "50") the name was simply cut off by the edge
 * of the canvas. Matching `nameGap` guarantees it lands inside, at the cost of
 * that much plot width on a chart that has a title to show.
 */
const AXIS_NAME_ROOM = 36;

function bounds(axisOptions: any) {
  const out: { min?: number; max?: number } = {};
  if (isFinite(axisOptions.rangeMin)) {
    out.min = Number(axisOptions.rangeMin);
  }
  if (isFinite(axisOptions.rangeMax)) {
    out.max = Number(axisOptions.rangeMax);
  }
  return out;
}

function paletteFor(options: any): string[] {
  const scheme = resolveColorScheme(options.color_scheme);
  // @ts-expect-error indexing a literal by a string
  return AllColorPaletteArrays[scheme];
}

function seriesColor(options: any, name: string, index: number): string {
  const overrides = options.seriesOptions[name] || {};
  if (overrides.color) {
    return overrides.color;
  }
  const palette = paletteFor(options);
  return palette[index % palette.length];
}

/**
 * A bar's colour from its own value, where a breakpoint has been set.
 *
 * Returns null when every bar should keep the series colour, so the caller can
 * leave `data` as bare numbers. That matters: ECharts takes the batched path
 * for a series of plain values (`large`, above), and wrapping every point in an
 * object to colour none of them would give that up on every chart.
 *
 * `below`/`above` are independently optional -- "negatives in red, the rest as
 * they were" is the common case, and needs only one of them.
 */
function thresholdColorer(options: any, seriesColour: string) {
  const threshold = options.valueThreshold;
  if (!threshold || !threshold.enabled || (!threshold.below && !threshold.above)) {
    return null;
  }
  const at = cleanNumber(threshold.value);
  if (isNil(at)) {
    return null;
  }
  return (value: any) => {
    const measure = cleanNumber(value);
    if (isNil(measure)) {
      return seriesColour;
    }
    // At the breakpoint exactly counts as above it, so a threshold of 0 colours
    // negatives and leaves zero alone -- a zero bar has no height to colour and
    // reading it as a shortfall would be wrong.
    return (measure < at ? threshold.below : threshold.above) || seriesColour;
  };
}

/**
 * Collapse repeated x values.
 *
 * A query keyed on more columns than the chart plots returns several rows per
 * x -- region, channel and product keyed, region alone on the axis -- and
 * this is the roll-up that turns them into one point. It has always added
 * them up; `rollup` is what lets a chart say otherwise, and `sum` remains the
 * default so no saved chart changes the numbers it draws.
 */
function aggregate(points: any[], xAxisType: string, seriesType: string, missingValuesAsZero: boolean, rollup: Rollup) {
  const byX = new Map<any, any>();
  each(points, (point) => {
    const x = normalizeX(point.x, xAxisType);
    let y = cleanNumber(point.y);
    if (missingValuesAsZero && isNil(y)) {
      y = 0;
    }
    const aggregatable = !isNil(x) && ["column", "line", "area"].includes(seriesType);
    const yError = cleanNumber(point.yError);
    const existing = aggregatable ? byX.get(x) : undefined;
    if (existing) {
      addToRollup(existing.rollup, y);
      // Errors add with the values they belong to, as they did before. An
      // error bar describes a total, and the total is what is drawn whatever
      // the rollup -- so this stays a sum even when the measure is not.
      if (!isNil(yError)) {
        existing.yError = isNil(existing.yError) ? yError : existing.yError + yError;
      }
      return;
    }
    byX.set(aggregatable ? x : Symbol("point"), {
      x,
      y,
      yError,
      rollup: addToRollup(startRollup(), y),
      // Carried through for bubble sizing and heatmap values; dropping them
      // here is why those two could not be built from this shape before.
      size: cleanNumber(point.size),
      zVal: cleanNumber(point.zVal),
      row: point.$raw,
    });
  });
  return map(Array.from(byX.values()), (point) => ({
    ...point,
    y: finishRollup(point.rollup, rollup),
  }));
}

/** Percent stacking: ECharts has no normalized mode, so the maths happens here. */
function applyPercentValues(seriesData: any[][], options: any) {
  if (!options.series.percentValues) {
    return;
  }
  const totals = new Map<any, number>();
  each(seriesData, (points) =>
    each(points, (point) => {
      totals.set(point.x, (totals.get(point.x) || 0) + Math.abs(point.y || 0));
    })
  );
  each(seriesData, (points) =>
    each(points, (point) => {
      const total = totals.get(point.x);
      point.y = isNil(point.y) || !total ? null : (point.y / total) * 100;
    })
  );
}

/** The tick positions for a time axis, evenly spaced from the first point. */
function timeTicksFor(chartData: any[], span: number): number[] {
  const interval = timeAxisInterval(span);
  if (!interval) {
    return [];
  }
  let low = Infinity;
  let high = -Infinity;
  each(chartData, (series: any) =>
    each(series.data, (point: any) => {
      const x = normalizeX(point.x, "time");
      if (!isNil(x)) {
        low = Math.min(low, x);
        high = Math.max(high, x);
      }
    })
  );
  return high > low ? timeAxisTicks(low, high, interval) : [];
}

/** What the formatter needs from `followCursor`'s tracker. */
export interface TooltipFocus {
  focusedFrom(items: any[]): number | null;
  items?: any[] | null;
  rerender?: (() => void) | null;
}

/**
 * The row for the series the cursor is reading, marked so it is found at a
 * glance.
 *
 * Bold *and* a rule in the series' own colour, rather than colouring the
 * text: a pale series -- the Tokyo blue on the chart this was reported from
 * -- would be less legible coloured than it is now, so the colour goes where
 * it identifies without having to be read. The tint is neutral grey at low
 * alpha, which lands correctly on a light or a dark tooltip without knowing
 * which it is on.
 *
 * Every row carries the same padding whether it is focused or not, so the
 * list does not shift under the cursor as the focus moves down it.
 */
export function tooltipRow(html: string, focused: boolean, color?: string): string {
  if (!focused) {
    return `<div style="padding:1px 5px;border-left:3px solid transparent">${html}</div>`;
  }
  const rule = color ? escapeHtml(String(color)) : "currentColor";
  return (
    `<div style="padding:1px 5px;border-left:3px solid ${rule};` +
    `background:rgba(127,127,127,0.16);border-radius:2px;font-weight:700">${html}</div>`
  );
}

export function buildTooltipFormatter(
  options: any,
  horizontal: boolean,
  formatPointerTime?: ((value: any) => string) | null,
  focus?: TooltipFocus | null
) {
  const formatNumber = createNumberFormatter(options.numberFormat);
  const formatPercent = createNumberFormatter(options.percentFormat);
  // Pair data is [x, y] upright and [y, x] on its side, so the measure is not
  // always the second number.
  const valueIndex = horizontal ? 0 : 1;
  return (params: any, ticket?: string, callback?: (ticket: string, html: string) => void) => {
    const items = Array.isArray(params) ? params : [params];
    // Which x the numbers are for, as a heading: with several series under one
    // pointer, each line alone says only the series and its value.
    const first = items[0] || {};
    // On a time axis `axisValueLabel` is ECharts' own rendering of the
    // timestamp, which is the thing being replaced; the raw `axisValue` is
    // the milliseconds behind it. Falling back matters for the box and pie
    // paths, which have no time axis to format.
    const x =
      formatPointerTime && first.axisValue !== undefined && first.axisValue !== null
        ? formatPointerTime(first.axisValue)
        : first.axisValueLabel ?? first.name;
    const heading =
      Array.isArray(params) && x !== undefined && x !== null && x !== ""
        ? `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(String(x))}</div>`
        : "";
    // Only an axis tooltip lists several series to choose between; a pie or a
    // box shows the one thing already under the pointer.
    const whichFocused = () => {
      if (!Array.isArray(params) || !focus) {
        return null;
      }
      try {
        return focus.focusedFrom(items);
      } catch (e) {
        return null;
      }
    };

    const render = (focused: number | null) =>
      heading +
      map(items, (item) => {
        const value = Array.isArray(item.value) ? item.value[valueIndex] : item.value;
        const context = {
          "@@name": escapeHtml(item.seriesName),
          "@@x": escapeHtml(item.axisValueLabel ?? item.name),
          "@@y": options.series.percentValues ? formatPercent(value) : formatNumber(value),
          "@@yPercent": formatPercent(value),
        };
        const text = options.textFormat ? formatSimpleTemplate(options.textFormat, context) : null;
        const html = text || `${item.marker} ${context["@@name"]}: ${context["@@y"]}`;
        return tooltipRow(html, focused !== null && item.seriesIndex === focused, item.color);
      }).join("");

    if (Array.isArray(params) && focus) {
      // ECharts keeps this HTML while the x under the pointer is unchanged,
      // so the cursor moving up a column would leave the wrong row bold. The
      // async callback is ECharts' own way to replace it for this ticket.
      focus.items = items;
      focus.rerender =
        callback && ticket !== undefined
          ? () => {
              try {
                callback(ticket, render(whichFocused()));
              } catch (e) {
                // A tooltip that cannot be redrawn keeps what it shows.
              }
            }
          : null;
    }
    return render(whichFocused());
  };
}

/**
 * Bubble sizing.
 *
 * Plotly's `sizemode: "area"` treats the number as an area; ECharts' symbolSize
 * is a diameter. Without the conversion an area-mode chart renders bubbles
 * wildly too large, and the relative sizes are wrong as well as the absolute.
 */
function bubbleSymbolSize(options: any) {
  const coefficient = options.coefficient || 1;
  const byArea = options.sizemode === "area";
  return (value: any) => {
    const raw = Array.isArray(value) ? value[2] : null;
    const scaled = Math.max((cleanNumber(raw) || 0) * coefficient, 0);
    return byArea ? 2 * Math.sqrt(scaled / Math.PI) : scaled;
  };
}

/*
  Points in x order, on an axis where order is the chart's own.

  A category axis already gets this: every series is aligned to one sorted
  category list, which is what makes stacking line up. A **time or value** axis
  had nothing -- `aggregate` returns points in the order the rows arrived, and
  a line is drawn by joining them in that order. A query without an ORDER BY
  therefore produced a line that ran backwards and forwards across the chart,
  which is what a stream query looks like by default: the window is read in
  whatever order the engine returns it.

  Honouring `sortX` rather than always sorting, because somebody who has turned
  it off is asking to plot a path in the order the rows came -- a trajectory
  rather than a function of x.
*/
function sortPoints(points: any[], xAxisType: string, options: any) {
  if (!options.sortX || xAxisType === "category") {
    return points;
  }
  return sortBy(points, (point: any) => (isNil(point.x) ? Infinity : point.x));
}

function buildCartesianSeries(
  chartData: any[],
  options: any,
  xAxisType: string,
  categories: any[],
  horizontal: boolean,
  panels: number
) {
  const stacking = options.series.stacking;
  const showLabels = options.showDataLabels;
  const formatNumber = createNumberFormatter(options.numberFormat);

  const prepared = map(chartData, (series) => {
    const overrides = extend({ type: options.globalSeriesType, yAxis: 0 }, options.seriesOptions[series.name]);
    const points = sortPoints(
      aggregate(series.data, xAxisType, overrides.type, options.missingValuesAsZero, rollupMode(options)),
      xAxisType,
      options
    );
    return { series, overrides, points };
  });

  applyPercentValues(map(prepared, "points"), options);

  /*
    Stacked on a time or value axis, every series is written against the same
    x values, in the same order.

    ECharts stacks these series by array position, not by x. A category axis
    never noticed, because every series there is already aligned to the one
    category list below. On a time axis each series carried only the points it
    had, so the moment one series skipped an x -- a region with no orders in a
    ten-second bucket, the ordinary case for a stream -- every series above it
    was stacked on the wrong bar: floating over a gap, or overlapping the bar it
    should have sat on. A missing point is null here, exactly as it is on a
    category axis, and ECharts stacks the next series on whatever is below it.
  */
  const sharedX =
    stacking && xAxisType !== "category"
      ? sortBy(
          uniq(
            flatMap(prepared, ({ overrides, points }) =>
              ["bubble", "scatter"].includes(overrides.type) ? [] : map(points, "x")
            ).filter((x: any) => !isNil(x))
          ),
          (x: any) => x
        )
      : null;

  // Bars share the category band, so an error bar sitting at the category
  // centre would miss its bar whenever more than one series is drawn. Count the
  // bars first so each one knows its slot.
  const barCount = stacking ? 1 : filter(prepared, ({ overrides }) => overrides.type === "column").length;
  let barSlot = 0;

  // Stacked bars sit on top of each other, so the mark belongs at the running
  // total rather than at the series' own value.
  const stackTotals = new Map<any, number>();

  const errorBars: any[] = [];

  const built = map(prepared, ({ series, overrides, points }, index) => {
    const color = seriesColor(options, series.name, index);
    const isArea = overrides.type === "area";
    const isBubble = overrides.type === "bubble";
    const isScatterLike = isBubble || overrides.type === "scatter";
    const echartsType = overrides.type === "column" ? "bar" : isArea ? "line" : isBubble ? "scatter" : overrides.type;

    // Scatter and bubble keep their own x values: they are point clouds, not a
    // value per category, and bubbles carry a third number for the radius.
    // Everything else on a category axis is aligned to the shared category list
    // so a given array position means the same category in every series, which
    // is what makes stacking correct and animation meaningful.
    // On a category axis ECharts reads a bare value and takes the position from
    // the array index, so the same data works either way round. Pair data has
    // to be written in axis order -- [category, measure] upright, and the other
    // way when the chart is on its side. Swapping only the axes leaves the
    // pairs pointing the original way, which is why "horizontal" used to do
    // nothing but relabel the ticks.
    const pair = (a: any, b: any, extra?: any) =>
      extra === undefined ? (horizontal ? [b, a] : [a, b]) : horizontal ? [b, a, extra] : [a, b, extra];

    const byX = new Map(points.map((p: any) => [p.x, p.y]));
    let data = isScatterLike
      ? map(points, (p: any) => pair(p.x, p.y, p.size))
      : xAxisType === "category"
        ? map(categories, (category) => (byX.has(category) ? byX.get(category) : null))
        : sharedX
          ? map(sharedX, (x: any) => pair(x, byX.has(x) ? byX.get(x) : null))
          : map(points, (p: any) => pair(p.x, p.y));

    // Bars only. A threshold on a line would colour the markers and leave the
    // line itself one colour, which says less than the goal line that is
    // already available for this.
    const colourBy = echartsType === "bar" ? thresholdColorer(options, color) : null;
    if (colourBy) {
      // On a category axis a datum is the measure itself; as a pair it is
      // written in axis order, so on its side the measure comes first.
      const measureOf = (datum: any) => (Array.isArray(datum) ? (horizontal ? datum[0] : datum[1]) : datum);
      data = map(data, (datum: any) =>
        isNil(measureOf(datum)) ? datum : { value: datum, itemStyle: { color: colourBy(measureOf(datum)) } }
      );
    }

    // Which plot this series is drawn in, and which side of it. One panel and
    // one side is the ordinary chart: panel 0, axis 0, exactly as before.
    const panel = seriesPanel(series.name, options, panels);
    const side = getSeriesAxisIndex(series.name, options);

    const built: any = {
      id: seriesId(series.name),
      name: overrides.name || series.name,
      type: echartsType,
      data,
      // The measure axis carries the series' axis assignment; on its side that
      // is the x axis, and there is only ever one category axis.
      //
      // Upright, both indices are stated. The x axis is one per panel, so a
      // series in the second panel has to name it or it lands on the first;
      // the measure axis is the left-or-right pair of that same panel.
      ...(horizontal
        ? { xAxisIndex: side, yAxisIndex: 0 }
        : { xAxisIndex: panel, yAxisIndex: measureAxisIndex(panel, side) }),
      itemStyle: { color },
      emphasis: { focus: "series" },
      // Performance: above these thresholds ECharts switches to a batched path
      // instead of one graphic element per point.
      large: true,
      largeThreshold: 400,
    };

    if (echartsType === "bar") {
      // Pinned, not defaulted: error bars are placed from these numbers.
      extend(built, BAR_LAYOUT);
    }
    if (isBubble) {
      built.symbolSize = bubbleSymbolSize(options);
    }
    if (isArea) {
      built.areaStyle = { opacity: 0.25 };
    }
    if (echartsType === "line") {
      built.showSymbol = points.length <= 200;
      // Stated always, like `smooth` and `step` below and for the same
      // reason: a series that stops asking for a dash must go back to solid
      // rather than keep the one the previous option left on it.
      built.lineStyle = { type: dashPattern(overrides.dash) };
      // Both properties, always, whatever the shape. Options go into a live
      // chart with `notMerge: false` whenever the data's shape has not
      // changed -- which is every time somebody only changes this dropdown --
      // so ECharts merges the new series over the old. A property the new
      // option leaves out keeps whatever the previous one set: choosing
      // Spline after Horizontal-Vertical left `step: "end"` in place and the
      // chart stayed a staircase, however smooth it was told to be.
      built.smooth = options.lineShape === "spline";
      // "end" turns at the end of each segment -- horizontal, then vertical.
      // "start" turns at the beginning -- vertical, then horizontal. `vh` was
      // offered in the editor and handled nowhere, so it drew a plain line.
      built.step = { hv: "end", vh: "start" }[options.lineShape as string] ?? false;
      // Downsample long series for drawing only; the data itself is untouched.
      built.sampling = "lttb";
    }
    // Stated either way, for the same reason as `step` above: neither
    // stacking nor data labels is part of the signature, so toggling one is
    // pushed into the chart as a merge. Omitting the property on the way off
    // left the chart stacked, and left the labels showing.
    built.stack = stacking && !isScatterLike ? "total" : null;
    built.label = showLabels
      ? {
          show: true,
          position: isArea || echartsType === "line" ? "top" : "inside",
          formatter: (params: any) =>
            formatNumber(Array.isArray(params.value) ? params.value[horizontal ? 0 : 1] : params.value),
          // The number itself counts from the old value to the new one instead
          // of snapping. This is the "2 to 4 in motion" part.
          valueAnimation: true,
        }
      : // Said out loud, not omitted: turning labels off is a merge, and a
        // missing `label` leaves the previous one showing.
        { show: false };

    const offset = overrides.type === "column" && !stacking ? barCentreOffset(barSlot++, barCount) : 0;
    const errorSeries = buildErrorBarSeries(
      built.id,
      built.name,
      map(points, (p: any) => {
        const base = stacking && !isNil(p.y) ? (stackTotals.get(p.x) || 0) + p.y : p.y;
        if (stacking && !isNil(p.y)) {
          stackTotals.set(p.x, base);
        }
        return { x: p.x, y: base, yError: p.yError };
      }),
      color,
      built.yAxisIndex,
      offset
    );
    if (errorSeries) {
      errorBars.push(errorSeries);
    }

    return built;
  });

  // Appended rather than interleaved so the bars they annotate are drawn first.
  return [...built, ...errorBars];
}

/** A box has five numbers rather than one, so it gets its own tooltip. */
export function buildBoxTooltipFormatter(options: any) {
  const formatNumber = createNumberFormatter(options.numberFormat);
  const LABELS = ["Minimum", "Lower quartile", "Median", "Upper quartile", "Maximum"];
  return (params: any) => {
    const item = Array.isArray(params) ? params[0] : params;
    if (item.seriesType !== "boxplot") {
      return "";
    }
    // A boxplot item's value leads with the data index, then the five numbers.
    const stats = item.value.slice(item.value.length - 5);
    const rows = map(LABELS, (label, index) => `${label}: ${formatNumber(stats[index])}`).join("<br/>");
    return `${item.marker} ${escapeHtml(item.seriesName)} &middot; ${escapeHtml(item.name)}<br/>${rows}`;
  };
}

/**
 * Where the legend goes. The editor offers Right (saved as "auto", where Plotly
 * put it) and Below ("below"); the ECharts renderer drew it below either way,
 * so choosing Right did nothing. On the right it runs down the side, and the
 * plot gives up the width its names need, up to a cap past which long names
 * are cut short.
 */
const LEGEND_MAX_WIDTH = 160;

export function legendLayout(options: any, names: string[]) {
  const enabled = !!options.legend.enabled;
  const right = enabled && options.legend.placement !== "below";
  const longest = Math.max(0, ...names.map((name) => String(name).length));
  const width = right ? Math.min(LEGEND_MAX_WIDTH, 36 + 7 * longest) : 0;
  return { enabled, right, below: enabled && !right, width };
}

function buildPieSeries(chartData: any[], options: any, legendWidthShare = 0) {
  const palette = paletteFor(options);
  // Pies are placed by percentage; a legend down the right takes its share
  // off the width they are spread across.
  const span = 100 - legendWidthShare;
  // A Nightingale rose is a pie whose slices all take the same angle and carry
  // their value in how far out they reach, which is easier to compare than
  // angles are. Every slice needs a floor to stand on, so the inner radius is
  // not zero.
  const rose = options.pieStyle === "rose";
  // A donut is a pie with the middle taken out: same angles, same data, and
  // room in the centre for the total. 60% of the outer radius is the usual
  // proportion -- tighter reads as a pie somebody damaged, wider leaves a
  // ring too thin to compare slices in.
  const donut = options.pieStyle === "donut";
  const outer = chartData.length > 1 ? 55 : 65;
  return map(chartData, (series, seriesIndex) => ({
    id: seriesId(series.name),
    name: series.name,
    type: "pie",
    ...(rose ? { roseType: "area" } : {}),
    radius: rose
      ? [`${Math.round(outer * 0.25)}%`, `${outer}%`]
      : donut
        ? [`${Math.round(outer * 0.6)}%`, `${outer}%`]
        : `${outer}%`,
    center: chartData.length > 1 ? [`${((seriesIndex % 2) + 0.5) * (span / 2)}%`, "50%"] : [`${span / 2}%`, "50%"],
    data: map(series.data, (point: any, index: number) => ({
      name: String(point.x),
      value: cleanNumber(point.y),
      itemStyle: { color: (options.seriesOptions[point.x] || {}).color || palette[index % palette.length] },
    })),
    label: { show: options.showDataLabels !== false },
    emphasis: { focus: "self" },
  }));
}

function heatRamp(options: any): string[] {
  if (options.colorScheme === "Custom..." && options.heatMinColor && options.heatMaxColor) {
    return [options.heatMinColor, options.heatMaxColor];
  }
  // A saved visualization names a Plotly scale; keep that scale's colours
  // rather than quietly recolouring someone's chart on upgrade.
  return HEAT_RAMPS[options.colorScheme] || DEFAULT_HEAT_RAMP;
}

/**
 * The ends of a heatmap's colour scale.
 *
 * From the data by default, which is the whole point: anchored at zero, a
 * grid of values between 980 and 1000 comes out one flat colour, and the
 * chart says nothing. `heatmapFromZero` puts the old behaviour back for the
 * case where zero is meaningful -- counts, where an empty cell should read as
 * empty rather than as "the lowest of these".
 *
 * A grid whose values are all the same has no range to spread a ramp across;
 * widening it by one keeps ECharts out of a degenerate scale and leaves every
 * cell the same colour, which is the truth about that data.
 */
function heatRange(cells: any[], options: any) {
  const values = map(cells, (cell: any) => cell[2]);
  const highest = values.length ? (max(values) as number) : 0;
  const lowest = values.length ? (min(values) as number) : 0;
  const zMin = options.heatmapFromZero ? Math.min(0, lowest) : lowest;
  return zMin === highest ? { zMin, zMax: highest + 1 } : { zMin, zMax: highest };
}

function buildHeatmap(chartData: any[], options: any) {
  const formatNumber = createNumberFormatter(options.numberFormat);
  const points = chartData.flatMap((series: any) => series.data);

  let xCategories = uniq(map(points, (p: any) => String(p.x)));
  let yCategories = uniq(map(points, (p: any) => String(p.y)));
  if (options.sortX) {
    xCategories = sortCategories(xCategories);
  }
  if (options.sortY) {
    yCategories = sortCategories(yCategories);
  }
  if (options.reverseX) {
    xCategories = xCategories.slice().reverse();
  }
  if (options.reverseY) {
    yCategories = yCategories.slice().reverse();
  }

  const cells = map(points, (p: any) => [
    xCategories.indexOf(String(p.x)),
    yCategories.indexOf(String(p.y)),
    cleanNumber(p.zVal) || 0,
  ]);
  const ramp = heatRamp(options);
  const { zMin, zMax } = heatRange(cells, options);

  /*
    Each cell carries its own label colour.

    One colour for every label was the bug: it was chosen for the *darkest*
    end of the ramp, so on any scale that runs light-to-dark half the labels
    were drawn in a colour meant for the other half and could not be read.
    The ramp is spread evenly across the range, so the nearest stop is a good
    enough guess at the colour a cell will actually be -- near enough to
    choose black or white against.
  */
  const span = zMax - zMin || 1;
  const data = map(cells, (cell: any) => ({
    value: cell,
    label: {
      color: chooseTextColorForBackground(
        ramp[Math.min(ramp.length - 1, Math.max(0, Math.round(((cell[2] - zMin) / span) * (ramp.length - 1))))]
      ),
    },
  }));

  const series = [
    {
      id: "series:heatmap",
      name: "heatmap",
      type: "heatmap",
      data,
      label: {
        show: !!options.showDataLabels,
        formatter: (params: any) => formatNumber(params.value[2]),
      },
      // A hairline between cells, so two neighbours of nearly the same colour
      // read as two cells rather than one blur. White rather than a grey,
      // because it reads as a gap at every point on every ramp.
      itemStyle: { borderColor: "#fff", borderWidth: 1 },
      emphasis: { itemStyle: { borderColor: "#000", borderWidth: 1 } },
      progressive: 1000,
    },
  ];

  return { series, xCategories, yCategories, zMin, zMax, ramp, formatNumber };
}

export default function buildOption(
  chartData: any[],
  options: any,
  size?: { width: number; height: number },
  focus?: TooltipFocus | null
): BuiltOption {
  const isPie = options.globalSeriesType === "pie";
  const isHeatmap = options.globalSeriesType === "heatmap";
  const horizontal = !!options.swappedAxes;

  if (isHeatmap) {
    const { series, xCategories, yCategories, zMin, zMax, ramp, formatNumber } = buildHeatmap(chartData, options);
    const categoryAxis = (data: any[]) => ({ type: "category", data, splitArea: { show: true } });
    const option: any = {
      ...ECHARTS_MOTION,
      // A canvas inherits no CSS, so it has to be told. Without this a chart
      // drew in ECharts' default sans-serif beside tiles in Instrument Sans.
      textStyle: { fontFamily: SANS },
      // `bottom` is not padding: the colour scale below sits in it.
      grid: { left: 12, right: 12, top: 14, bottom: 60, containLabel: true },
      xAxis: categoryAxis(xCategories),
      yAxis: categoryAxis(yCategories),
      tooltip: {
        trigger: "item",
        confine: true,
        // The chart's own number format, as the cell labels already use: a
        // tooltip reading 1234.5678 beside a label reading 1,235 is two
        // answers to one question.
        formatter: (params: any) =>
          `${escapeHtml(xCategories[params.value[0]])} / ${escapeHtml(yCategories[params.value[1]])}: ${escapeHtml(
            formatNumber(params.value[2])
          )}`,
      },
      visualMap: {
        // From the data rather than from zero -- see `heatRange`.
        min: zMin,
        max: zMax,
        calculable: true,
        orient: "horizontal",
        left: "center",
        bottom: 0,
        inRange: { color: ramp },
      },
      series,
    };
    return {
      option,
      signature: JSON.stringify({ type: "heatmap", xCategories, yCategories }),
    };
  }

  // A rolling window trims the data before anything is measured from it, so
  // categories, axis ranges and statistics describe only what is shown.
  if (!isPie) {
    chartData = applyWindow(chartData, options.window);
  }

  const isBox = options.globalSeriesType === "box";
  const hasBars =
    !isPie &&
    !isBox &&
    some(chartData, (dataSeries: any) => {
      const type = (options.seriesOptions[dataSeries.name] || {}).type || options.globalSeriesType;
      return type === "column";
    });

  const allX = isPie ? [] : chartData.flatMap((series: any) => map(series.data, "x"));
  // A box groups every row sharing an x into one distribution, so its x is a
  // category however the values are typed -- numeric bin labels included.
  const detectedAxisType = isPie ? "category" : echartsAxisType(options.xAxis.type, allX);

  // A bar is a discrete thing, not a position on a continuum, and it gets a
  // category axis for two reasons. ECharts takes a bar's direction from which
  // axis is the category one, so with two value axes it draws bars upright
  // whatever the data says -- a numeric-x chart simply refused to lie down.
  // And a value axis puts its ticks at round numbers rather than at the bars,
  // so most bars had no label of their own.
  //
  // Time is the exception: a gap between two dates means no data on the days
  // between, and collapsing that into evenly spaced categories would draw a
  // month of readings as if they were consecutive.
  const barsWantCategories = hasBars && detectedAxisType !== "time";
  const xAxisType = isPie || isBox || barsWantCategories ? "category" : detectedAxisType;

  // How much time the chart covers decides how its timestamps read. Worked
  // out once: the axis labels, the label under the pointer and the tooltip
  // heading all have to agree, or the same point reads three ways.
  const span = xAxisType === "time" ? timeSpan(chartData) : 0;
  const formatTime = xAxisType === "time" ? timeAxisFormatter(span) : null;
  const formatPointerTime = xAxisType === "time" ? timePointerFormatter(span) : null;
  // Where the ticks go. ECharts' own choice interleaves a rhythm anchored
  // to the data with one anchored to each month, so the gaps come out
  // uneven wherever a month turns -- see `timeAxisTicks`.
  const timeTicks = xAxisType === "time" ? timeTicksFor(chartData, span) : [];

  let categories: any[] = [];
  if (!isPie && xAxisType === "category") {
    const seen = new Set<any>();
    each(chartData, (series: any) =>
      each(series.data, (point: any) => {
        const x = normalizeX(point.x, xAxisType);
        if (!isNil(x)) {
          seen.add(x);
        }
      })
    );
    categories = Array.from(seen);
    if (options.sortX) {
      categories = sortCategories(categories);
    }
    if (options.reverseX) {
      categories = categories.reverse();
    }
  }

  // A pie's legend lists its slices; every other chart's, its series.
  const legend = legendLayout(
    options,
    isPie
      ? chartData.flatMap((s: any) => map(s.data, (point: any) => String(point.x)))
      : map(chartData, (s: any) => String(s.name))
  );

  // Stacked panels, and what rules them out. A pie has no grid to divide, a
  // box plot is a distribution per category rather than a series over time,
  // and a sideways bar chart already runs its categories down the axis the
  // panels would cut -- so each of those is one panel whatever is saved.
  const panels = isPie || isBox || horizontal ? 1 : panelCount(options);

  const series = isPie
    ? buildPieSeries(chartData, options, legend.right ? 25 : 0)
    : isBox
      ? buildBoxSeries(chartData, options, xAxisType, categories, (name, index) => seriesColor(options, name, index))
      : buildCartesianSeries(chartData, options, xAxisType, categories, horizontal, panels);

  const zoom = isPie ? undefined : zoomComponents(options.zoom, horizontal);
  const slider = !!zoom && zoom.some((z: any) => z.type === "slider");
  // Worked out once and used both by the grid below and to decide how many
  // labels the value axis can carry without crowding.
  const gridTop = 14;
  /*
    Room under the axis for its name.

    The name is drawn `nameGap` (30) below the axis line plus its own
    height, so it wants about 42px; `X_AXIS_HEIGHT` reserves 24 for the
    labels alone. The missing 18 came out of whatever was underneath --
    the legend, which the name then sat on top of, or the edge of the
    canvas when there was no legend to borrow from.

    Sideways the axes swap: the measures run along the bottom, so the name
    down there is the y axis'.
  */
  const bottomName = horizontal ? nameOf(options.yAxis[0]) : nameOf(options.xAxis);
  const gridBottom = (legend.below ? 36 : 10) + (slider && !horizontal ? 30 : 0) + (bottomName ? X_AXIS_NAME_ROOM : 0);
  const measuredHeight = size && size.height ? size.height : 0;
  // Where each panel sits. With one panel this is the whole band, and its
  // height is what `plotHeight` has always been.
  const boxes = panelBoxes(panels, {
    top: gridTop,
    bottom: gridBottom + X_AXIS_HEIGHT,
    height: measuredHeight,
  });
  // Thinning labels is driven by measurement only: an unmeasured chart keeps
  // every label, exactly as it did before panels existed. `panelBoxes` has to
  // assume a height to divide, and that assumption must not reach the axes.
  const panelPlotHeight = (index: number) => (measuredHeight ? boxes[index].height : 0);

  // One formatter for both value axes: valueAxis is called once per axis and
  // the formatter carries a numeral instance, so building it inside meant two.
  const formatAxisValue = createNumberFormatter(options.numberFormat);
  const valueAxis = (axisOptions: any, plotHeight: number) => ({
    type: echartsAxisType(axisOptions.type) === "category" ? "value" : echartsAxisType(axisOptions.type),
    name: nameOf(axisOptions),
    nameLocation: "middle",
    nameGap: 36,
    splitNumber: valueAxisSplitNumber(plotHeight),
    // Catches the other kind of crowding: labels that are wide rather than
    // numerous, like long currency values on a narrow axis.
    axisLabel: { formatter: formatAxisValue, hideOverlap: true },
    scale: !options.series.stacking && !hasBars,
    ...bounds(axisOptions),
  });

  const categoryAxis = {
    type: xAxisType,
    data: xAxisType === "category" ? categories : undefined,
    name: nameOf(options.xAxis),
    nameLocation: "middle",
    nameGap: 30,
    // The x axis takes a range too, where it is numeric or a time -- a
    // scatter or a bubble chart is the case somebody asks for it. On a
    // category axis ECharts reads min and max as *indexes* into the
    // categories, which is never what anybody typing a value meant.
    ...(xAxisType === "category" ? {} : bounds(options.xAxis)),
    axisLabel: {
      show: options.xAxis.labels ? options.xAxis.labels.enabled : true,
      // Every bar gets its own label. ECharts' default drops whichever ones
      // would collide, which on a bar chart means bars with no label at all;
      // tilting is the answer instead, and `containLabel` reserves the room.
      // Sideways, the labels stack down the axis and never need tilting.
      ...(barsWantCategories && categories.length <= MAX_LABELLED_CATEGORIES
        ? { interval: 0, hideOverlap: false, rotate: horizontal ? 0 : categoryLabelRotation(categories) }
        : { hideOverlap: true }),
      // A time axis is handed milliseconds, so turning them into text here
      // would read "1789852380000". It gets a formatter of its own instead --
      // ECharts' default labels a run of days as bare numbers with the month
      // only where it turns, which is unreadable a week either side of it.
      ...(xAxisType === "time"
        ? { formatter: formatTime, ...(timeTicks.length ? { customValues: timeTicks } : {}) }
        : {
            formatter: (value: any) => {
              const text = String(value);
              return text.length > AXIS_LABEL_LIMIT ? `${text.slice(0, AXIS_LABEL_LIMIT)}…` : text;
            },
          }),
    },
  };

  const option: any = {
    /*
      Read the timestamps back in the zone they were written in.

      `normalizeX` parses every x on a time axis with `moment.utc`, so the
      number ECharts holds is UTC. Rendering it defaults to the viewer's own
      zone, and the two disagreed: a daily bucket stored as 2026-09-25 00:00
      UTC was drawn, labelled and tooltipped as "2026-09-24 20:00:00" in
      Toronto -- the wrong day, every day, for everybody west of Greenwich,
      with a time of day on it that the data never had.

      Nobody reported it as a timezone bug, because it does not look like
      one. It looks like the axis is badly formatted.
    */
    useUTC: true,
    // Slow enough to see: a dashboard opening grows from nothing, and a refresh
    // moves from the old values to the new ones -- which is the whole point of
    // a chart that refreshes. Series need stable ids for it (see above).
    ...ECHARTS_MOTION,
    // A canvas inherits no CSS, so it has to be told. Without this a chart
    // drew in ECharts' default sans-serif beside tiles in Instrument Sans.
    textStyle: { fontFamily: SANS },
    color: paletteFor(options),
    legend: legend.right
      ? {
          show: true,
          type: "scroll",
          orient: "vertical",
          right: 4,
          top: "middle",
          icon: "roundRect",
          textStyle: { width: legend.width - 36, overflow: "truncate" },
        }
      : {
          show: legend.enabled,
          type: "scroll",
          bottom: 0,
          icon: "roundRect",
        },
    tooltip: {
      trigger: isPie || isBox ? "item" : "axis",
      axisPointer: {
        type: options.globalSeriesType === "column" ? "shadow" : "line",
        // The x value under the pointer, drawn on the axis itself, so it can
        // be read off where the axis labels are -- they are often thinned out
        // or tilted, and a bar may sit between two of them.
        label: {
          show: !isPie && !isBox,
          ...(formatPointerTime ? { formatter: ({ value }: any) => formatPointerTime(value) } : {}),
        },
      },
      confine: true,
      formatter: isBox
        ? buildBoxTooltipFormatter(options)
        : buildTooltipFormatter(options, horizontal, formatPointerTime, focus),
    },
    series,
  };

  if (!isPie) {
    // Which sides carry an axis name, which is what decides whether they need
    // room for one. Sideways the axes swap: the measures run along the
    // bottom, and the category axis -- described by the x axis settings --
    // is the one on the left.
    const leftName = horizontal ? nameOf(options.xAxis) : nameOf(options.yAxis[0]);
    const rightName = horizontal ? undefined : nameOf(options.yAxis[1] || options.yAxis[0]);
    const gridSides = {
      left: 12 + (leftName ? AXIS_NAME_ROOM : 0),
      right:
        (legend.right ? legend.width + 8 : 12) +
        (horizontal && slider ? 28 : 0) +
        (rightName && !legend.right ? AXIS_NAME_ROOM : 0),
      containLabel: true,
    };
    // One panel keeps the grid it has always had: pinned top and bottom, free
    // to stretch between them. Stacked panels have to be told their heights,
    // which is what `boxes` works out.
    option.grid =
      panels > 1
        ? map(boxes, (box) => ({ ...gridSides, top: box.top, height: box.height }))
        : {
            ...gridSides,
            // Nothing is ever drawn above the plot -- the legend goes to the
            // right or below, never on top -- so this is breathing room and
            // no more.
            top: gridTop,
            // Room for a legend below, and for a zoom slider under the axis.
            bottom: gridBottom,
          };
    if (zoom) {
      // Every panel zooms together, because they share the x axis: zooming one
      // and not the others would put the same instant in two places.
      const spread = panels > 1 ? { xAxisIndex: range(panels) } : {};
      // The slider sits between the axis and the legend.
      option.dataZoom = zoom.map((z) =>
        z.type === "slider" && !horizontal ? { ...z, ...spread, bottom: legend.below ? 30 : 6 } : { ...z, ...spread }
      );
    }
    const measureAxes = (secondPosition: string, plotHeight: number) => [
      valueAxis(options.yAxis[0], plotHeight),
      { ...valueAxis(options.yAxis[1] || options.yAxis[0], plotHeight), position: secondPosition },
    ];
    if (panels > 1) {
      option.xAxis = map(boxes, (unused, index) => ({
        ...categoryAxis,
        gridIndex: index,
        // Labels and title on the bottom panel only. They describe an axis
        // every panel shares, so repeating them spends three panels' worth of
        // height saying one thing three times -- and the shared axis is the
        // whole reason to stack the panels.
        ...(index === panels - 1 ? {} : { name: undefined, axisLabel: { ...categoryAxis.axisLabel, show: false } }),
      }));
      // Left and right for every panel, in that order down the stack, so a
      // series assigned to the right-hand axis still has one in its own panel.
      option.yAxis = map(boxes, (unused, index) => index).flatMap((index) => {
        const [left, right] = measureAxes("right", panelPlotHeight(index));
        return [
          // The chart-wide axis title belongs to the first panel only. Each
          // panel measures a different thing, so repeating one title down the
          // stack would label two of them wrongly.
          { ...left, gridIndex: index, ...(index === 0 ? {} : { name: undefined }) },
          { ...right, gridIndex: index, ...(index === 0 ? {} : { name: undefined }) },
        ];
      });
    } else {
      // Two measure axes either way: a series assigned to the second one needs
      // an axis to sit on whichever way round the chart is drawn.
      option.xAxis = horizontal ? measureAxes("top", panelPlotHeight(0)) : categoryAxis;
      option.yAxis = horizontal ? [categoryAxis] : measureAxes("right", panelPlotHeight(0));
    }
    if (panels > 1) {
      // One time cursor down the whole stack: pointing at a moment in the
      // spend panel marks the same moment in the others. Without this each
      // panel has a cursor of its own and the eye has to carry the position
      // between them, which is what reading three separate charts already is.
      option.axisPointer = { link: [{ xAxisIndex: "all" }] };
    }
  }

  if (!isPie) {
    addReferences(option, options, horizontal);
  }

  const signature = JSON.stringify({
    type: options.globalSeriesType,
    horizontal,
    xAxisType,
    categories,
    ids: map(option.series, "id"),
    zoom: options.zoom || "none",
    // The panel count and which panel each series is in. Moving a series
    // between panels moves it to a different grid, and merging that into a
    // live chart would animate a line from one plot to another rather than
    // redraw it where it now belongs.
    panels: panels > 1 ? map(chartData, (one: any) => seriesPanel(one.name, options, panels)) : 1,
  });

  return { option, signature };
}

/**
 * The values a URL template can reference when someone clicks a point.
 *
 * Two things differ from the tooltip's context, both on purpose. The values
 * are **raw rather than formatted**, because a link is read by a machine and
 * "1.2k" is not something the other end can look up. And every series at the
 * clicked position is offered, as `@@x1`/`@@y1`, `@@x2`/`@@y2` and so on in
 * the order the series are configured, so a link can carry the whole row and
 * not just the line that happened to be under the pointer.
 *
 * `@@x` and `@@y` are the point actually clicked, which is what a person
 * means by "this one".
 */
export function buildLinkContext(option: any, params: any, options: any) {
  const horizontal = !!options.swappedAxes;
  const valueIndex = horizontal ? 0 : 1;
  const categoryIndex = horizontal ? 1 : 0;

  const pick = (value: any, index: number) => (Array.isArray(value) ? value[index] : undefined);

  const context: { [key: string]: any } = {
    "@@name": escapeHtml(params.seriesName),
    // A category axis gives the label; a value axis gives a number in the
    // pair. `name` is set for both, so fall back rather than choosing.
    "@@x": escapeHtml(pick(params.value, categoryIndex) ?? params.name),
    "@@y": Array.isArray(params.value) ? params.value[valueIndex] : params.value,
  };

  const series = (option && option.series) || [];
  series.forEach((one: any, index: number) => {
    const point = (one.data || [])[params.dataIndex];
    const value = point && point.value !== undefined ? point.value : point;
    context[`@@x${index + 1}`] = pick(value, categoryIndex) ?? params.name;
    context[`@@y${index + 1}`] = Array.isArray(value) ? value[valueIndex] : value;
  });

  return context;
}

/**
 * Fill a drill-down URL template from a clicked point.
 *
 * `formatSimpleTemplate` leaves a reference it cannot resolve exactly as
 * written, which is the right answer for a tooltip -- you can see what you
 * typed wrong -- and the wrong one for a URL, where it produces a link with
 * braces in it that goes nowhere. The editor has always promised that an
 * unresolved reference becomes an empty string; here is where that happens.
 */
export function fillLinkTemplate(template: string, context: { [key: string]: any }) {
  return formatSimpleTemplate(template, context).replace(/{{\s*[^\s}]+?\s*}}/g, "");
}
