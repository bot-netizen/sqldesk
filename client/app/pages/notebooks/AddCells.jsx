import React, { useEffect, useRef } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Dropdown from "antd/lib/dropdown";

import { PlusIcon } from "./icons";
import popupInPage from "./popup";

/*
  Adding a cell (plan/mocks/notebooks/AddCell.dc.html and Main.dc.html).

  Where the cell goes is the first decision, so the control is where the
  cell will be: a "+ Add cell" on every gap between two cells, shown under
  the pointer, and a bar under the last cell. The kind is the second, in a
  menu that says what each kind is for and what it needs. Scala is listed
  when it cannot be used, saying why: a choice that silently is not there
  leaves somebody wondering whether it exists.
*/

export const KINDS = [
  { kind: "sql", badge: "SQL", title: "SQL", short: "Query", key: "q" },
  { kind: "python", badge: "PY", title: "Python", short: "Python", key: "p" },
  { kind: "scala", badge: "SC", title: "Scala", short: "Scala", key: "s" },
  { kind: "text", badge: "T", title: "Text", short: "Text", key: "t" },
];

export function kindAvailable(kind, compute) {
  if (kind === "scala") {
    return !!compute && compute.kind === "spark";
  }
  return true;
}

function describeKind(kind, compute, onChangeCompute) {
  if (kind === "sql") {
    return "Query a data source, or the cells above it. Runs on SQLDesk; needs no compute.";
  }
  if (kind === "python") {
    return compute && compute.kind === "spark"
      ? `Runs on ${compute.name}. Python gets spark; cells above are DataFrames by name.`
      : "Runs in this notebook's compute. Cells above are DataFrames by name.";
  }
  if (kind === "scala") {
    if (kindAvailable("scala", compute)) {
      return `Runs on ${compute.name}, in the same Spark session as Python cells.`;
    }
    return (
      <>
        {`Needs a Spark cluster. This notebook uses ${(compute && compute.name) || "Local Python"}. `}
        {onChangeCompute && (
          // A link, not a button: inside the sentence it wraps with the
          // words around it, where a button moves whole to the next line.
          <a
            href="#compute"
            className="nb-linkish"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onChangeCompute();
            }}
            data-test="ChangeCompute"
          >
            Change compute
          </a>
        )}
      </>
    );
  }
  return "Headings, notes and links. Shows in the report.";
}

export function AddMenu({ compute, label, onAdd, onClose, onChangeCompute }) {
  const menu = useRef(null);

  useEffect(() => {
    // The letters work as soon as it opens, so the menu takes the focus.
    if (menu.current) {
      menu.current.focus();
    }
  }, []);

  const pick = (kind) => {
    if (kindAvailable(kind, compute)) {
      onAdd(kind);
    }
  };

  return (
    <div
      ref={menu}
      className="nb-add-menu"
      role="menu"
      aria-label={label}
      tabIndex={-1}
      data-test="AddCellMenu"
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) {
          return;
        }
        const found = KINDS.find((one) => one.key === e.key.toLowerCase());
        if (found) {
          e.preventDefault();
          pick(found.kind);
        }
        if (e.key === "Escape") {
          onClose();
        }
      }}
    >
      {KINDS.map((one) => {
        const usable = kindAvailable(one.kind, compute);
        return (
          <button
            key={one.kind}
            type="button"
            role="menuitem"
            className="nb-add-option"
            aria-disabled={!usable}
            onClick={() => pick(one.kind)}
            data-test={`AddCellOption-${one.kind}`}
          >
            <span className="nb-add-badge" data-test="AddCellBadge">
              {one.badge}
            </span>
            <span className="nb-add-text">
              <span className="nb-add-title" data-test="AddCellTitle">
                {one.title}
              </span>
              <span className="nb-add-desc" data-test="AddCellDesc">
                {describeKind(one.kind, compute, onChangeCompute)}
              </span>
            </span>
            <span className="nb-key" data-test="AddCellKey">
              {one.key.toUpperCase()}
            </span>
          </button>
        );
      })}
      <div className="nb-add-hint" data-test="AddCellHint">
        <span>
          With a cell selected: <span className="nb-key">A</span> adds above, <span className="nb-key">B</span> below,
          then the letter.
        </span>
      </div>
    </div>
  );
}

AddMenu.propTypes = {
  compute: PropTypes.object,
  label: PropTypes.string,
  onAdd: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  onChangeCompute: PropTypes.func,
};

AddMenu.defaultProps = { compute: null, label: "Add a cell", onChangeCompute: null };

/*
  The "+ Add cell" in a gap. Under the cell last run or added it is always
  out and takes its own room, as Main.dc.html draws it under orders: that is
  where somebody who just ran a cell looks next. Every other gap draws it
  over the gap, not in it (see `.nb-insert`), shown under the pointer only,
  so it costs no height and nothing jumps as the pointer crosses the page.
*/
export function InsertCell({ open, here, onOpen, onClose, label, compute, onAdd, onChangeCompute }) {
  return (
    <div
      className={cx("nb-insert", { "is-open": open, "is-here": here })}
      aria-label="Add a cell here"
      data-test="InsertCell"
    >
      <span className="nb-insert-line" />
      <Dropdown
        visible={open}
        onVisibleChange={(visible) => (visible ? onOpen() : onClose())}
        trigger={["click"]}
        placement="bottomCenter"
        getPopupContainer={popupInPage}
        overlay={
          <AddMenu
            compute={compute}
            label={label}
            onAdd={(kind) => {
              onClose();
              onAdd(kind);
            }}
            onClose={onClose}
            onChangeCompute={onChangeCompute}
          />
        }
      >
        <button type="button" className="nb-btn" aria-expanded={open} data-test="InsertCellButton">
          <PlusIcon />
          Add cell
        </button>
      </Dropdown>
      <span className="nb-insert-line" />
    </div>
  );
}

InsertCell.propTypes = {
  open: PropTypes.bool,
  here: PropTypes.bool,
  onOpen: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  label: PropTypes.string,
  compute: PropTypes.object,
  onAdd: PropTypes.func.isRequired,
  onChangeCompute: PropTypes.func,
};

InsertCell.defaultProps = { open: false, here: false, label: "Add a cell here", compute: null, onChangeCompute: null };

/* Under the last cell: every kind, one click each. */
export function AddBar({ compute, onAdd }) {
  return (
    <div className="nb-add-bar" data-test="AddBar">
      <span className="nb-add-label">Add a cell</span>
      {KINDS.map((one) => {
        const usable = kindAvailable(one.kind, compute);
        return (
          <button
            key={one.kind}
            type="button"
            className="nb-adder"
            aria-disabled={!usable}
            title={usable ? undefined : "Scala needs a Spark cluster. Change compute first."}
            onClick={() => usable && onAdd(one.kind)}
            data-test="AddCellKind"
          >
            <span className="nb-kind">{one.badge}</span>
            {one.short}
          </button>
        );
      })}
    </div>
  );
}

AddBar.propTypes = {
  compute: PropTypes.object,
  onAdd: PropTypes.func.isRequired,
};

AddBar.defaultProps = { compute: null };
