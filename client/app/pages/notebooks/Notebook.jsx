import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import Alert from "antd/lib/alert";
import Modal from "antd/lib/modal";
import { filter, find, map, reject, sortBy } from "lodash";

import navigateTo from "@/components/ApplicationArea/navigateTo";
import LoadingState from "@/components/items-list/components/LoadingState";
import notification from "@/services/notification";
import Notebook from "@/services/notebook";
import DataSource from "@/services/data-source";
import { fetchDataFromJob } from "@/services/query-result";

import NotebookBar, { ViewToggle, computeOf, sessionOf } from "./NotebookBar";
import ShareNotebookButton from "./ShareNotebookButton";
import { RefreshIcon } from "./icons";
import NotebookSidebar from "./NotebookSidebar";
import NotebookCell from "./NotebookCell";
import NotebookReport from "./NotebookReport";
import TextCell from "./TextCell";
import { AddBar, InsertCell } from "./AddCells";
import NotebookScheduleDialog from "./NotebookScheduleDialog";
import NotebookHelpDialog from "./NotebookHelpDialog";
import { cellState, isText, FAILED, NOT_RUN, STALE } from "./cellStatus";
import "./notebook.less";

/*
  A notebook: a chain of cells, where everything else here ends in one SELECT.
  Drawn as plan/mocks/notebooks/Main.dc.html, and checked against it.

  Two decisions on this page are the design rather than taste.

  **Opening it starts nothing.** The compute chip says where Python runs and
  whether a session is up; the first Python cell to run starts one. A Spark
  session takes a while to come up, and a page that paid that on open would
  not feel like a BI tool however fast the rest of it is.

  **A run refetches the notebook.** Running a cell changes the cells below it
  -- they go out of date, become runnable, or can no longer read what they
  read. Patching one cell's result in locally would leave every one of those
  wrong on the screen while right in the database.
*/
function NotebookPage({ notebookId }) {
  const [notebook, setNotebook] = useState(null);
  const [dataSources, setDataSources] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [running, setRunning] = useState(null);
  const [handoffs, setHandoffs] = useState([]);
  const [view, setView] = useState("edit");
  const [current, setCurrent] = useState(null);
  const [insertAt, setInsertAt] = useState(null);
  const [computeOpen, setComputeOpen] = useState(false);
  const [session, setSession] = useState(null);
  const [stopped, setStopped] = useState(null);
  const [justAdded, setJustAdded] = useState(null);
  const [placed, setPlaced] = useState(null);
  // What an export captures: the cells, not the page around them.
  const cellsRef = useRef(null);
  // Each cell's editor, so a table clicked in the sidebar lands in the one
  // somebody was typing in.
  const editors = useRef({});

  const load = useCallback(() => {
    return Notebook.get(notebookId)
      .then(setNotebook)
      .catch(() =>
        setLoadError("This notebook could not be opened. It may have been archived or is somebody's draft.")
      );
  }, [notebookId]);

  /*
    The names the cells have handed over and the columns inside them: what
    the editor completes against and the sidebar's Data tab lists. After the
    notebook rather than with it, because reading them opens the notebook's
    DuckDB file and nothing on this page waits for that.
  */
  const loadHandoffs = useCallback(() => {
    return Notebook.handoffs(notebookId)
      .then(({ handoffs: found }) => setHandoffs(found || []))
      .catch(() => setHandoffs([]));
  }, [notebookId]);

  useEffect(() => {
    load().then(loadHandoffs);
    DataSource.query()
      .then(setDataSources)
      .catch(() => setDataSources([]));
  }, [load, loadHandoffs]);

  const cells = useMemo(() => sortBy(notebook ? notebook.cells : [], "position"), [notebook]);
  const code = useMemo(() => filter(cells, (cell) => !isText(cell)), [cells]);
  const compute = notebook ? computeOf(notebook) : null;
  const shownSession = notebook ? sessionOf(notebook, session) : null;

  // The cell the outline marks and A / B add around: the one last touched,
  // and before that the first that runs.
  const selected = current || (code[0] && code[0].id) || null;

  /*
    Where the "+ Add cell" divider stays out (Main.dc.html draws it under
    orders): under the cell last run or added, and before either, the first
    that runs. Not the selected cell: selecting happens on mouse down, and a
    divider that moved then would shift the page under the pointer, so the
    click would land on something else.
  */
  const dividerAfter = (placed && cells.some((cell) => cell.id === placed) && placed) || (code[0] && code[0].id);

  /*
    The session, polled only while it is changing (starting, or a cell is
    running on it). A page left open does not ask every two seconds whether
    nothing is still happening.
  */
  const sessionState = shownSession ? shownSession.state : null;
  useEffect(() => {
    if (!notebook || !(running || sessionState === "starting" || sessionState === "running")) {
      return undefined;
    }
    let live = true;
    const ask = () =>
      Notebook.session(notebookId)
        .then((found) => live && found && found.state && setSession(found))
        .catch(() => {});
    const tick = setInterval(ask, 2000);
    ask();
    return () => {
      live = false;
      clearInterval(tick);
    };
  }, [notebook, notebookId, running, sessionState]);

  const onCellChanged = useCallback(
    (saved) => {
      // `null` means "something ran": reload, because the cells below this
      // one have changed even though nothing about them was edited.
      if (!saved) {
        return load().then(loadHandoffs);
      }
      const renamed = !!find(cells, (one) => one.id === saved.id && one.name !== saved.name);
      setNotebook((was) =>
        was ? { ...was, cells: map(was.cells, (one) => (one.id === saved.id ? { ...one, ...saved } : one)) } : was
      );
      return renamed ? loadHandoffs() : Promise.resolve();
    },
    [cells, load, loadHandoffs]
  );

  const onCellRemoved = useCallback((removed) => {
    setNotebook((was) => (was ? { ...was, cells: reject(was.cells, (one) => one.id === removed.id) } : was));
  }, []);

  /*
    A new cell, at `index` in the list (the end when not given). The server
    makes room when it is given a position.
  */
  const addCell = useCallback(
    (kind, index = null, source = "") => {
      const before = index !== null && index < cells.length ? cells[index] : null;
      const body = { kind };
      if (before) {
        body.position = before.position;
      }
      if (source) {
        body.source = source;
      }
      Notebook.addCell(notebookId, body)
        .then((added) => {
          setJustAdded(added.id);
          setCurrent(added.id);
          setPlaced(added.id);
          return load().then(() => added);
        })
        .then((added) => scrollToCell(added.id))
        .catch((reason) => notification.error((reason && reason.message) || "The cell could not be added."));
    },
    [cells, notebookId, load]
  );

  const moveCell = useCallback(
    (cell, by) => {
      const at = cells.findIndex((one) => one.id === cell.id);
      const other = cells[at + by];
      if (!other) {
        return;
      }
      Promise.all([
        Notebook.moveCell(notebookId, cell.id, other.position),
        Notebook.moveCell(notebookId, other.id, cell.position),
      ])
        .then(load)
        .then(() => scrollToCell(cell.id))
        .catch((reason) => notification.error((reason && reason.message) || "The cell could not be moved."));
    },
    [cells, notebookId, load]
  );

  const rename = useCallback(
    (name) => {
      if (!name) {
        // A notebook with no name is a row nobody can find again.
        return;
      }
      Notebook.save(notebookId, { name }).then(setNotebook);
    },
    [notebookId]
  );

  const publish = useCallback(() => {
    Notebook.save(notebookId, { is_draft: false }).then(setNotebook);
  }, [notebookId]);

  /*
    Where Run all stopped: the first failed cell after it, and how many
    runnable cells below it did not run.
  */
  const markStopped = useCallback((found) => {
    const ordered = sortBy(found.cells, "position").filter((cell) => !isText(cell));
    const at = ordered.findIndex((cell) => cellState(cell) === FAILED);
    setStopped(at >= 0 ? { cell: ordered[at].id, below: ordered.length - at - 1 } : null);
    return at >= 0;
  }, []);

  /*
    A cell that failed says so itself -- its error, the line, and where Run
    all stopped -- so a toast repeating it said it twice, and with the
    whole traceback it covered the cell that was saying it. A toast only
    when no cell shows what went wrong: the job itself was lost, or refused.
  */
  const runAll = useCallback(() => {
    setRunning("all");
    setStopped(null);
    Notebook.runAll(notebookId)
      .then((response) => fetchDataFromJob(response.job.id))
      .then(() => load())
      .catch((reason) => {
        const message = reason && reason.message ? reason.message : String(reason || "The notebook did not finish.");
        return Notebook.get(notebookId)
          .then((found) => {
            setNotebook(found);
            if (!markStopped(found)) {
              notification.error(message);
            }
          })
          .catch(() => notification.error(message));
      })
      .finally(() => {
        setRunning(null);
        loadHandoffs();
      });
  }, [notebookId, load, loadHandoffs, markStopped]);

  /*
    "Run up to here": every cell above this one that has not run or is out
    of date, in order, then this one. Stops at the first that fails.
  */
  const runUpTo = useCallback(
    (target) => {
      const queue = cells.filter(
        (cell) =>
          !isText(cell) &&
          (cell.id === target.id ||
            (cell.position < target.position && [NOT_RUN, STALE, FAILED].includes(cellState(cell))))
      );
      setRunning("all");
      setStopped(null);
      queue
        .reduce(
          (chain, cell) =>
            chain.then(() =>
              Notebook.runCell(notebookId, cell.id).then((response) => fetchDataFromJob(response.job.id))
            ),
          Promise.resolve()
        )
        .then(
          () => load(),
          (reason) =>
            Notebook.get(notebookId)
              .then((found) => {
                setNotebook(found);
                if (!found.cells.some((cell) => !isText(cell) && cellState(cell) === FAILED)) {
                  notification.error((reason && reason.message) || "A cell failed.");
                }
              })
              .catch(() => notification.error((reason && reason.message) || "A cell failed."))
        )
        .finally(() => {
          setRunning(null);
          loadHandoffs();
        });
    },
    [cells, notebookId, load, loadHandoffs]
  );

  const stop = useCallback(() => {
    Notebook.stop(notebookId).then(({ stopped: was }) => {
      if (!was) {
        notification.warning("There was no cell running to stop.");
      }
    });
  }, [notebookId]);

  const schedule = useCallback(() => {
    NotebookScheduleDialog.showModal({ notebook }).onClose((wanted) =>
      Notebook.setSchedule(notebookId, wanted)
        .then((saved) => {
          setNotebook(saved);
          notification.success(wanted ? "This notebook will run on its schedule." : "The schedule has been removed.");
        })
        .catch((reason) => notification.error((reason && reason.message) || "That schedule could not be saved."))
    );
  }, [notebook, notebookId]);

  const chooseCompute = useCallback(
    (id) => {
      Notebook.setCompute(notebookId, id)
        .then((saved) => {
          setNotebook(saved);
          setSession(null);
        })
        .catch((reason) => notification.error((reason && reason.message) || "The compute could not be changed."));
    },
    [notebookId]
  );

  const stopSession = useCallback(() => {
    Notebook.detach(notebookId)
      .then(() => Notebook.session(notebookId).catch(() => null))
      .then((found) => setSession(found && found.state ? found : { state: "stopped", stopped_reason: "stopped" }));
  }, [notebookId]);

  const remove = useCallback(() => {
    Modal.confirm({
      title: `Delete ${notebook ? notebook.name : "this notebook"}?`,
      content: "Its cells and their results go with it. A schedule on it stops.",
      okText: "Delete",
      okType: "danger",
      cancelText: "Keep it",
      onOk: () => Notebook.archive(notebookId).then(() => navigateTo("notebooks")),
    });
  }, [notebook, notebookId]);

  const insertName = useCallback(
    (name) => {
      const editor = editors.current[selected];
      if (editor && editor.current) {
        editor.current.paste(name);
        editor.current.focus();
      } else {
        notification.warning(`Select a SQL cell first, then click ${name} to put it in.`);
      }
    },
    [selected]
  );

  const registerEditor = useCallback((id, ref) => {
    if (ref) {
      editors.current[id] = ref;
    } else {
      delete editors.current[id];
    }
  }, []);

  /*
    A and B add a cell above or below the selected one, then the kind's
    letter -- the menu opens where the cell will go. Not while typing.
  */
  useEffect(() => {
    if (!notebook || !notebook.can_edit || view !== "edit") {
      return undefined;
    }
    const onKey = (e) => {
      const target = e.target;
      const typing =
        target &&
        (target.isContentEditable ||
          /^(input|textarea|select)$/i.test(target.tagName) ||
          (target.closest && target.closest(".ace_editor, .nb-add-menu, .ant-modal")));
      if (typing || e.metaKey || e.ctrlKey || e.altKey) {
        return;
      }
      const at = cells.findIndex((cell) => cell.id === selected);
      if (at < 0) {
        return;
      }
      if (e.key === "a" || e.key === "b") {
        e.preventDefault();
        setInsertAt(e.key === "a" ? at : at + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [notebook, view, cells, selected]);

  if (loadError) {
    return <Alert type="warning" showIcon message={loadError} className="nb-load-error" />;
  }
  if (!notebook) {
    return <LoadingState className="" />;
  }

  const canEdit = !!notebook.can_edit;
  const jump = (cell) => {
    setCurrent(cell.id);
    scrollToCell(cell.id);
  };

  const cellProps = (cell, index) => ({
    cell,
    notebookId: notebook.id,
    canEdit,
    onChanged: onCellChanged,
    onRemoved: onCellRemoved,
    onMove: moveCell,
    isFirst: index === 0,
    isLast: index === cells.length - 1,
  });

  const insertHere = (index) => (
    <InsertCell
      key={`insert-${index}`}
      open={insertAt === index}
      here={cells[index - 1].id === dividerAfter}
      onOpen={() => setInsertAt(index)}
      onClose={() => setInsertAt((was) => (was === index ? null : was))}
      label={`Add a cell between ${cells[index - 1].name || "the text"} and ${cells[index].name || "the text"}`}
      compute={compute}
      onAdd={(kind) => addCell(kind, index)}
      onChangeCompute={
        canEdit
          ? () => {
              setInsertAt(null);
              setComputeOpen(true);
            }
          : null
      }
    />
  );

  return (
    <div className="nb-screen">
      <div className="notebook-page nb-page" data-test="NotebookPage">
        {view === "report" ? (
          <NotebookReport
            notebook={notebook}
            cells={cells}
            viewToggle={<ViewToggle view={view} onView={setView} />}
            actions={
              <>
                {canEdit && (
                  <button
                    type="button"
                    className="nb-btn"
                    onClick={runAll}
                    disabled={!!running || code.length === 0}
                    data-test="RefreshReport"
                  >
                    <RefreshIcon />
                    {running === "all" ? "Refreshing…" : "Refresh"}
                  </button>
                )}
                <ShareNotebookButton notebook={notebook} getExportTarget={() => cellsRef.current} onChanged={load} />
              </>
            }
            onEdit={() => setView("edit")}
            exportRef={cellsRef}
          />
        ) : (
          <>
            <NotebookBar
              notebook={notebook}
              cells={cells}
              session={session}
              view={view}
              onView={setView}
              running={running}
              onRename={rename}
              onRunAll={runAll}
              onStop={stop}
              onSchedule={schedule}
              onPublish={publish}
              onCompute={chooseCompute}
              onStopSession={stopSession}
              computeOpen={computeOpen}
              onComputeOpen={setComputeOpen}
              onHelp={() => NotebookHelpDialog.showModal({})}
              onDelete={remove}
              getExportTarget={() => cellsRef.current}
              onShared={load}
            />
            <div className="nb-body" data-test="NotebookBody">
              <NotebookSidebar
                cells={cells}
                running={running}
                current={selected}
                onJump={jump}
                handoffs={handoffs}
                dataSources={dataSources}
                compute={compute}
                onInsertName={insertName}
                onAddSnippet={(source) => addCell("python", null, source)}
                canEdit={canEdit}
              />
              <main className="nb-cells" data-test="NotebookCells" ref={cellsRef}>
                {cells.length === 0 && <EmptyNotebook />}
                {map(cells, (cell, index) => (
                  <React.Fragment key={cell.id}>
                    {canEdit && index > 0 && insertHere(index)}
                    {isText(cell) ? (
                      <TextCell {...cellProps(cell, index)} editing={justAdded === cell.id} />
                    ) : (
                      <NotebookCell
                        {...cellProps(cell, index)}
                        cells={cells}
                        dataSources={dataSources}
                        compute={compute}
                        /*
                        Only the cells above this one: a reference downward
                        does not resolve, and completing one would be the
                        editor suggesting a mistake.
                      */
                        available={sortBy(
                          filter(handoffs, (one) => one.position < cell.position),
                          "position"
                        )}
                        running={running}
                        onRunningChanged={(busy) => {
                          setRunning(busy ? cell.id : null);
                          if (busy) {
                            setPlaced(cell.id);
                          }
                        }}
                        onRunUpTo={runUpTo}
                        current={selected}
                        onSelect={setCurrent}
                        registerEditor={registerEditor}
                        stoppedRunAll={stopped && stopped.cell === cell.id ? stopped.below : null}
                        focusOnMount={justAdded === cell.id}
                      />
                    )}
                  </React.Fragment>
                ))}
                {canEdit && <AddBar compute={compute} onAdd={(kind) => addCell(kind)} />}
              </main>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

NotebookPage.propTypes = {
  notebookId: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
};

/*
  What this is, for somebody who arrived from Queries and has no reason to
  guess. On an empty notebook, where somebody is deciding whether to bother.
*/
function EmptyNotebook() {
  return (
    <div className="nb-empty" data-test="NotebookEmpty">
      <h2>A notebook is for work one SELECT cannot hold.</h2>
      <p>
        A query ends in one statement and a dashboard draws what it returned. A notebook chains steps: pull this, join
        it to that, reshape it in Python, look. Each step is named, so the next one can read it.
      </p>
      <p>Start with a SQL cell. A Python cell reads what a SQL cell above it fetched.</p>
    </div>
  );
}

/*
  Jump to a cell.

  The page does not scroll, `.application-layout-content` does, so the
  scrolling ancestor is found and scrolled by hand -- which also lets the
  cell sit clear of the top edge rather than jammed against it. Falls back
  to `scrollIntoView` where nothing scrolls (the public page, a test).
*/
export function scrollToCell(cellId) {
  const found = document.getElementById(`cell-${cellId}`);
  if (!found) {
    return;
  }
  let scroller = found.parentElement;
  while (scroller && scroller !== document.body) {
    const style = window.getComputedStyle(scroller);
    const scrolls = /(auto|scroll)/.test(style.overflowY);
    if (scrolls && scroller.scrollHeight > scroller.clientHeight) {
      const top = found.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTo({ top: top - 12, behavior: "smooth" });
      return;
    }
    scroller = scroller.parentElement;
  }
  if (found.scrollIntoView) {
    found.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/*
  How big this notebook is and how much of the warehouse it touches, for the
  list. Data sources counted distinctly: eight cells against one warehouse
  is one source.
*/
export function countOf(cells) {
  const sources = new Set();
  cells.forEach((cell) => cell.data_source_id && sources.add(cell.data_source_id));
  return { cells: cells.length, dataSources: sources.size };
}

export default NotebookPage;
