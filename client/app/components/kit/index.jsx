import React from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Popover from "antd/lib/popover";
import InfoCircleOutlined from "@ant-design/icons/InfoCircleOutlined";

import "./kit.less";

export { SERIES, KIND_COLORS, KIND_NAMES, KIND_DESCRIPTIONS, DATA_INK, DATA_INK_LIGHT } from "./series";
export { LineChart, BarChart, Sparkline, linePoints, scaleFor, useWidth } from "./charts";

/*
  The pieces the redesigned settings and admin pages share, so a card on the
  data source page and one on Admin → Overview are the same card. See
  kit.less for the reasoning behind each.
*/

export function Card({ title, aside, className, children, ...rest }) {
  return (
    <section className={cx("kit-card", className)} {...rest}>
      {(title || aside) && (
        <div className="kit-card__head">
          {title && <h2 className="kit-card__title">{title}</h2>}
          {aside && <span className="kit-card__aside">{aside}</span>}
        </div>
      )}
      {children}
    </section>
  );
}

Card.propTypes = {
  title: PropTypes.node,
  aside: PropTypes.node,
  className: PropTypes.string,
  children: PropTypes.node,
};

Card.defaultProps = { title: null, aside: null, className: null, children: null };

export function StatTile({ label, value, unit, note, tone }) {
  return (
    <div className={cx("kit-stat", tone && `kit-stat--${tone}`)} data-test="StatTile">
      <span className="kit-stat__label">{label}</span>
      <span className="kit-stat__value">
        {value}
        {unit && <span className="kit-stat__unit">{unit}</span>}
      </span>
      {note && <span className="kit-stat__note">{note}</span>}
    </div>
  );
}

StatTile.propTypes = {
  label: PropTypes.node.isRequired,
  value: PropTypes.node.isRequired,
  unit: PropTypes.node,
  note: PropTypes.node,
  tone: PropTypes.oneOf([null, "critical", "warning"]),
};

StatTile.defaultProps = { unit: null, note: null, tone: null };

export function Stats({ children }) {
  return <div className="kit-stats">{children}</div>;
}

Stats.propTypes = { children: PropTypes.node };
Stats.defaultProps = { children: null };

export function Chip({ tone, children }) {
  return <span className={cx("kit-chip", `kit-chip--${tone}`)}>{children}</span>;
}

Chip.propTypes = {
  tone: PropTypes.oneOf(["good", "warning", "critical", "neutral", "accent"]),
  children: PropTypes.node,
};

Chip.defaultProps = { tone: "neutral", children: null };

/**
 * A bar filled to each segment's share of `total`. One segment for a plain
 * meter, several for a split ("by kind of work"). `marker` draws a thin
 * line at that fraction -- a warning level.
 */
export function Meter({ segments, total, thin, marker, label }) {
  const safe = total > 0 ? total : 1;
  return (
    <span
      className={cx("kit-meter", thin && "kit-meter--thin")}
      role="img"
      aria-label={label || `${Math.round((100 * segments.reduce((a, s) => a + s.value, 0)) / safe)}%`}
    >
      {segments.map((segment, i) => (
        <span
          // eslint-disable-next-line react/no-array-index-key
          key={i}
          className="kit-meter__segment"
          style={{ width: `${Math.min(100, (100 * segment.value) / safe)}%`, background: segment.color }}
        />
      ))}
      {marker ? <span className="kit-meter__marker" style={{ left: `${marker * 100}%` }} /> : null}
    </span>
  );
}

Meter.propTypes = {
  segments: PropTypes.arrayOf(PropTypes.shape({ value: PropTypes.number, color: PropTypes.string })).isRequired,
  total: PropTypes.number.isRequired,
  thin: PropTypes.bool,
  marker: PropTypes.number,
  label: PropTypes.string,
};

Meter.defaultProps = { thin: false, marker: null, label: null };

/**
 * Rows that line up like a table without being one. `columns` is a CSS grid
 * template shared by the header and every row.
 *
 * Each row is a grid of its own, so give every column a width that does not
 * depend on its content -- `fr`, `minmax(0, ...)` or a length. An `auto`
 * column is sized row by row, and the columns after it stop lining up.
 */
export function AlignedRows({ columns, header, children, className }) {
  return (
    <div className={cx("kit-rows", className)} style={{ "--kit-cols": columns }}>
      {header && (
        <div className="kit-rows__head">
          {header.map((label, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <span key={i}>{label}</span>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

AlignedRows.propTypes = {
  columns: PropTypes.string.isRequired,
  header: PropTypes.arrayOf(PropTypes.node),
  children: PropTypes.node,
  className: PropTypes.string,
};

AlignedRows.defaultProps = { header: null, children: null, className: null };

/** One row of `AlignedRows`. With `onSelect` it is a button and can be pressed. */
export function AlignedRow({ onSelect, selected, children, ...rest }) {
  if (onSelect) {
    return (
      <button
        type="button"
        className="kit-rows__row"
        aria-pressed={selected ? "true" : "false"}
        onClick={onSelect}
        {...rest}
      >
        {children}
      </button>
    );
  }
  return (
    <div className="kit-rows__row" {...rest}>
      {children}
    </div>
  );
}

AlignedRow.propTypes = { onSelect: PropTypes.func, selected: PropTypes.bool, children: PropTypes.node };
AlignedRow.defaultProps = { onSelect: null, selected: false, children: null };

/** A name over a smaller line, the first cell of a row. */
export function Primary({ title, sub }) {
  return (
    <span className="kit-rows__primary">
      <span>{title}</span>
      {sub ? <span>{sub}</span> : null}
    </span>
  );
}

Primary.propTypes = { title: PropTypes.node.isRequired, sub: PropTypes.node };
Primary.defaultProps = { sub: null };

/** Labels and values, right-aligned in tabular figures. */
export function KeyValues({ items }) {
  return (
    <dl className="kit-kv">
      {items.map(({ k, v }) => (
        <div className="kit-kv__row" key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

KeyValues.propTypes = {
  items: PropTypes.arrayOf(PropTypes.shape({ k: PropTypes.node, v: PropTypes.node })).isRequired,
};

export function Legend({ items }) {
  return (
    <div className="kit-legend">
      {items.map(({ name, color, shape }) => (
        <span className="kit-legend__item" key={name}>
          <span
            className="kit-legend__swatch"
            style={
              shape === "square"
                ? { background: color, width: 10, height: 10, borderRadius: 2 }
                : shape === "ring"
                  ? { border: `2px solid ${color}`, width: 9, height: 9, borderRadius: 5, boxSizing: "border-box" }
                  : { background: color }
            }
          />
          {name}
        </span>
      ))}
    </div>
  );
}

Legend.propTypes = {
  items: PropTypes.arrayOf(
    PropTypes.shape({
      name: PropTypes.string,
      color: PropTypes.string,
      shape: PropTypes.oneOf(["line", "square", "ring"]),
    })
  ).isRequired,
};

/**
 * An "i" beside a label that says what it means, with an example. Opens on
 * hover, on a tap (phones have no hover) and on keyboard focus, and its text
 * is in the page for a screen reader -- so the label can stay short without
 * hiding the explanation from anyone.
 */
export function Info({ title, children, placement }) {
  return (
    <Popover
      title={title}
      content={<div className="kit-info__body">{children}</div>}
      trigger={["hover", "click", "focus"]}
      placement={placement}
      overlayClassName="kit-info__overlay"
    >
      <button
        type="button"
        className="kit-info"
        aria-label={typeof title === "string" ? `About ${title.toLowerCase()}` : "More about this"}
        onClick={(event) => event.preventDefault()}
      >
        <InfoCircleOutlined aria-hidden="true" />
      </button>
    </Popover>
  );
}

Info.propTypes = { title: PropTypes.node, children: PropTypes.node.isRequired, placement: PropTypes.string };
Info.defaultProps = { title: null, placement: "top" };

/** A label with its "i", for a field or a column header. */
export function LabelWithInfo({ children, info, title }) {
  return (
    <span className="kit-label-info">
      {children}
      <Info title={title || (typeof children === "string" ? children : null)}>{info}</Info>
    </span>
  );
}

LabelWithInfo.propTypes = {
  children: PropTypes.node.isRequired,
  info: PropTypes.node.isRequired,
  title: PropTypes.node,
};
LabelWithInfo.defaultProps = { title: null };
