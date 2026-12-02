import React, { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import Dropdown from "antd/lib/dropdown";
import Menu from "antd/lib/menu";
import Modal from "antd/lib/modal";
import HtmlContent from "@sqldesk/viz/lib/components/HtmlContent";

import toHtml from "@/lib/markdown";
import Notebook from "@/services/notebook";

import { DotsIcon } from "./icons";
import popupInPage from "./popup";

/*
  A text cell: headings, notes and links between the code, in Markdown.

  It never runs and has no name, because nothing reads it. It is what turns
  a notebook into something somebody else can follow, and it is most of what
  the report shows -- so it is drawn as text on the page, not as a box like
  the code cells.

  Rendered through `lib/markdown` and `HtmlContent`, which runs it through
  DOMPurify: raw HTML in Markdown passes through, and that is the only safe
  way to put it in the page.
*/
export default function TextCell({
  cell,
  notebookId,
  canEdit,
  onChanged,
  onRemoved,
  onMove,
  isFirst,
  isLast,
  editing,
}) {
  const [open, setOpen] = useState(editing);
  const [draft, setDraft] = useState(cell.source || "");
  const box = useRef(null);
  const left = !!(cell.options || {}).leaveOutOfReport;

  useEffect(() => setDraft(cell.source || ""), [cell.source]);
  useEffect(() => {
    if (open && box.current) {
      box.current.focus();
      box.current.style.height = "auto";
      box.current.style.height = `${box.current.scrollHeight}px`;
    }
  }, [open]);

  const save = (changes) =>
    Notebook.saveCell(notebookId, cell.id, changes).then((saved) => {
      onChanged(saved);
      return saved;
    });

  const done = () => {
    setOpen(false);
    if (draft !== (cell.source || "")) {
      save({ source: draft });
    }
  };

  const remove = () =>
    Modal.confirm({
      title: "Delete this text?",
      okText: "Delete",
      okType: "danger",
      cancelText: "Keep it",
      onOk: () => Notebook.deleteCell(notebookId, cell.id).then(() => onRemoved(cell)),
    });

  if (open && canEdit) {
    return (
      <section
        id={`cell-${cell.id}`}
        className="nb-text-editor notebook-cell"
        aria-label="Text cell"
        data-test="TextCellEditor"
      >
        <textarea
          ref={box}
          value={draft}
          placeholder="## A heading, then a sentence or two on what the next cells do."
          onChange={(e) => {
            setDraft(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${e.target.scrollHeight}px`;
          }}
          onBlur={done}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setDraft(cell.source || "");
              setOpen(false);
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              done();
            }
          }}
          aria-label="Text, in Markdown"
          data-test="TextCellInput"
        />
        <div className="nb-text-editor-foot">
          <span>Markdown. Ctrl+Enter or click away to finish.</span>
          <button type="button" className="nb-btn nb-btn-small" onMouseDown={(e) => e.preventDefault()} onClick={done}>
            Done
          </button>
        </div>
      </section>
    );
  }

  const menu = (
    <Menu className="nb-menu">
      <Menu.Item key="report" onClick={() => save({ options: { ...(cell.options || {}), leaveOutOfReport: !left } })}>
        <span className="nb-check">{left ? "✓" : ""}</span>Leave out of the report
      </Menu.Item>
      <Menu.Divider />
      <Menu.Item key="up" disabled={isFirst} onClick={() => onMove(cell, -1)}>
        <span className="nb-check" />
        Move up
      </Menu.Item>
      <Menu.Item key="down" disabled={isLast} onClick={() => onMove(cell, 1)}>
        <span className="nb-check" />
        Move down
      </Menu.Item>
      <Menu.Divider />
      <Menu.Item key="remove" danger onClick={remove}>
        <span className="nb-check" />
        Delete text
      </Menu.Item>
    </Menu>
  );

  return (
    <section
      id={`cell-${cell.id}`}
      className={cx("nb-text notebook-cell", { "is-editable": canEdit })}
      aria-label="Text cell"
      data-test="TextCell"
      onClick={(e) => {
        // A link in the text is a link, not a way into editing it.
        if (canEdit && !(e.target.closest && e.target.closest("a, button, .ant-dropdown"))) {
          setOpen(true);
        }
      }}
    >
      {(cell.source || "").trim() ? (
        <HtmlContent className="nb-text-body">{toHtml(cell.source)}</HtmlContent>
      ) : (
        <span className="nb-text-empty">{canEdit ? "Empty text. Click to write." : ""}</span>
      )}
      {canEdit && (
        <Dropdown overlay={menu} trigger={["click"]} placement="bottomRight" getPopupContainer={popupInPage}>
          <button type="button" className="nb-btn nb-btn-quiet nb-icon-btn nb-text-menu" aria-label="Text cell menu">
            <DotsIcon />
          </button>
        </Dropdown>
      )}
    </section>
  );
}

TextCell.propTypes = {
  cell: PropTypes.object.isRequired,
  notebookId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  canEdit: PropTypes.bool,
  onChanged: PropTypes.func,
  onRemoved: PropTypes.func,
  onMove: PropTypes.func,
  isFirst: PropTypes.bool,
  isLast: PropTypes.bool,
  // A text cell somebody has just added opens ready to type in.
  editing: PropTypes.bool,
};

TextCell.defaultProps = {
  canEdit: false,
  onChanged: () => {},
  onRemoved: () => {},
  onMove: () => {},
  isFirst: false,
  isLast: false,
  editing: false,
};
