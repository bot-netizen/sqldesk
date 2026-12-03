import React, { useEffect, useState } from "react";
import PropTypes from "prop-types";
import HtmlContent from "@sqldesk/viz/lib/components/HtmlContent";

import Link from "@/components/Link";
import toHtml from "@/lib/markdown";
import Notebook from "@/services/notebook";
import { Renderer } from "@/components/visualizations/visualizationComponents";

import CellFigure from "./CellFigure";
import { ResultTable } from "./NotebookCell";
import { isText, since, clock } from "./cellStatus";

/*
  A notebook as a report (plan/mocks/notebooks/Report.dc.html).

  What somebody who did not write it wants: the words and the results, in a
  column narrow enough to read, with no code and no working. Text cells are
  the prose; each code cell contributes what it shows -- its chart if it has
  one on, otherwise its table -- unless it was left out of the report from
  its menu. The same view is what a public link opens.
*/

// What a table shows before "Show all", and a chart's height until dragged
// in Edit: Report.dc.html's four rows, and its legend, 220px of bars and
// labels.
const REPORT_ROWS = 4;
const REPORT_CHART_HEIGHT = 274;

export default function NotebookReport({
  notebook,
  cells,
  viewToggle,
  actions,
  onEdit,
  exportRef,
  fetchResult,
  downloadable,
}) {
  const shown = cells.filter((cell) => !(cell.options || {}).leaveOutOfReport);
  const outputs = shown.filter((cell) => !isText(cell) && cell.last_run_at && !(cell.options || {}).hideOutput);
  const firstText = shown.find(isText);

  return (
    <div className="nb-report" data-test="NotebookReport" ref={exportRef}>
      <div className="nb-report-head">
        <div className="nb-report-title">
          <div className="nb-report-crumb" data-test="ReportCrumb">
            <Link href="notebooks">Notebooks</Link>
          </div>
          <h1 data-test="ReportName">{notebook.name}</h1>
          <div className="nb-report-sub" data-test="ReportSummary">
            {reportLine(notebook, cells)}
          </div>
        </div>
        {(viewToggle || actions) && (
          <div className="nb-report-actions">
            {viewToggle}
            {actions}
          </div>
        )}
      </div>

      {shown.map((cell) => {
        if (isText(cell)) {
          const source = cell === firstText ? withoutTitle(cell.source, notebook.name) : cell.source;
          return (source || "").trim() ? (
            <HtmlContent key={cell.id} className="nb-report-text">
              {toHtml(source)}
            </HtmlContent>
          ) : null;
        }
        if (!outputs.includes(cell)) {
          return null;
        }
        return (
          <ReportOutput
            key={cell.id}
            cell={cell}
            notebookId={notebook.id}
            fetchResult={fetchResult}
            downloadable={downloadable}
          />
        );
      })}

      <div className="nb-report-foot" data-test="ReportFoot">
        <span data-test="ReportFootText">
          {`${cells.length} ${cells.length === 1 ? "cell" : "cells"}, ${outputs.length} shown here. Code and working cells stay in Edit.`}
        </span>
        {onEdit && (
          <button type="button" className="nb-linkish nb-foot-push" onClick={onEdit} data-test="ReportToEdit">
            How these numbers were made
          </button>
        )}
      </div>
    </div>
  );
}

NotebookReport.propTypes = {
  notebook: PropTypes.object.isRequired,
  cells: PropTypes.arrayOf(PropTypes.object).isRequired,
  viewToggle: PropTypes.node,
  actions: PropTypes.node,
  onEdit: PropTypes.func,
  exportRef: PropTypes.oneOfType([PropTypes.func, PropTypes.object]),
  // How a cell's stored result is fetched. A reader on a public link has no
  // account, so the public page fetches through the link's own endpoint.
  fetchResult: PropTypes.func,
  // Whether tables offer a CSV download. Not on a public link: what was
  // shared is the report, not an export of the data behind it.
  downloadable: PropTypes.bool,
};

NotebookReport.defaultProps = {
  viewToggle: null,
  actions: null,
  onEdit: null,
  exportRef: null,
  fetchResult: (notebookId, cellId) => Notebook.cellResult(notebookId, cellId),
  downloadable: true,
};

/*
  "Updated today at 06:00 · runs on a schedule · by Dev": how fresh, how it
  stays fresh, and whose it is.
*/
export function reportLine(notebook, cells, now = Date.now()) {
  let latest = null;
  cells.forEach((cell) => {
    if (cell.last_run_at && (!latest || new Date(cell.last_run_at) > new Date(latest))) {
      latest = cell.last_run_at;
    }
  });
  const parts = [];
  if (latest) {
    const day = new Date(latest).toDateString() === new Date(now).toDateString();
    parts.push(day ? `Updated today at ${clock(latest)}` : `Updated ${since(latest, now)}`);
  } else {
    parts.push("Not run yet");
  }
  if (notebook.schedule) {
    parts.push("runs on a schedule");
  }
  if (notebook.user && notebook.user.name) {
    parts.push(`by ${notebook.user.name}`);
  }
  return parts.join(" · ");
}

/*
  The first text cell usually opens with the notebook's own name as a
  heading. Under a title that already says it, the report leaves it off.
*/
export function withoutTitle(source, name) {
  const lines = (source || "").split("\n");
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) {
    return source;
  }
  const heading = lines[first].match(/^#{1,6}\s+(.*)$/);
  if (heading && heading[1].trim().toLowerCase() === (name || "").trim().toLowerCase()) {
    return lines.slice(first + 1).join("\n");
  }
  return source;
}

function ReportOutput({ cell, notebookId, fetchResult, downloadable }) {
  const [result, setResult] = useState(null);
  const [all, setAll] = useState(false);
  const options = cell.options || {};
  const chart = options.visualization || null;
  const showChart = chart && (options.view || "chart") === "chart";

  useEffect(() => {
    let live = true;
    fetchResult(notebookId, cell.id)
      .then((found) => live && setResult(found))
      .catch(() => live && setResult(null));
    return () => {
      live = false;
    };
  }, [fetchResult, notebookId, cell.id, cell.latest_result_id]);

  const data = result && result.data;
  if (!data) {
    return null;
  }
  if (options.produced === "text") {
    const text = (data.rows || []).map((row) => row.output).join("\n");
    return (
      <section className="nb-fig" aria-label={cell.name} data-test="ReportPrinted">
        <pre className="nb-failed-trace">{text}</pre>
      </section>
    );
  }
  if (options.produced === "figure") {
    let picture = null;
    try {
      const held = data.rows && data.rows[0] && data.rows[0].figure;
      picture = typeof held === "string" ? JSON.parse(held) : held;
    } catch (e) {
      picture = null;
    }
    return (
      <section className="nb-fig" aria-label={cell.name} data-test="ReportFigure">
        <CellFigure figure={picture} />
      </section>
    );
  }
  if (showChart) {
    return (
      <section className="nb-fig" aria-label={chart.name || cell.name} data-test="ReportChart">
        {chart.name && <h3 data-test="ReportChartTitle">{chart.name}</h3>}
        <div
          className="nb-report-chart"
          style={{ height: options.chartHeight || REPORT_CHART_HEIGHT }}
          data-test="ReportChartBody"
        >
          <Renderer type={chart.type} data={data} options={chart.options} visualizationName={chart.name} />
        </div>
      </section>
    );
  }
  const rows = data.rows || [];
  const total = result.handed_on !== null && result.handed_on !== undefined ? result.handed_on : rows.length;
  const visible = all ? rows : rows.slice(0, REPORT_ROWS);
  return (
    <section className="nb-fig nb-fig-table" aria-label={`${cell.name} table`} data-test="ReportTable">
      <div className="nb-table" data-test="ReportTableRows">
        <ResultTable columns={data.columns || []} rows={visible} />
      </div>
      <div className="nb-fig-foot" data-test="ReportTableFoot">
        <span data-test="ReportTableCount">{`${visible.length.toLocaleString("en-US")} of ${Number(
          total
        ).toLocaleString("en-US")} rows`}</span>
        {rows.length > REPORT_ROWS && (
          <button
            type="button"
            className="nb-linkish nb-foot-push"
            onClick={() => setAll(!all)}
            data-test="ReportShowAll"
          >
            {all ? "Show fewer" : "Show all"}
          </button>
        )}
        {downloadable && (
          <a
            className={rows.length > REPORT_ROWS ? null : "nb-foot-push"}
            href={Notebook.downloadUrl(notebookId, cell.id)}
            download
            data-test="ReportDownload"
          >
            Download CSV
          </a>
        )}
      </div>
    </section>
  );
}

ReportOutput.propTypes = {
  cell: PropTypes.object.isRequired,
  notebookId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  fetchResult: PropTypes.func.isRequired,
  downloadable: PropTypes.bool.isRequired,
};
