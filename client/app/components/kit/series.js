/*
  The chart series palette, for SVG drawn in JS. The same values as
  `@series-1`..`@series-8` in tokens.less, validated for colour-blind
  separation on both themes. Data ink only: never a control colour, and the
  action teal is never a series.
*/
export const SERIES = ["#4a45b8", "#12a07a", "#d45d00", "#2e86c8", "#c04a86", "#8a6a16", "#1594ab", "#7b3fa0"];

/* One colour per kind of work, the same on every page that splits by it. */
export const KIND_COLORS = {
  interactive: SERIES[0],
  scheduled: SERIES[2],
  notebook: SERIES[7],
  mcp: SERIES[5],
};

export const KIND_NAMES = {
  interactive: "People",
  scheduled: "Schedules",
  notebook: "Notebooks",
  mcp: "AI clients",
};

/* The one colour a single-series chart or meter draws in. */
export const DATA_INK = SERIES[6];
export const DATA_INK_LIGHT = "#a7dbe4";
