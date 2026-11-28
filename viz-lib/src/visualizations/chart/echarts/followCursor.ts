import { each } from "lodash";

/*
  Which line the cursor is reading.

  On a chart with a dozen series the axis tooltip lists all twelve at the x
  under the pointer, and every one of them is drawn in the same weight. To
  find out which line you are actually looking at you match a colour swatch
  in the tooltip against a line on the plot, which is the work the chart was
  supposed to do for you.

  ECharts already knows how to make one series stand out -- every series is
  built with `emphasis: { focus: "series" }`, so highlighting one dims the
  rest. What it has no opinion about is *which* one, because an axis pointer
  is a position on the x axis and says nothing about how far up the cursor
  is. So: take the x from the axis pointer, the y from the cursor, and pick
  the series passing closest to it.
*/

/** A series' drawn position at the x under the pointer. */
export interface Candidate {
  seriesIndex: number;
  /**
   * Where the series is drawn along the value axis, in pixels -- the line, or
   * the far end of a bar -- or null where this series has no point here.
   */
  y: number | null;
  /** A bar's extent along the value axis. Absent for lines and areas. */
  span?: [number, number] | null;
  /** A bar's extent across the value axis: the strip of the band it fills. */
  band?: [number, number] | null;
}

const within = (range: [number, number] | null | undefined, at: number | null | undefined) =>
  !!range && at !== null && at !== undefined && at >= range[0] && at <= range[1];

/**
 * The series whose line passes nearest the cursor, or null when none does.
 *
 * `within` keeps a chart from highlighting a line the cursor is nowhere
 * near: without it, moving along the empty top of a plot would pick out
 * whichever series happened to be highest, which is a chart pointing at
 * something nobody asked about.
 */
export function nearestSeries(
  candidates: Candidate[],
  cursorY: number,
  radius: number,
  across: number | null = null
): number | null {
  /*
    A bar the cursor is inside is the answer, whatever end is nearer.

    Reported on a stacked bar of queries per user: hovering the upper part of
    the red segment bolded the green one stacked on top of it. Measuring to
    the nearest *end* cannot be right for a rectangle -- the end of the
    segment below and the start of the one above are the same line.
  */
  const inside = candidates.filter((c) => c.y !== null && within(c.span, cursorY));
  if (inside.length) {
    // Bars side by side all reach up past the cursor; the one it is over is
    // the one meant. Stacked segments never overlap, so one is inside alone.
    const under = across === null ? [] : inside.filter((c) => within(c.band, across));
    if (under.length) {
      return under[0].seriesIndex;
    }
    if (inside.length === 1) {
      return inside[0].seriesIndex;
    }
  }

  let best: number | null = null;
  let bestGap = Infinity;
  each(candidates, ({ seriesIndex, y }) => {
    if (y === null || !isFinite(y)) {
      return;
    }
    const gap = Math.abs(y - cursorY);
    // Strictly closer, so where two lines overlap exactly the earlier series
    // wins and the highlight does not flicker between them as the cursor
    // moves along a shared stretch.
    if (gap < bestGap && gap <= radius) {
      best = seriesIndex;
      bestGap = gap;
    }
  });
  return best;
}

/** How far from a line the cursor can be and still be reading it. */
export const FOLLOW_RADIUS = 40;

/*
  Telling the tooltip which row the cursor is on.

  Dimming the other lines answers "which line is this" on the plot, and the
  screenshot that prompted this shows it working -- but the tooltip beside it
  lists eight series in identical weight, so the number you came for is still
  found by matching a colour swatch against a band. The row has to say it.

  The tooltip cannot be told after the fact. `axisTrigger` renders it at the
  point it calls `dispatchTooltipActually`, and only emits `updateAxisPointer`
  once it returns -- so anything this file sets in that handler is one event
  behind, which is wrong precisely when the cursor stops moving to read a
  value. The formatter therefore asks, at the moment it renders, and both the
  dimming and the bold row come from that one answer.
*/

/** Shared between the tooltip formatter and the chart, so they never disagree. */
export interface FocusTracker {
  /** Pixels from the top of the canvas, or null when the cursor is away. */
  cursorY: number | null;
  /** Pixels from the left of the canvas, or null when the cursor is away. */
  cursorX: number | null;
  /** Installed by `followCursor` once there is a chart to measure against. */
  resolve: ((items: any[]) => number | null) | null;
  /** The series the cursor is reading, given the tooltip's own items. */
  focusedFrom(items: any[]): number | null;
  /** The last answer `focusedFrom` gave, which the plot's highlight follows. */
  last: number | null;
  /** The items of the tooltip on screen, so the answer can be asked again. */
  items: any[] | null;
  /**
   * Draws the tooltip on screen again for the current cursor.
   *
   * ECharts reuses a tooltip's HTML for as long as the x under the pointer
   * stays the same, so moving up a column of stacked bars never called the
   * formatter: the row that was bold on the way in stayed bold. The formatter
   * leaves this behind, through ECharts' own async callback.
   */
  rerender: (() => void) | null;
}

export function createFocusTracker(): FocusTracker {
  return {
    cursorY: null,
    cursorX: null,
    resolve: null,
    last: null,
    items: null,
    rerender: null,
    focusedFrom(items: any[]) {
      const answer = this.cursorY === null || !this.resolve || !items || items.length < 2 ? null : this.resolve(items);
      this.last = answer;
      return answer;
    },
  };
}

/** Whether a series is drawn on its side: categories down the left, measures along the bottom. */
function onItsSide(model: any): boolean {
  try {
    const base = model && model.getBaseAxis ? model.getBaseAxis() : null;
    return !!base && typeof base.isHorizontal === "function" && !base.isHorizontal();
  } catch (e) {
    return false;
  }
}

/**
 * Where this series is actually drawn at `dataIndex`, in pixels.
 *
 * `getLayout("points")` rather than converting the raw value, because a
 * stacked series is not drawn at its own number: `pointsLayout` swaps in the
 * stack result dimension before projecting, so a band in a stacked area sits
 * at its cumulative height. Converting the raw value would measure the cursor
 * against a line that is not on the screen -- and a stacked area is exactly
 * the chart this was reported on.
 *
 * A bar keeps no point array but a rectangle, `{x, y, width, height}`, whose
 * `y` is where the bar *starts* -- its base -- with a negative height for a
 * bar drawn upwards. Reading `y` measured every bar from its base, which on a
 * stacked bar is the top of the segment below. So a bar comes back with its
 * whole extent, and its position is the end away from the base.
 *
 * Finally the raw conversion, which is right for everything unstacked.
 */
export function drawnAt(chart: any, seriesIndex: number, dataIndex: number, raw?: [any, any] | null): Candidate {
  const finite = (y: any) => (typeof y === "number" && isFinite(y) ? y : null);
  const range = (a: number, b: number): [number, number] => [Math.min(a, b), Math.max(a, b)];
  try {
    const model = chart.getModel().getSeriesByIndex(seriesIndex);
    const data = model && model.getData();
    if (data) {
      const points = data.getLayout("points");
      if (points && dataIndex >= 0 && dataIndex * 2 + 1 < points.length) {
        // On its side a line's measure is its x.
        const y = finite(points[dataIndex * 2 + (onItsSide(model) ? 0 : 1)]);
        if (y !== null) {
          return { seriesIndex, y };
        }
      }
      const layout: any = data.getItemLayout ? data.getItemLayout(dataIndex) : null;
      if (layout && !Array.isArray(layout)) {
        const x = finite(layout.x);
        const y = finite(layout.y);
        const width = finite(layout.width) ?? 0;
        const height = finite(layout.height) ?? 0;
        if (x !== null && y !== null) {
          return onItsSide(model)
            ? { seriesIndex, y: x + width, span: range(x, x + width), band: range(y, y + height) }
            : { seriesIndex, y: y + height, span: range(y, y + height), band: range(x, x + width) };
        }
      }
      if (Array.isArray(layout)) {
        const y = finite(layout[1]);
        if (y !== null) {
          return { seriesIndex, y };
        }
      }
    }
  } catch (e) {
    // Fall through to the conversion below.
  }
  if (raw) {
    try {
      const pixel = chart.convertToPixel({ seriesIndex }, raw);
      return { seriesIndex, y: pixel ? finite(pixel[1]) : null };
    } catch (e) {
      return { seriesIndex, y: null };
    }
  }
  return { seriesIndex, y: null };
}

/** Just the position along the value axis; see `drawnAt`. */
export function drawnY(chart: any, seriesIndex: number, dataIndex: number, raw?: [any, any] | null): number | null {
  return drawnAt(chart, seriesIndex, dataIndex, raw).y;
}

/** Whether the series on this chart lie on their side, so the cursor's x is what runs along the measure. */
function sideways(chart: any, items: any[]): boolean {
  try {
    const first = items.find((item) => item && item.seriesIndex !== undefined && item.seriesIndex !== null);
    return first ? onItsSide(chart.getModel().getSeriesByIndex(first.seriesIndex)) : false;
  } catch (e) {
    return false;
  }
}

/**
 * The tooltip's own items, measured against the cursor.
 *
 * The items are what is about to be printed, so resolving from them keeps the
 * bold row and the lit series describing the same thing by construction rather
 * than by two code paths agreeing.
 */
export function focusedFromItems(
  chart: any,
  items: any[],
  cursorY: number,
  cursorX: number | null = null
): number | null {
  const candidates: Candidate[] = [];
  each(items, (item: any) => {
    if (!item || item.seriesIndex === undefined || item.seriesIndex === null) {
      return;
    }
    const value = item.value;
    const raw: [any, any] | null = Array.isArray(value)
      ? [value[0], value[1]]
      : value === null || value === undefined
        ? null
        : [item.dataIndex, value];
    candidates.push(drawnAt(chart, item.seriesIndex, item.dataIndex, raw));
  });
  // On its side the measure runs along x, and the band across it is y.
  if (cursorX !== null && sideways(chart, items)) {
    return nearestSeries(candidates, cursorX, FOLLOW_RADIUS, cursorY);
  }
  return nearestSeries(candidates, cursorY, FOLLOW_RADIUS, cursorX);
}

type Disposer = () => void;

/**
 * Make the nearest series follow the cursor on an ECharts instance.
 *
 * Returns a disposer. Safe to call on any chart: one without a cartesian
 * grid never fires `updateAxisPointer`, and one with a single series has
 * nothing to pick between, so both simply do nothing.
 */
export function followCursor(chart: any, focus?: FocusTracker): Disposer {
  let cursorY: number | null = null;
  let lit: number | null = null;

  const zr = chart.getZr();

  // The tooltip asks this while it renders, which is before this file's own
  // `updateAxisPointer` handler runs. One answer, two uses.
  if (focus) {
    focus.resolve = (items: any[]) => {
      const at = focus.cursorY;
      return at === null ? null : focusedFromItems(chart, items, at, focus.cursorX);
    };
  }

  const clear = () => {
    if (lit !== null) {
      chart.dispatchAction({ type: "downplay", seriesIndex: lit });
      lit = null;
    }
  };

  const light = (next: number | null) => {
    if (next === lit) {
      return;
    }
    clear();
    if (next !== null) {
      chart.dispatchAction({ type: "highlight", seriesIndex: next });
      lit = next;
    }
  };

  const onMove = (event: any) => {
    cursorY = event.offsetY;
    if (focus) {
      focus.cursorY = cursorY;
      focus.cursorX = event.offsetX;
      // Still over the same x, the tooltip is not drawn again by ECharts; ask
      // again here and redraw it if the answer moved, and light the same one.
      if (focus.items && focus.resolve) {
        let next: number | null = null;
        try {
          next = focus.resolve(focus.items);
        } catch (e) {
          next = null;
        }
        if (next !== focus.last && focus.rerender) {
          focus.rerender();
        }
        light(next);
      }
    }
  };

  const onLeave = () => {
    cursorY = null;
    if (focus) {
      focus.cursorY = null;
      focus.cursorX = null;
      focus.items = null;
      focus.rerender = null;
      focus.last = null;
    }
    clear();
  };

  const onPointer = (params: any) => {
    if (cursorY === null) {
      return;
    }
    // The tooltip has just asked, from the drawn positions of what it lists;
    // the plot lights that same series rather than working it out again.
    if (focus && focus.resolve && focus.items) {
      light(focus.last);
      return;
    }
    const option = chart.getOption();
    const all = (option && option.series) || [];
    if (all.length < 2) {
      return;
    }

    // The x the pointer settled on, per axis. `axesInfo` carries the value
    // rather than the index, which is what a time or value axis needs --
    // only a category axis has indexes to speak of.
    const axis = (params.axesInfo || [])[0];
    if (!axis) {
      return;
    }

    const candidates: Candidate[] = [];
    each(all, (series: any, seriesIndex: number) => {
      const point = pointAt(series, axis);
      if (point === null) {
        candidates.push({ seriesIndex, y: null });
        return;
      }
      let pixel = null;
      try {
        pixel = chart.convertToPixel({ seriesIndex }, point);
      } catch (e) {
        pixel = null;
      }
      candidates.push({ seriesIndex, y: pixel ? pixel[1] : null });
    });

    light(nearestSeries(candidates, cursorY, FOLLOW_RADIUS));
  };

  zr.on("mousemove", onMove);
  zr.on("globalout", onLeave);
  chart.on("updateAxisPointer", onPointer);

  return () => {
    zr.off("mousemove", onMove);
    zr.off("globalout", onLeave);
    chart.off("updateAxisPointer", onPointer);
    if (focus) {
      // A disposed chart cannot be measured, and a formatter left holding one
      // would throw into a tooltip rather than fail to bold a row.
      focus.resolve = null;
      focus.cursorY = null;
      focus.cursorX = null;
      focus.items = null;
      focus.rerender = null;
    }
    clear();
  };
}

/**
 * This series' [x, y] where the pointer is, in data terms.
 *
 * Series data comes in both shapes: a pair per point on a time or value
 * axis, a bare number per point on a category axis. The axis pointer
 * reports a value in the first case and an index in the second, which is
 * why both are read here rather than one being normalised into the other.
 */
export function pointAt(series: any, axis: any): [any, any] | null {
  const data = series && series.data;
  if (!data || !data.length) {
    return null;
  }
  const index = axis.value !== undefined && axis.value !== null ? null : axis.dataIndex;
  if (index !== null && index !== undefined) {
    const point = data[index];
    if (point === undefined) {
      return null;
    }
    const y = Array.isArray(point) ? point[1] : point && point.value !== undefined ? point.value : point;
    return y === null || y === undefined ? null : [index, y];
  }

  // A pair series: find the point sitting at the pointer's x.
  for (let i = 0; i < data.length; i += 1) {
    const point = data[i];
    const pair = Array.isArray(point) ? point : point && Array.isArray(point.value) ? point.value : null;
    if (pair && Number(pair[0]) === Number(axis.value)) {
      return pair[1] === null || pair[1] === undefined ? null : [pair[0], pair[1]];
    }
  }
  return null;
}
