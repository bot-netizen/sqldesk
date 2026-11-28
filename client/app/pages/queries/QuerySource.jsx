import { clamp, extend, find, includes, isEmpty, map, size as sizeOf } from "lodash";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import { useDebouncedCallback } from "use-debounce";
import useMedia from "use-media";
import Button from "antd/lib/button";
import Resizable from "@/components/Resizable";
import Parameters from "@/components/Parameters";
import EditInPlace from "@/components/EditInPlace";
import DynamicComponent from "@/components/DynamicComponent";
import recordEvent from "@/services/recordEvent";
import { ExecutionStatus } from "@/services/query-result";
import notification from "@/services/notification";
import * as queryFormat from "@/lib/queryFormat";

import QueryPageHeader from "./components/QueryPageHeader";
import QueryMetadata from "./components/QueryMetadata";
import ScheduleControl from "@/components/ScheduleControl";
import QueryVisualizationTabs from "./components/QueryVisualizationTabs";
import ResultTruncatedNotice from "./components/ResultTruncatedNotice";
import QueryExecutionStatus from "./components/QueryExecutionStatus";
import QuerySourceAlerts from "./components/QuerySourceAlerts";
import wrapQueryPage from "./components/wrapQueryPage";
import QueryExecutionMetadata from "./components/QueryExecutionMetadata";

import { getEditorComponents } from "@/components/queries/editor-components";
import useQuery from "./hooks/useQuery";
import useVisualizationTabHandler from "./hooks/useVisualizationTabHandler";
import useAutocompleteFlags from "./hooks/useAutocompleteFlags";
import useAutoLimitFlags from "./hooks/useAutoLimitFlags";
import useEstimateCostFlag from "./hooks/useEstimateCostFlag";
import confirmQueryCost from "./components/confirmQueryCost";
import { estimateQueryCost } from "@/services/query-cost";
import navigateTo from "@/components/ApplicationArea/navigateTo";
import useQueryExecute from "./hooks/useQueryExecute";
import runStreamQuery, { stopStreamQuery } from "@/services/stream-query";
import StreamStatus from "./components/StreamStatus";
import useQueryResultData from "@/lib/useQueryResultData";
import useQueryDataSources from "./hooks/useQueryDataSources";
import useQueryFlags from "./hooks/useQueryFlags";
import useQueryParameters from "./hooks/useQueryParameters";
import useAddNewParameterDialog from "./hooks/useAddNewParameterDialog";
import useSetQuerySchedule from "./hooks/useSetQuerySchedule";
import useAddVisualizationDialog from "./hooks/useAddVisualizationDialog";
import useEditVisualizationDialog from "./hooks/useEditVisualizationDialog";
import useDeleteVisualization from "./hooks/useDeleteVisualization";
import useUpdateQuery from "./hooks/useUpdateQuery";
import useUpdateQueryDescription from "./hooks/useUpdateQueryDescription";
import useUnsavedChangesAlert from "@/lib/hooks/useUnsavedChangesAlert";
import { runNow } from "@/services/freshness";

import "./components/QuerySourceDropdown"; // register QuerySourceDropdown
import "./QuerySource.less";

function chooseDataSourceId(dataSourceIds, availableDataSources) {
  availableDataSources = map(availableDataSources, (ds) => ds.id);
  return find(dataSourceIds, (id) => includes(availableDataSources, id)) || null;
}

// Sizing the editor to its content. Ace is absolutely positioned inside its
// container and so contributes no height of its own, which is why this is
// computed rather than left to the layout.
const EDITOR_LINE_HEIGHT = 18; // 13px JetBrains Mono as Ace spaces it
const EDITOR_CHROME_HEIGHT = 76; // wrapper padding plus the control strip
const EDITOR_MIN_LINES = 3;
const EDITOR_MAX_LINES = 20;

// How often a running stream re-reads its window. Fast enough to feel live,
// slow enough that a tab left open is not a load.
const STREAM_REFRESH_MS = 2000;

function QuerySource(props) {
  // `streamsOnly` makes this the stream editor: the same page, offering only
  // Kafka clusters, running against their windows rather than enqueueing a
  // job, and never storing a result. Everything else -- visualizations,
  // parameters, Add to dashboard -- is unchanged, which is the whole reason
  // for reusing this page rather than writing a second one.
  const streamsOnly = !!props.streamsOnly;

  // Where a newly saved query belongs. A stream query's home is the stream
  // editor; sending it to `queries/<id>/source` made saving a bounce through
  // the wrong editor, which redirected a moment later -- visible in the
  // address bar, and the address somebody copies.
  const { query, setQuery, markSaved, isDirty, saveQuery } = useQuery(props.query, (saved) =>
    streamsOnly ? `streams/query/${saved.id}` : saved.getUrl(true)
  );

  // "New Query" is the default name every query is born with. A stream query
  // deserves to say what it is before it is saved, because the page it opens
  // on is the only place somebody learns which editor they are in.
  useEffect(() => {
    if (streamsOnly && query.isNew() && query.name === "New Query") {
      setQuery(extend(query.clone(), { name: "New Streaming Query" }));
    }
    // Once, when the page opens with an unnamed new query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamsOnly]);
  const { dataSourcesLoaded, dataSources, dataSource } = useQueryDataSources(query, streamsOnly);
  const isStream = !!(dataSource && dataSource.streams_only);

  /*
    A saved query opens in the editor that can run it.

    A stream query reached through the ordinary Queries list would offer
    Execute, enqueue a job, and wait for a worker that will never find a window
    -- and an ordinary query reached through the stream editor would offer
    Start streaming for a warehouse. Either is a dead end somebody has to work
    out for themselves, so the page sends them to the right one instead.

    Replaced rather than pushed: the wrong editor should not be a stop on the
    way back.
  */
  useEffect(() => {
    if (!dataSourcesLoaded || query.isNew() || !dataSource) {
      return;
    }
    if (isStream !== streamsOnly) {
      navigateTo(isStream ? `streams/query/${query.id}` : `queries/${query.id}/source`, true);
    }
  }, [dataSourcesLoaded, dataSource, isStream, streamsOnly, query]);

  const [schema, setSchema] = useState([]);
  const queryFlags = useQueryFlags(query, dataSource);
  const [parameters, areParametersDirty, updateParametersDirtyFlag] = useQueryParameters(query);
  const [selectedVisualization, setSelectedVisualization] = useVisualizationTabHandler(query.visualizations);
  const { QueryEditor, SchemaBrowser } = getEditorComponents(dataSource && dataSource.type);
  const isMobile = !useMedia({ minWidth: 768 });

  useUnsavedChangesAlert(isDirty);

  const {
    queryResult,
    isExecuting: isQueryExecuting,
    executionStatus,
    executeQuery,
    error: executionError,
    cancelCallback: cancelExecution,
    isCancelling: isExecutionCancelling,
    updatedAt,
    loadedInitialResults,
  } = useQueryExecute(query);

  const queryResultData = useQueryResultData(queryResult);

  const editorRef = useRef(null);
  const [autocompleteAvailable, autocompleteEnabled, toggleAutocomplete] = useAutocompleteFlags(schema);
  const [autoLimitAvailable, autoLimitChecked, setAutoLimit] = useAutoLimitFlags(dataSource, query, setQuery);
  const [estimateAvailable, estimateFirst, setEstimateFirst] = useEstimateCostFlag(dataSource);
  const [isEstimating, setIsEstimating] = useState(false);

  const [handleQueryEditorChange] = useDebouncedCallback((queryText) => {
    setQuery(extend(query.clone(), { query: queryText }));
  }, 100);

  useEffect(() => {
    // TODO: ignore new pages?
    recordEvent("view_source", "query", query.id);
  }, [query.id]);

  useEffect(() => {
    document.title = query.name;
  }, [query.name]);

  const updateQuery = useUpdateQuery(query, setQuery);
  const updateQueryDescription = useUpdateQueryDescription(query, setQuery);
  const querySyntax = dataSource ? dataSource.syntax || "sql" : null;
  const isFormatQueryAvailable = queryFormat.isFormatQueryAvailable(querySyntax);
  const formatQuery = () => {
    try {
      const formattedQueryText = queryFormat.formatQuery(query.query, querySyntax);
      setQuery(extend(query.clone(), { query: formattedQueryText }));
    } catch (err) {
      notification.error(String(err));
    }
  };

  const handleDataSourceChange = useCallback(
    (dataSourceId) => {
      if (dataSourceId) {
        try {
          localStorage.setItem("lastSelectedDataSourceId", dataSourceId);
        } catch (e) {
          // `localStorage.setItem` may throw exception if there are no enough space - in this case it could be ignored
        }
      }
      if (query.data_source_id !== dataSourceId) {
        recordEvent("update_data_source", "query", query.id, { dataSourceId });
        const updates = {
          data_source_id: dataSourceId,
          latest_query_data_id: null,
          latest_query_data: null,
        };
        setQuery(extend(query.clone(), updates));
        updateQuery(updates, { successMessage: null }); // show message only on error
      }
    },
    [query, setQuery, updateQuery]
  );

  useEffect(() => {
    // choose data source id for new queries
    if (dataSourcesLoaded && queryFlags.isNew) {
      const firstDataSourceId = dataSources.length > 0 ? dataSources[0].id : null;
      const selectedDataSourceId = parseInt(localStorage.getItem("lastSelectedDataSourceId")) || null;

      handleDataSourceChange(
        chooseDataSourceId([query.data_source_id, selectedDataSourceId, firstDataSourceId], dataSources)
      );
    }
  }, [query.data_source_id, queryFlags.isNew, dataSourcesLoaded, dataSources, handleDataSourceChange]);

  const { refreshOptions, setInterval: setScheduleInterval } = useSetQuerySchedule(query, setQuery);
  const openAddNewParameterDialog = useAddNewParameterDialog(query, (newQuery, param) => {
    if (editorRef.current) {
      editorRef.current.paste(param.toQueryTextFragment());
      editorRef.current.focus();
    }
    setQuery(newQuery);
  });

  const handleSchemaItemSelect = useCallback((schemaItem) => {
    if (editorRef.current) {
      editorRef.current.paste(schemaItem);
    }
  }, []);

  const [selectedText, setSelectedText] = useState(null);

  const doExecuteQuery = useCallback(
    (skipParametersDirtyFlag = false, tick = false) => {
      if (!queryFlags.canExecute || (!skipParametersDirtyFlag && (areParametersDirty || isQueryExecuting))) {
        return;
      }
      if (isStream) {
        // The two-second refresh skips a beat rather than piling requests up
        // behind a slow one, and rests while the tab is hidden: a tab nobody
        // is looking at should not keep a consumer slot. It also runs quietly
        // -- no event row, no notification prompt, no "updated" -- where it
        // used to record an execution every two seconds, 1,800 an hour a tab.
        if (tick && (isQueryExecuting || document.hidden)) {
          return;
        }
        // Against the window, now, in the web process. Nothing is enqueued and
        // nothing is stored; see `services/stream-query`.
        executeQuery(runNow(), () => runStreamQuery(dataSource.id, selectedText || query.query), { quiet: tick });
        return;
      }
      const run = () => {
        if (isDirty || !isEmpty(selectedText)) {
          executeQuery(runNow(), () => {
            return query.getQueryResultByText(runNow(), selectedText);
          });
        } else {
          executeQuery();
        }
      };
      // Only when the "Estimate cost" box is ticked: the engine's figure first,
      // and the run only once the person has seen it and said so.
      if (estimateFirst && !isEstimating) {
        setIsEstimating(true);
        estimateQueryCost(query, selectedText)
          .catch(() => ({ estimate: null, reason: "The estimate failed." }))
          .then((answer) => confirmQueryCost({ dataSourceName: dataSource.name, answer, onRun: run }))
          .finally(() => setIsEstimating(false));
        return;
      }
      run();
    },
    [
      query,
      queryFlags.canExecute,
      areParametersDirty,
      isQueryExecuting,
      isDirty,
      selectedText,
      executeQuery,
      isStream,
      dataSource,
      estimateFirst,
      isEstimating,
    ]
  );

  /*
    Streaming: the same execute, on a timer.

    `Start streaming` rather than `Execute`, because they are not the same act.
    Executing runs something once; starting a stream holds a consumer, a broker
    connection and a slot for as long as the tab is open, and a button that did
    not say so would be one people press without meaning to.
  */
  const [streaming, setStreaming] = useState(false);
  useEffect(() => {
    if (!isStream && streaming) {
      setStreaming(false);
    }
  }, [isStream, streaming]);

  // Through a ref, because `doExecuteQuery` is rebuilt on every render -- an
  // effect depending on it tears down and re-arms constantly, and the first
  // version of this fired a burst of requests a second instead of one every
  // two. The timer depends only on whether streaming is on.
  const [startedAt, setStartedAt] = useState(null);
  useEffect(() => {
    setStartedAt(streaming ? Date.now() : null);
  }, [streaming]);

  const executeRef = useRef(doExecuteQuery);
  executeRef.current = doExecuteQuery;

  /*
    Leaving, said out loud.

    Stopping used to end the polling and tell the server nothing, so the
    consumer ran on until the check-in expired and every status read still
    said "consuming" against a stream somebody had just stopped. The same call
    covers the tab being closed and the query being navigated away from, which
    is the common case and the one nobody presses a button for.

    `leaveRef` holds what to leave, because by the time the cleanup runs the
    data source or the SQL may already have changed to something else.
  */
  const leaveRef = useRef(null);
  leaveRef.current = isStream && dataSource ? { id: dataSource.id, text: query.query } : null;

  const stopWatching = useCallback(() => {
    const leaving = leaveRef.current;
    if (leaving) {
      stopStreamQuery(leaving.id, leaving.text);
    }
  }, []);

  useEffect(() => {
    if (!streaming) {
      return undefined;
    }
    executeRef.current(true);
    const timer = setInterval(() => executeRef.current(true, true), STREAM_REFRESH_MS);
    return () => {
      clearInterval(timer);
      stopWatching();
    };
  }, [streaming, stopWatching]);

  // A closed tab never gets to run a React cleanup. `keepalive` is what makes
  // the request survive the page going away.
  useEffect(() => {
    window.addEventListener("pagehide", stopWatching);
    return () => window.removeEventListener("pagehide", stopWatching);
  }, [stopWatching]);

  const [isQuerySaving, setIsQuerySaving] = useState(false);

  const doSaveQuery = useCallback(() => {
    if (!isQuerySaving) {
      setIsQuerySaving(true);
      saveQuery().finally(() => setIsQuerySaving(false));
    }
  }, [isQuerySaving, saveQuery]);

  const addVisualization = useAddVisualizationDialog(query, queryResult, doSaveQuery, (newQuery, visualization) => {
    setQuery(newQuery);
    setSelectedVisualization(visualization.id);
  });
  const editVisualization = useEditVisualizationDialog(query, queryResult, (newQuery) => setQuery(newQuery));
  const deleteVisualization = useDeleteVisualization(query, setQuery);

  // Hoisted out of the JSX purely for legibility; only the editor strip
  // renders them.
  const saveButtonProps = queryFlags.canEdit && {
    text: (
      <React.Fragment>
        <span className="hidden-xs">Save</span>
        {isDirty && !isQuerySaving ? "*" : null}
      </React.Fragment>
    ),
    shortcut: "mod+s",
    onClick: doSaveQuery,
    loading: isQuerySaving,
  };

  const executeButtonProps = isStream
    ? {
        disabled: !queryFlags.canExecute || areParametersDirty,
        shortcut: "mod+enter, alt+enter, ctrl+enter, shift+enter",
        onClick: () => setStreaming((on) => !on),
        text: <span className="hidden-xs">{streaming ? "Stop" : "Start streaming"}</span>,
      }
    : {
        disabled: !queryFlags.canExecute || isQueryExecuting || areParametersDirty,
        loading: isEstimating,
        shortcut: "mod+enter, alt+enter, ctrl+enter, shift+enter",
        onClick: doExecuteQuery,
        text: <span className="hidden-xs">{selectedText === null ? "Execute" : "Execute Selected"}</span>,
      };

  // The editor used to be a flat 300px whatever the query was, which on a
  // one-line query is most of a screen of nothing sitting on top of the
  // results. This is only the default: Resizable writes flex-basis straight
  // onto the element when the handle is dragged, and an inline style outranks
  // the rule this variable feeds, so a size somebody chose is never overridden.
  const editorHeight = useMemo(() => {
    const lines = clamp(sizeOf((query.query || "").split("\n")), EDITOR_MIN_LINES, EDITOR_MAX_LINES);
    return lines * EDITOR_LINE_HEIGHT + EDITOR_CHROME_HEIGHT;
  }, [query.query]);

  return (
    <div
      className={cx("query-page-wrapper", {
        "query-fixed-layout": !isMobile,
        // A band down the page and a different header, because the difference
        // between "this ran once" and "this is running" is the thing somebody
        // has to know without reading anything.
        "query-stream-page": isStream,
        "query-stream-running": streaming,
      })}
      style={{ "--query-editor-height": `${editorHeight}px` }}
    >
      <QuerySourceAlerts query={query} dataSourcesAvailable={!dataSourcesLoaded || dataSources.length > 0} />
      <div className="container w-100 p-b-10">
        <QueryPageHeader
          query={query}
          dataSource={dataSource}
          sourceMode
          isDirty={isDirty}
          selectedVisualization={selectedVisualization}
          headerExtra={
            <DynamicComponent name="QuerySource.HeaderExtra" query={query}>
              {/*
                No schedule for a stream. A window exists only while somebody
                is watching it, so there is nothing for three in the morning to
                refresh -- offering the control would be offering a setting
                that silently does nothing.
              */}
              {/*
                In the header rather than beside the button it describes. It
                was next to Save, which reads better -- and the controls strip
                has no room for it: six controls, two buttons and a status with
                four figures in it, in a row that cannot wrap. It overlapped the
                Save button at any ordinary editor width.
              */}
              {isStream && (
                <StreamStatus
                  dataSource={dataSource}
                  query={query}
                  streaming={streaming}
                  startedAt={startedAt}
                  note={queryResult && queryResult.streamNote}
                  error={executionError}
                />
              )}
              {!queryFlags.isNew && !isStream && (
                <ScheduleControl
                  schedule={query.schedule}
                  isNew={query.isNew()}
                  refreshOptions={refreshOptions}
                  onSelectInterval={setScheduleInterval}
                  disabled={!queryFlags.canEdit || !queryFlags.canSchedule}
                />
              )}
            </DynamicComponent>
          }
          onChange={setQuery}
          onSaved={markSaved}
        />
      </div>
      <main className="query-fullscreen">
        <Resizable direction="horizontal" sizeAttribute="flex-basis" toggleShortcut="Alt+Shift+D, Alt+D">
          <nav>
            {dataSourcesLoaded && (
              <div className="editor__left__data-source">
                <DynamicComponent
                  name={"QuerySourceDropdown"}
                  dataSources={dataSources}
                  streamsOnly={streamsOnly}
                  value={dataSource ? dataSource.id : undefined}
                  disabled={!queryFlags.canEdit || !dataSourcesLoaded || dataSources.length === 0}
                  loading={!dataSourcesLoaded}
                  onChange={handleDataSourceChange}
                />
              </div>
            )}
            <div className="editor__left__schema">
              <SchemaBrowser
                dataSource={dataSource}
                options={query.options.schemaOptions}
                onOptionsUpdate={(schemaOptions) =>
                  setQuery(extend(query.clone(), { options: { ...query.options, schemaOptions } }))
                }
                onSchemaUpdate={setSchema}
                onItemSelect={handleSchemaItemSelect}
              />
            </div>

            {/* The description sat under the title for a while, which read well
                but pushed the SQL and everything below it down the page on every
                query that had one. Down here it is still in view without
                spending height the results need. */}
            {!query.isNew() && <QueryMetadata layout="table" query={query} showSchedule={false} />}
            {!queryFlags.isNew && (
              <div className="query-page-query-description">
                <EditInPlace
                  className="w-100"
                  isEditable={queryFlags.canEdit}
                  ignoreBlanks={false}
                  placeholder="Add description"
                  value={query.description}
                  onDone={updateQueryDescription}
                  editorProps={{ autoSize: { minRows: 2, maxRows: 6 } }}
                  multiline
                />
              </div>
            )}
          </nav>
        </Resizable>

        <div className="content">
          <div className="flex-fill p-relative">
            <div
              className="p-absolute d-flex flex-column p-l-15 p-r-15"
              style={{ left: 0, top: 0, right: 0, bottom: 0, overflow: "auto" }}
            >
              <Resizable direction="vertical" sizeAttribute="flex-basis">
                <div className="row editor">
                  <section className="query-editor-wrapper" data-test="QueryEditor">
                    <QueryEditor
                      ref={editorRef}
                      data-executing={isQueryExecuting ? "true" : null}
                      syntax={dataSource ? dataSource.syntax : null}
                      value={query.query}
                      schema={schema}
                      autocompleteEnabled={autocompleteAvailable && autocompleteEnabled}
                      onChange={handleQueryEditorChange}
                      onSelectionChange={setSelectedText}
                    />

                    <QueryEditor.Controls
                      addParameterButtonProps={{
                        title: "Add New Parameter",
                        shortcut: "mod+p",
                        onClick: openAddNewParameterDialog,
                      }}
                      formatButtonProps={{
                        title: isFormatQueryAvailable
                          ? "Format Query"
                          : "Query formatting is not supported for your Data Source syntax",
                        disabled: !dataSource || !isFormatQueryAvailable,
                        shortcut: isFormatQueryAvailable ? "mod+shift+f" : null,
                        onClick: formatQuery,
                      }}
                      saveButtonProps={saveButtonProps}
                      executeButtonProps={executeButtonProps}
                      autocompleteToggleProps={{
                        available: autocompleteAvailable,
                        enabled: autocompleteEnabled,
                        onToggle: toggleAutocomplete,
                      }}
                      autoLimitCheckboxProps={{
                        available: autoLimitAvailable,
                        checked: autoLimitChecked,
                        onChange: setAutoLimit,
                      }}
                      estimateCostCheckboxProps={
                        estimateAvailable && !isStream ? { checked: estimateFirst, onChange: setEstimateFirst } : false
                      }
                      dataSourceSelectorProps={
                        dataSource
                          ? {
                              disabled: !queryFlags.canEdit,
                              value: dataSource.id,
                              onChange: handleDataSourceChange,
                              options: map(dataSources, (ds) => ({ value: ds.id, label: ds.name })),
                            }
                          : false
                      }
                    />
                  </section>
                </div>
              </Resizable>

              {!queryFlags.isNew && <QueryMetadata layout="horizontal" query={query} />}

              <section className="query-results-wrapper">
                {query.hasParameters() && (
                  <div className="query-parameters-wrapper">
                    <Parameters
                      editable={queryFlags.canEdit}
                      sortable={queryFlags.canEdit}
                      disableUrlUpdate={queryFlags.isNew}
                      parameters={parameters}
                      onPendingValuesChange={() => updateParametersDirtyFlag()}
                      onValuesChange={() => {
                        updateParametersDirtyFlag(false);
                        doExecuteQuery(true);
                      }}
                      onParametersEdit={() => {
                        // save if query clean

                        if (!isDirty) {
                          saveQuery();
                        }
                      }}
                    />
                  </div>
                )}
                {/* The in-progress status is reported in the footer instead, so
                    it does not push the results down on every run. This is what
                    is left: an error, which has to be read, and the very first
                    run of a query, when there is no footer yet to report into. */}
                {/* Nothing is queued for a stream and there is no job to
                    cancel, so the prompt that offers both is for the ordinary
                    path only. What a stream has to say, it says in the strip
                    beside its button. */}
                {!isStream && (executionError || (isQueryExecuting && !queryResult)) && (
                  <div className="query-alerts">
                    <QueryExecutionStatus
                      status={executionStatus}
                      updatedAt={updatedAt}
                      error={executionError}
                      isCancelling={isExecutionCancelling}
                      onCancel={cancelExecution}
                    />
                  </div>
                )}

                <React.Fragment>
                  {!isStream && queryResultData.truncated === true && (
                    <ResultTruncatedNotice
                      rowCount={queryResultData.rows.length}
                      truncation={queryResultData.truncation}
                    />
                  )}
                  {queryResultData.log.length > 0 && (
                    <div className="query-results-log">
                      <p>Log Information:</p>
                      {map(queryResultData.log, (line, index) => (
                        <p key={`log-line-${index}`} className="query-log-line">
                          {line}
                        </p>
                      ))}
                    </div>
                  )}
                  {loadedInitialResults && !(queryFlags.isNew && !queryResult) && (
                    <QueryVisualizationTabs
                      queryResult={queryResult}
                      visualizations={query.visualizations}
                      showNewVisualizationButton={queryFlags.canEdit && queryResultData.status === ExecutionStatus.DONE}
                      canDeleteVisualizations={queryFlags.canEdit}
                      selectedTab={selectedVisualization}
                      onChangeTab={setSelectedVisualization}
                      onAddVisualization={addVisualization}
                      onDeleteVisualization={deleteVisualization}
                      refreshButton={
                        <Button
                          type="primary"
                          disabled={!queryFlags.canExecute || areParametersDirty}
                          loading={isQueryExecuting}
                          onClick={doExecuteQuery}
                        >
                          {!isQueryExecuting && <i className="zmdi zmdi-refresh m-r-5" aria-hidden="true" />}
                          Refresh Now
                        </Button>
                      }
                    />
                  )}
                </React.Fragment>
              </section>
            </div>
          </div>
          {queryResult && !queryResult.getError() && (
            <div className="bottom-controller-container">
              <QueryExecutionMetadata
                query={query}
                queryResult={queryResult}
                selectedVisualization={selectedVisualization}
                isQueryExecuting={isQueryExecuting}
                isStream={isStream}
                showUsage={!dataSource || dataSource.show_usage !== false}
                executionStatus={executionStatus}
                executionStartedAt={updatedAt}
                isCancelling={isExecutionCancelling}
                onCancel={cancelExecution}
                showEditVisualizationButton={!queryFlags.isNew && queryFlags.canEdit}
                onEditVisualization={editVisualization}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

QuerySource.propTypes = {
  query: PropTypes.object.isRequired, // eslint-disable-line react/forbid-prop-types
};

/*
  Exported rather than registered here, and registered in QuerySource.routes
  instead.

  A page that registers its own route has to be imported for the route to
  exist, and pages/index.js imports every page at startup -- so this page's
  Ace, a megabyte of SQL editor, was downloaded by everyone who opened a
  dashboard. Keeping the route's path in a file that does not import the
  component is what lets the component arrive when somebody actually opens
  the editor.
*/
export default wrapQueryPage(QuerySource);
