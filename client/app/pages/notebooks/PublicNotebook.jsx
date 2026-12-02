import React, { useCallback, useEffect, useState } from "react";
import PropTypes from "prop-types";
import Alert from "antd/lib/alert";
import { sortBy } from "lodash";

import LoadingState from "@/components/items-list/components/LoadingState";
import { axios } from "@/services/axios";

import NotebookReport from "./NotebookReport";
import "./notebook.less";

/*
  A shared notebook, as somebody without an account sees it.

  Read-only by construction rather than by hiding buttons: `canEdit` is
  false, so no cell offers Run, a chart editor or a data source picker --
  and there is nothing behind them to call anyway, because the public
  endpoint serves the stored slices and nothing else.

  Nothing is re-run for a reader. A public dashboard refreshes its queries
  for whoever opens it; this cannot, which makes it the safer of the two: no
  warehouse is touched and the interpreter is never reachable.
*/
export default function PublicNotebookPage({ token }) {
  const [notebook, setNotebook] = useState(null);
  const [failed, setFailed] = useState(null);
  // The link's own endpoint: a reader here has no account, and the signed-in
  // one refuses them every cell's output.
  const fetchResult = useCallback(
    (notebookId, cellId) => axios.get(`api/notebooks/public/${token}/cells/${cellId}/result`),
    [token]
  );

  useEffect(() => {
    let live = true;
    axios
      .get(`api/notebooks/public/${token}`)
      .then((found) => live && setNotebook(found))
      .catch(() => live && setFailed("This link no longer works, or never did."));
    return () => {
      live = false;
    };
  }, [token]);

  if (failed) {
    return <Alert type="warning" showIcon message={failed} className="nb-load-error" />;
  }
  if (!notebook) {
    return <LoadingState className="" />;
  }

  const cells = sortBy(notebook.cells || [], "position");

  return (
    <div className="nb-screen">
      <div className="notebook-page nb-page" data-test="PublicNotebookPage">
        <NotebookReport notebook={notebook} cells={cells} fetchResult={fetchResult} downloadable={false} />
      </div>
    </div>
  );
}

PublicNotebookPage.propTypes = {
  token: PropTypes.string.isRequired,
};
