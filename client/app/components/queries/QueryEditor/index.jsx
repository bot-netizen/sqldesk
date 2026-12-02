import React, { useEffect, useMemo, useState, useCallback, useImperativeHandle } from "react";
import PropTypes from "prop-types";
import cx from "classnames";
import { AceEditor, snippetsModule, updateSchemaCompleter } from "./ace";
import { srNotify } from "@/lib/accessibility";
import { SchemaItemType } from "@/components/queries/SchemaBrowser";
import resizeObserver from "@/services/resizeObserver";
import QuerySnippet from "@/services/query-snippet";

import QueryEditorControls from "./QueryEditorControls";
import "./index.less";

// Mirrors @font-mono in assets/less/inc/tokens.less. Ace cannot take a CSS
// custom property here: it measures the font before it is applied to anything
// that would resolve one.
const FONT_MONO =
  '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

const editorProps = { $blockScrolling: Infinity };

const QueryEditor = React.forwardRef(function (
  {
    className,
    syntax,
    value,
    autocompleteEnabled,
    schema,
    onChange,
    onSelectionChange,
    aceOptions,
    autoFocus,
    editorHeight,
    onEditorLoad,
    ...props
  },
  ref
) {
  const [container, setContainer] = useState(null);
  const [editorRef, setEditorRef] = useState(null);

  // For some reason, value for AceEditor should be managed in this way - otherwise it goes berserk when selecting text
  const [currentValue, setCurrentValue] = useState(value);

  useEffect(() => {
    setCurrentValue(value);
  }, [value]);

  const handleChange = useCallback(
    (str) => {
      setCurrentValue(str);
      onChange(str);
    },
    [onChange]
  );

  const editorOptions = useMemo(
    () => ({
      behavioursEnabled: true,
      enableSnippets: true,
      enableBasicAutocompletion: true,
      enableLiveAutocompletion: autocompleteEnabled,
      autoScrollEditorIntoView: true,
      // Set here rather than in CSS. Ace measures one character once and
      // positions the cursor, the selection and the gutter from that number,
      // so a font applied underneath it in a stylesheet leaves everything
      // sitting beside the text it is meant to mark. Going through setOptions
      // makes Ace re-measure.
      fontFamily: FONT_MONO,
      fontSize: 13,
      // A caller that lays the editor out differently -- a notebook cell grows
      // with its code instead of filling a pane -- says so here.
      ...aceOptions,
    }),
    [autocompleteEnabled, aceOptions]
  );

  useEffect(() => {
    if (editorRef) {
      const editorId = editorRef.editor.id;
      updateSchemaCompleter(editorId, schema);
      return () => {
        updateSchemaCompleter(editorId, null);
      };
    }
  }, [schema, editorRef]);

  useEffect(() => {
    function resize() {
      if (editorRef) {
        editorRef.editor.resize();
      }
    }

    if (container) {
      resize();
      const unwatch = resizeObserver(container, resize);
      return unwatch;
    }
  }, [container, editorRef]);

  const handleSelectionChange = useCallback(
    (selection) => {
      const rawSelectedQueryText = editorRef.editor.session.doc.getTextRange(selection.getRange());
      const selectedQueryText = rawSelectedQueryText.length > 1 ? rawSelectedQueryText : null;
      onSelectionChange(selectedQueryText);
    },
    [editorRef, onSelectionChange]
  );

  const initEditor = useCallback(
    (editor) => {
      // Release Cmd/Ctrl+L to the browser
      editor.commands.bindKey({ win: "Ctrl+L", mac: "Cmd+L" }, null);

      // Release Cmd/Ctrl+Shift+F for format query action
      editor.commands.bindKey({ win: "Ctrl+Shift+F", mac: "Cmd+Shift+F" }, null);

      // Release Ctrl+P for open new parameter dialog
      editor.commands.bindKey({ win: "Ctrl+P", mac: null }, null);
      // Lineup only mac
      editor.commands.bindKey({ win: null, mac: "Ctrl+P" }, "golineup");

      // Esc for exiting
      editor.commands.bindKey({ win: "Esc", mac: "Esc" }, () => {
        editor.blur();
      });

      let notificationCleanup = null;
      editor.on("focus", () => {
        notificationCleanup = srNotify({
          text: "You've entered the SQL editor. To exit press the ESC key.",
          politeness: "assertive",
        });
      });

      editor.on("blur", () => {
        if (notificationCleanup) {
          notificationCleanup();
        }
      });

      // Reset Completer in case dot is pressed
      editor.commands.on("afterExec", (e) => {
        if (e.command.name === "insertstring" && e.args === "." && editor.completer) {
          editor.completer.showPopup(editor);
        }
      });

      QuerySnippet.query().then((snippets) => {
        const snippetManager = snippetsModule.snippetManager;
        const m = {
          snippetText: "",
        };
        m.snippets = snippetManager.parseSnippetFile(m.snippetText);
        snippets.forEach((snippet) => {
          m.snippets.push(snippet.getSnippet());
        });
        snippetManager.register(m.snippets || [], m.scope);
      });

      if (onEditorLoad) {
        onEditorLoad(editor);
      }
      // The query page has one editor and it is where you type. A notebook has
      // one per cell, and the last to load would take the focus from the rest.
      if (autoFocus) {
        editor.focus();
      }
    },
    [autoFocus, onEditorLoad]
  );

  useImperativeHandle(
    ref,
    () => ({
      paste: (text) => {
        if (editorRef) {
          const { editor } = editorRef;
          editor.session.doc.replace(editor.selection.getRange(), text);
          const range = editor.selection.getRange();
          onChange(editor.session.getValue());
          editor.selection.setRange(range);
        }
      },
      focus: () => {
        if (editorRef) {
          editorRef.editor.focus();
        }
      },
    }),
    [editorRef, onChange]
  );

  return (
    <div className={cx("query-editor-container", className)} {...props} ref={setContainer}>
      <AceEditor
        ref={setEditorRef}
        theme="textmate"
        mode={syntax || "sql"}
        value={currentValue}
        editorProps={editorProps}
        width="100%"
        height={editorHeight}
        setOptions={editorOptions}
        showPrintMargin={false}
        wrapEnabled={false}
        onLoad={initEditor}
        onChange={handleChange}
        onSelectionChange={handleSelectionChange}
      />
    </div>
  );
});

QueryEditor.propTypes = {
  className: PropTypes.string,
  syntax: PropTypes.string,
  value: PropTypes.string,
  autocompleteEnabled: PropTypes.bool,
  schema: PropTypes.arrayOf(SchemaItemType),
  onChange: PropTypes.func,
  onSelectionChange: PropTypes.func,
  aceOptions: PropTypes.object,
  autoFocus: PropTypes.bool,
  editorHeight: PropTypes.string,
  onEditorLoad: PropTypes.func,
};

QueryEditor.defaultProps = {
  className: null,
  syntax: null,
  value: null,
  autocompleteEnabled: true,
  schema: [],
  onChange: () => {},
  onSelectionChange: () => {},
  aceOptions: null,
  autoFocus: true,
  editorHeight: "100%",
  onEditorLoad: null,
};

QueryEditor.Controls = QueryEditorControls;

export default QueryEditor;
