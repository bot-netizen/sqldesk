import React, { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";

/*
  Two small charts in plain SVG: lines over time, and bars over time. No
  chart library -- these draw a few dozen points on pages that refresh, and
  the visualization engine is far more than that needs.
*/

const PAD = { left: 36, right: 10, top: 14, bottom: 26 };

/**
 * The width of the element `ref` is on, so a chart can be drawn at it rather
 * than scaled to it -- scaled, a 460-unit chart in a 280px card draws 7px
 * text, and a wide one on a phone draws 4px. Measured again when the window
 * resizes, which is what changes a card's width; ResizeObserver is newer than
 * the browsers the build still targets.
 */
export function useWidth(fallback) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return undefined;
    }
    const measure = () => {
      if (element.clientWidth > 0) {
        setWidth(element.clientWidth);
      }
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return [ref, width];
}

/** The top of the y axis: the largest value or limit, rounded up to a whole number, at least 1. */
export function scaleFor(series, limit) {
  let top = limit || 0;
  series.forEach((s) => s.values.forEach((v) => (top = Math.max(top, v || 0))));
  return Math.max(1, Math.ceil(top));
}

/** `values` as an SVG `points` string across `width` x `height`, 0 at the bottom. */
export function linePoints(values, top, width, height) {
  const n = values.length;
  if (!n) {
    return "";
  }
  const step = n > 1 ? width / (n - 1) : 0;
  return values
    .map((v, i) => {
      const x = PAD.left + i * step;
      const y = PAD.top + height - (Math.min(v || 0, top) / top) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function LineChart({ series, limit, markers, xLabels, height, width, label }) {
  const plotW = width - PAD.left - PAD.right;
  const plotH = height - PAD.top - PAD.bottom;
  const top = scaleFor(series, limit);
  const yOf = (v) => PAD.top + plotH - (v / top) * plotH;
  const n = series.length ? series[0].values.length : 0;
  const xOf = (i) => PAD.left + (n > 1 ? (i * plotW) / (n - 1) : 0);
  return (
    <svg className="kit-chart" viewBox={`0 0 ${width} ${height}`} height={height} role="img" aria-label={label}>
      <line className="kit-chart__grid" x1={PAD.left} x2={width - PAD.right} y1={yOf(top)} y2={yOf(top)} />
      <line className="kit-chart__grid" x1={PAD.left} x2={width - PAD.right} y1={yOf(top / 2)} y2={yOf(top / 2)} />
      <line className="kit-chart__axis" x1={PAD.left} x2={width - PAD.right} y1={yOf(0)} y2={yOf(0)} />
      <text x={PAD.left - 8} y={yOf(top) + 4} textAnchor="end">
        {top}
      </text>
      <text x={PAD.left - 8} y={yOf(top / 2) + 4} textAnchor="end">
        {Math.round(top / 2)}
      </text>
      <text x={PAD.left - 8} y={yOf(0) + 4} textAnchor="end">
        0
      </text>
      {limit ? (
        <g>
          <line
            className="kit-chart__limit"
            x1={PAD.left}
            x2={width - PAD.right}
            y1={yOf(limit)}
            y2={yOf(limit)}
            strokeDasharray="5 4"
            strokeWidth="1.2"
          />
          <text className="kit-chart__limit-label" x={width - PAD.right} y={yOf(limit) - 6} textAnchor="end">
            limit {limit}
          </text>
        </g>
      ) : null}
      {series.map((s) => (
        <polyline
          key={s.name}
          points={linePoints(s.values, top, plotW, plotH)}
          fill="none"
          stroke={s.color}
          strokeWidth={s.width || 1.6}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      ))}
      {(markers || []).map((i) => (
        <circle
          key={`m${i}`}
          cx={xOf(i)}
          cy={yOf(limit || top)}
          r="4"
          fill="var(--color-surface)"
          stroke="var(--color-critical)"
          strokeWidth="2"
        />
      ))}
      {(xLabels || []).map(({ at, text }) => (
        <text key={text} x={xOf(at)} y={height - 6} textAnchor={at === 0 ? "start" : at >= n - 1 ? "end" : "middle"}>
          {text}
        </text>
      ))}
    </svg>
  );
}

LineChart.propTypes = {
  series: PropTypes.arrayOf(
    PropTypes.shape({
      name: PropTypes.string.isRequired,
      values: PropTypes.arrayOf(PropTypes.number).isRequired,
      color: PropTypes.string.isRequired,
      width: PropTypes.number,
    })
  ).isRequired,
  limit: PropTypes.number,
  markers: PropTypes.arrayOf(PropTypes.number),
  xLabels: PropTypes.arrayOf(PropTypes.shape({ at: PropTypes.number, text: PropTypes.string })),
  height: PropTypes.number,
  width: PropTypes.number,
  label: PropTypes.string.isRequired,
};

LineChart.defaultProps = { limit: null, markers: [], xLabels: [], height: 220, width: 460 };

/**
 * Bars over time. Each bar is a stack of `parts` (bottom first), so one
 * series is one part and "ran / from cache" is two.
 */
export function BarChart({ bars, colors, xLabels, height, width, label, highlight }) {
  const plotW = width - 4;
  const plotH = height - 24;
  let top = 1;
  bars.forEach(
    (parts) =>
      (top = Math.max(
        top,
        parts.reduce((a, b) => a + (b || 0), 0)
      ))
  );
  const slot = plotW / Math.max(1, bars.length);
  const barW = Math.max(2, slot * 0.72);
  return (
    <svg className="kit-chart" viewBox={`0 0 ${width} ${height}`} height={height} role="img" aria-label={label}>
      <line className="kit-chart__axis" x1="0" x2={width} y1={plotH} y2={plotH} />
      {bars.map((parts, i) => {
        let y = plotH;
        return (
          // eslint-disable-next-line react/no-array-index-key
          <g key={i}>
            {parts.map((value, j) => {
              const h = value ? Math.max(2, (value / top) * (plotH - 4)) : 0;
              y -= h;
              return h ? (
                <rect
                  // eslint-disable-next-line react/no-array-index-key
                  key={j}
                  x={2 + i * slot + (slot - barW) / 2}
                  y={y}
                  width={barW}
                  height={h}
                  rx="1.5"
                  fill={highlight === i && j === 0 ? colors[colors.length - 1] : colors[j]}
                />
              ) : null;
            })}
          </g>
        );
      })}
      {(xLabels || []).map(({ at, text }) => (
        <text
          key={text}
          x={2 + at * slot + slot / 2}
          y={height - 6}
          textAnchor={at === 0 ? "start" : at >= bars.length - 1 ? "end" : "middle"}
        >
          {text}
        </text>
      ))}
    </svg>
  );
}

BarChart.propTypes = {
  bars: PropTypes.arrayOf(PropTypes.arrayOf(PropTypes.number)).isRequired,
  colors: PropTypes.arrayOf(PropTypes.string).isRequired,
  xLabels: PropTypes.arrayOf(PropTypes.shape({ at: PropTypes.number, text: PropTypes.string })),
  height: PropTypes.number,
  width: PropTypes.number,
  label: PropTypes.string.isRequired,
  highlight: PropTypes.number,
};

BarChart.defaultProps = { xLabels: [], height: 150, width: 460, highlight: null };

/** One line across the last hour, small enough for a side rail, with the limit dashed. */
export function Sparkline({ values, limit, height, label, color }) {
  const width = 280;
  const top = Math.max(1, Math.ceil(Math.max(limit || 0, ...values.map((v) => v || 0))));
  const n = values.length;
  const yOf = (v) => 4 + (height - 8) * (1 - Math.min(v || 0, top) / top);
  const points = values
    .map((v, i) => `${(n > 1 ? (i * width) / (n - 1) : 0).toFixed(1)},${yOf(v).toFixed(1)}`)
    .join(" ");
  return (
    <svg
      className="kit-chart"
      viewBox={`0 0 ${width} ${height}`}
      height={height}
      width="100%"
      role="img"
      aria-label={label}
    >
      {limit ? (
        <line className="kit-chart__limit" x1="0" x2={width} y1={yOf(limit)} y2={yOf(limit)} strokeDasharray="4 4" />
      ) : null}
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

Sparkline.propTypes = {
  values: PropTypes.arrayOf(PropTypes.number).isRequired,
  limit: PropTypes.number,
  height: PropTypes.number,
  label: PropTypes.string.isRequired,
  color: PropTypes.string,
};

Sparkline.defaultProps = { limit: null, height: 64, color: "#1594ab" };
