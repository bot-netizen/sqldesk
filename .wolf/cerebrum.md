---
description: learned preferences, project conventions, and Do-Not-Repeat rules
budget_tokens: 2000
---
# Cerebrum

> OpenWolf's learning memory. Updated automatically as the AI learns from interactions.
> Do not edit manually unless correcting an error.
> Last updated: 2026-10-03

## User Preferences

<!-- How the user likes things done. Code style, tools, patterns, communication. -->

- Release notes and long answers in **headings and bullets**, never paragraphs.
- Releases are named `SQLDesk 0.7.0 - Kafka Streams`: the product name stays in
  the release name.
- Asks for **two options and a recommendation** on design questions, and
  expects the recommendation to be argued rather than hedged.

- **Selected state is a colour flip, not an underline.** Asked for on
  2026-10-29 for the widget view buttons: small pills, the selected one filled
  with `--color-action` and its text flipped to `--color-action-on`, back to
  plain when another is picked. Not antd Tabs.
- **Controls use the panel's own font.** No uppercase micro-labels with
  letter-spacing inside a widget -- they read as a second heading competing
  with the widget's title.
- **Test on minikube (localhost:5090), never on Docker Compose stacks**
  (2026-11-13). It is the testing/dev instance -- no real work on it -- so
  deploy, reseed and reset it freely. Release smoke tests are a `helm upgrade`
  there, not a `compose.prod.yaml` stack. See plan/local-dev.md.
- **While testing, take 5090 down and run your own instance; at the end bring
  5090 back on the new build** (2026-11-28). "Do not push docker too much."
  minikube is capped at 6 GiB and the Mac swaps; three stacks at once took
  the API server down on 2026-11-14.
- **Clean SQLDesk Docker storage as you go** (2026-11-28): old dev images,
  test pods, warehouse test deployments, build cache -- on minikube and on the
  host. Keep only what 5090 runs. minikube's disk reached 97% on 2026-11-14.
- **At most two dev threads at a time** (2026-11-28): me plus one helper, in
  its own worktree with its own test database. More "blows up tokens".
- **Nothing extra on every query** (2026-11-28): cost estimates are opt-in -- an
  editor checkbox, an admin-set MCP threshold. "else every query will be adding
  cost and run time".
- **Write learnings here as well as in Claude's memory** (2026-11-28), so a
  later session finds them whichever it reads.

## Key Learnings

- **Minikube's container is capped at 6 GiB** although `free` inside shows
  ~10 GB. A test Trino (2Gi) plus the stack plus a suite tips it over.
- **Since 0.7.7 a worker must not hold a DB transaction across a query**: the
  60 s idle-in-transaction timeout ends it and the result is lost (bug-162).
- **Backend tests without Compose**: a throwaway pod with the app image plus
  postgres:18-alpine and redis:7-alpine sidecars; tar the tree in with
  `COPYFILE_DISABLE=1 tar --no-xattrs` or macOS `._*` files break the
  migration tests.
- **[2026-12-03] kindnet's NetworkPolicy enforcement can wedge on minikube**
  ("failed to set verdict ... netlink send: i/o timeout"): new connections to
  any pod behind a policy (redis, postgres, executor, screenshots) time out,
  so pings fail and look like missing features. Fix: delete the kindnet pod
  in kube-system; the DaemonSet recreates it.
- **[2026-12-03] The stream demo's redpanda probes (rpk) can eat the node**:
  load 34, 5.6/6 GiB, the 5090 port-forward resetting. Scale
  sqldesk-stream-demo and sqldesk-stream-worker to 0 while running UI evals
  or the suite, and back to 1 after.
- **[2026-12-03] What fills minikube's 6 GiB with Spark on it**: Spark Connect
  (~500 MB), each notebook's Scala session JVM in the executor (~500 MB), a
  helm rollout's old and new pods side by side, and the dw-test pod. All at
  once took the API server down (TLS handshake timeouts, load 50). Keep
  spark-connect at 0 unless testing Spark; never roll out with dw-test up;
  stop Scala sessions when done. Recovery without the API: `docker exec
  minikube kill <java pid>` (find them with pgrep java and their cmdline).
- **[2026-12-04] The spark-source ui-eval needs Spark Connect running**
  (`kubectl scale deploy/spark-connect --replicas=1`): it clicks Test
  connection live. With Spark down it fails, and the `data` masking pastes
  the mock's text over the app's, so the app shot reads "Connected" / "The
  server answered" in red with one row -- the red and the missing rows are
  real, the words are not. Read the result from the API, not the shot.
  The `shot` pod can run on `sqldesk-screenshots:<tag>` (Playwright inside);
  the key goes in by stdin from `sc/hdr` with the `Authorization: Key ` cut.
- **[2026-12-03] ui-eval runs in a Playwright pod (claude/shot: copy
  ui_eval.py, the spec, the mocks and a vars file in; `--key-file` for the API
  key) against the webpack dev server on 8080 (API proxied to 5090);
  `responses` patches a server answer for a state the admin cannot reach; a
  live text that re-renders (a running clock) needs `data mask`, not just
  `data`, or the screenshot shows the live text again.

- **Project:** sqldesk-client
- **Description:** The frontend part of SQLDesk.

## Do-Not-Repeat

- **[2026-12-05] Judge what the page shows from the endpoint the page polls.**
  A test script read a cell's saved `last_run` and called a lost job "stuck
  queued for ever"; the page polls `/api/jobs/<id>`, whose `serialize_job`
  fails a lost job after 30 s. That wrong claim went into the rc.2 release
  notes. Reproduce with the page's own request before writing what users see.

- **[2026-12-03] After a failed flush, roll back before touching any ORM
  attribute.** `except: log(cell.id); rollback()` raises again on `cell.id`
  (the session refuses loads until rolled back), so the cleanup after it
  never runs. Read ids before the `try`; in the `except`, rollback first.
- **[2026-12-03] JS embedded in a Python `"""` string: escape backslashes.**
  `/[ \t\n]+/` in ui_eval.py's COLLECT became a real newline inside the
  regex ("Invalid regular expression: missing /"). Write `\\n`, or use a
  raw string.
- **[2026-12-03] `font: inherit` (or any `font:` shorthand) resets
  `line-height`.** Put `line-height` after it, or the rule silently loses.
- **[2026-12-03] `.x input` loses to the global `input[type="radio"]`
  margin** (same specificity, later in the cascade): write
  `.x input[type="radio"]`.
- **[2026-12-03] Never cache a failed ping as "the feature is missing".** An
  unanswered health check says "did not answer" and is retried within
  seconds (bug-220).

- **[2026-12-02] Less 3 evaluates CSS `min()`/`max()`** and fails the build
  ("incompatible types"). Escape them: `width: ~"min(640px, 100%)";`.
- **[2026-12-02] zsh does not word-split `$VAR`.** `H="-H @hdr -H X"; curl $H`
  sends one bogus argument. Use a shell function or write the flags out.
- **[2026-12-02] Playwright's `page.evaluate` takes only string object keys**
  ("expected string, got number"). Key maps by `str(index)`.
- **[2026-12-02] ui-eval reads `data-eval` only from the mock.** The app needs
  no eval attributes; a masked mock element masks its paired app element too.
  Run it from the minikube `shot` pod at `http://host.minikube.internal:8080`
  with the dev server started `--no-client-overlay`: the webpack overlay
  (from an unrelated lint warning) sits over the page and eats every hover.
- **[2026-12-02] Enzyme names a `forwardRef` stand-in `ForwardRef(Name)`.**
  Find it by reference (`page.find(MockEditor)`), not by string.
- **[2026-12-02] A share-link reader is an `ApiUser` with no groups**, so any
  endpoint behind `require_feature` answers 403. A public page must fetch
  through public endpoints only (the notebook report did not, so shared
  notebooks showed no output since they shipped).
- **[2026-12-02] The notebook executor hands on the cell's last expression.**
  A Python cell that ends in `print(...)` produced text, and cells below cannot
  read it; end it with the frame's name to hand it on and keep the printing.

- **[2026-12-02] On /mcp, Flask-Login's `current_user` is anonymous.** /mcp
  authenticates its own Bearer credential and passes `user` down; anything
  deciding per viewer must read `g.viewer` (set in `mcp_endpoint`) first, as
  `User.visible_email` does.
- **[2026-12-02] Run jest with `TZ=Africa/Khartoum`** (what `pnpm run jest`
  sets). Plain `npx jest` fails AlertHistory's time test for no real reason.
- **[2026-12-02] An alert subscription with no destination sends nothing**
  unless `SQLDESK_ALERT_EMAIL_FALLBACK` is on. Never offer "email me" as a
  destination-less subscription; email is a destination like the rest.

- **[2026-12-02] A form on a polled page must not reset from props keyed on
  an array or object.** `usePoolOverview` re-reads every 5 s and each read
  parses new arrays, so `useEffect(() => setMade(x), [x])` wiped whatever an
  admin was typing. Key the reset on the figures (a joined string). Tests
  hid it because the axios mock returned the same objects each time: make
  page mocks return `JSON.parse(JSON.stringify(...))`, like the network.
- **[2026-12-02] Iqbal wants one place per thing on admin pages.** A list
  that repeats rows already shown elsewhere goes (Shared pools card, when
  every pool is already a Pools row); a pool's actions sit in its own
  panel; a section with more to say gets the wide column, not the side.

- **[2026-11-29] `flask_restful.abort(400, message=...)` in a plain
  `@routes.route` returns an HTML error page, not JSON.** Only inside a
  Resource does it write `{"message": ...}`. Admin routes in
  `handlers/admin.py` use `_refuse(status, message)` so the page can show the
  sentence; test it with `rv.json["message"]`, not just the status.
- **[2026-11-29] Pool sizes are read per query: keep it one Redis GET.**
  Shared pools made in the app live in `org.settings["query_pools"]` (top
  level, so Settings -> General cannot overwrite them) and are cached with the
  default size in `pool:config`; call `pools.forget_config()` after any write.

- **[2026-11-29] Less 3 divides `grid-column: 1 / -1` into `-1`.** The item
  lands in the last column, silently (bug-176). Write `~"1 / -1"` or `span`;
  `client/app/assets/less/grid-division.test.js` fails on an unescaped one.
  Charts in a narrow column: draw at the measured width (`useWidth` in the
  kit), never a fixed 460-unit viewBox scaled down.
- **[2026-11-29] `npx eslint <directory>` lints only `.js`.** Without
  `--ext .js,.jsx,.ts,.tsx` a folder of `.jsx` pages passes with nothing
  checked; the full run found a compat error the per-folder runs had "passed".
  Always pass `--ext`, or name the files.
- **[2026-11-29] In zsh, `"$B:client/..."` eats the `:c`** (a history
  modifier), so `git show "$B:path"` fails with a mangled revision. Write
  `"${B}:path"` or spell the branch out.
- **[2026-11-29] The `dw-test` pod spec has no namespace.** `kubectl apply`
  without `-n claude` puts it in `default`, beside 5090. It is a bare pod:
  after Docker or minikube restarts it sits in `Unknown` with its test
  database gone; delete it and apply again with `-n claude`.
- **[2026-11-29] Admin/settings pages read cheaply, on two clocks.** Gauges
  from Redis every ~10 s (`/api/admin/overview/gauges`, `queue_counts` uses
  LLEN/ZCARD, never `rq_queues`, which fetches every started job); anything
  from Postgres once a minute. Totals come from the per-minute rows already
  fetched, not more `count()`s. Show only what is recorded (see memory
  `admin-screens-show-what-is-counted`).

- **[2026-11-28] A new nested chart value is read with `dig`, never a bare
  path.** `helm upgrade --reuse-values` keeps the old release's values, which
  lack the new key, so `.Values.a.b.newkey.x` is a nil-pointer failure that
  `helm template` with the new values.yaml never shows (bug-168). Test with
  `--set a.b.newkey=null`.
- **[2026-11-28] Before `helm upgrade` of a release I scaled to zero, scale its
  Postgres back first.** The migrate Job is a pre-upgrade hook and waits on
  the database, so a fully scaled-down 5090 hangs the upgrade for its whole
  timeout. And a field I once changed with `kubectl set image` belongs to
  `kubectl-set`: Helm 4's server-side apply refuses it until
  `--force-conflicts` (fine on 5090, which is ours).
- **[2026-11-28] Do not drive `spark-shell --remote` from a program.** Spark
  4's Connect shell is Ammonite and needs a TTY (bug-170). Use the IMain
  driver in executor/scala/, Connect builder named explicitly, connect
  client jar first on the classpath, `--add-opens java.base/java.nio` for
  Arrow. Code sent to a Scala REPL as one big literal hits the JVM's 64 KB
  method / 65,535-byte constant limits (bug-169).

<!-- Mistakes made and corrected. Each entry prevents the same mistake recurring. -->
<!-- Format: [YYYY-MM-DD] Description of what went wrong and what to do instead. -->

- **[2026-10-30] A command's exit status, not the tail of its output, is what
  says whether it worked.** `docker compose build ... | tail -6 && next` takes
  `tail`'s status, which is always 0 -- so a build that failed reported
  success and the verification after it ran against the *previous* image,
  proving something about code that had never been built. Redirect to a file
  and check `$?`. The same shape: a `grep`-filtered lint whose "exit 0" came
  from grep rather than eslint.
- **[2026-10-30] One backend suite at a time, and check before starting
  one.** Two pytest runs share the `tests` database and tear its schema down
  between tests, so each makes the other fail with `UndefinedTable` on
  unrelated tables. Both runs' results are void, not just the second. `pgrep
  -fl pytest` must be empty first. (This is the standing rule in memory; it
  is here because I broke it anyway, by starting a quick check while a long
  suite was still running in the background.)
- **[2026-10-30] Run the linters CI pins, at the version CI pins, not the
  ones installed locally.** Two red builds in a row came from this. `black`
  24.x (local) splits a long generator expression that `black` 23.1.0 (CI's
  pin, `.github/workflows/ci.yml`) collapses onto one line, so a file I
  "verified clean" failed `backend-lint` and skipped the whole backend suite
  behind it. The host has no Python 3.13, and 23.1.0 crashes on 3.14 with
  `module 'ast' has no attribute 'Str'` -- so run it in a container:
  `docker run --rm -v "$PWD:/src" -w /src python:3.13-slim sh -c 'pip -q
  install black==23.1.0 ruff==0.0.287 && black --check . && ruff check .'`.
  The same applies to eslint: `lint:ci` adds `--max-warnings 0` and
  `--output-file`, so a warning is fatal *and* invisible in the job log.
  Running the suites I changed is not the same as running the ones CI runs.
- **[2026-10-29] A unit test cannot see CSS, so verify a UI change by
  rendering it.** Three times now the same shape of bug shipped or nearly
  shipped: the table header stayed cream because a third rule painted it with
  `!important`; stacked-panel titles clipped off the canvas because
  `containLabel` reserves room for tick labels and not for an axis name; and a
  widget's button strip was painted *underneath* the chart because a
  visualization inside a widget is absolutely positioned over the whole
  scrollbox. All three were present in the DOM and correct in every assertion.
  Compile the application's own `.less` against a specimen, or render the real
  page -- and remember a specimen has nothing to scroll, so it never exercises
  a sticky rule.
- **[2026-10-29] Offer the cut-down version of a UI feature before building
  the full one.** Stacked panels were built with per-panel titles and heights;
  Iqbal's reaction was "It looks complex" and the two settings that went were
  also the ones carrying a rendering bug. Same again with the widget views:
  the tab strip became small buttons. Both cut versions were better. Default
  to the smallest thing that does the job nothing else can.
- **[2026-10-29] Do not label a status report with a clock time.** During the
  0.7.10 release the reports carried times like "12:46pm" that were estimates,
  not a clock; the only real timestamps were UTC in CI logs. Report by event.
- **[2026-10-29] Verify the newest CI run for a commit, not a run id you
  happen to hold.** A commit can have two `Tests` runs. The publish guard
  checks `per_page=1` -- the newest -- so tagging after confirming the other
  one got the image build refused with "its Tests run is 'none'".
- **[2026-10-20] A Helm hook Job's name must not carry `.Release.Revision`.**
  `before-hook-creation` deletes only a Job of the same name; with the
  revision in it every upgrade leaves one behind for ever.
- **[2026-10-20] Never rely on `lookup` alone to keep a generated secret.**
  It returns nothing under `helm template`, which is how Argo CD renders, so
  `randAlphaNum` runs every sync. Document `existingSecret` for GitOps.
- **[2026-10-20] Check a resource's real name before putting a kubectl
  command in docs.** The backup command named `sqldesk`; the Secret is
  `sqldesk-secrets`.
- **[2026-10-20] Don't `rm` inside `kubectl exec ... sh -c`** -- the safety
  check blocks it. Pipe scripts in with `kubectl exec -i ... python - < file`.
- **[2026-10-25] The session shell is zsh, which does not word-split an
  unquoted `$VAR`.** `J="-b jar.txt -H Content-Type:application/json"; curl $J`
  hands curl the whole string as one argument, so the cookie file is never
  read and the request goes out unauthenticated -- which the API reports as
  "The CSRF token is missing.", not as a 401. Write the flags out, or put the
  commands in a `bash` script.
- **[2026-10-25] A test that reads the database has not checked the
  response.** Both bug-046 and bug-047 sat under tests that asserted on
  `models.Query.query.get(...)` or on the status code alone. Assert on what
  the endpoint actually answered.
- **[2026-10-25] `docs/tools/chrome.py` rebuilds each guide page's sidebar
  from its own `PAGES` list.** A link added to a page by hand is deleted the
  next time the generator runs, silently -- that is how the Streams guide
  left the sidebar of ten pages. Add the page to `PAGES`, never to the HTML.
- **[2026-10-25] An animation that hides content must be gated on scripting
  being present.** `.reveal{opacity:0}` undone by JavaScript means the
  content is gone for anybody without it. Hang the hiding rule on a `js`
  class the head sets, so the default state is visible.
- **[2026-10-25] Firing an alert with `notify_subscriptions(alert, STATE, {})`
  leaves the email saying `STATUS: UNKNOWN`.** The template reads
  `alert.state`, and the real path sets and commits it before notifying. Set
  `alert.state` first, or the message looks broken when it is the harness.

## Decision Log

<!-- Significant technical decisions with rationale. Why X was chosen over Y. -->

- **[2026-10-03] No vendor name in the UI.** `Streaming`, never `Kafka`.
  `streaming_source_types()` is asked of the registered runners, so a second
  broker needs no new nav and no new list.
- **[2026-10-03] `Streaming` is the kind; `Live` is the state.** `LiveBadge`
  has said "Live, every 30 seconds" about *ordinary* dashboards since 0.4.0 and
  `live` is a column on `dashboards`. Do not use "Live" for stream-fed things.
- **[2026-10-03] Streaming and saved are a partition, not two filters.**
  Nothing appears in both halves of the Queries or Dashboards lists. Two
  deliberate exceptions: a folder (a place, not a type) and searching by name.
  The add-widget picker is *not* an exception -- the server refuses the wrong
  kind, so offering it offers a refusal.
- **[2026-10-03] A dashboard's kind is a column**, declared at creation, not
  derived from its widgets: a dashboard with no widgets cannot answer, so a new
  one moved between the two lists when its first widget landed.
- **[2026-10-18] Lint after the last commit, not before it.** 0.7.2 went red in
  CI because one more fix landed after black/ruff ran. Run them immediately
  before every push.
- **[2026-10-18] Never name a TestCase helper `run`.** It shadows
  `unittest.TestCase.run` and every test in the class errors with
  "unexpected keyword argument 'result'".
- **[2026-10-18] `has_access()` is for objects with data-source groups**
  (queries, data sources). A dashboard has none -- it is org-visible and
  restricted widget by widget -- so `has_access(dashboard, ...)` raises for a
  non-admin.
- **[2026-10-18] A second FK from a table to `users` breaks every bare
  `db.relationship(User)` on it.** Pin `foreign_keys=[...]` when adding one.
- **[2026-10-18] An edit endpoint must change only the fields it was sent.**
  The catalog edit set `description` from any body, so a hide request would
  have wiped it.

## Parallel agents in one worktree (2026-10-24)
- Two sessions ran in this worktree at once. Two rules came out of it:
  - **Never snapshot-and-restore a shared file** for a mutation test while
    another agent may be editing it (`cp file.bak file` silently reverted the
    other agent's work twice). Mutate and restore with a targeted
    string replace instead, or only touch files nobody else holds.
  - **The test database is shared and dropped in setUp.** `docker compose run
    --rm server tests` pins `postgresql://postgres@postgres/tests`, and
    `BaseTestCase.setUp` does `drop_all()`, so two concurrent runs destroy
    each other's schema. Run with
    `-e SQLDESK_DATABASE_URL=postgresql://postgres@postgres/<own-db>` and
    `pytest` instead of the `tests` entrypoint.
- [2026-12-03] Never make a cell "run long" for an eval with a heavy DuckDB
    query on minikube: a 150000×150000 cross join took 305 s of CPU and
    knocked the node NotReady. Wait instead of compute:
    `SELECT pg_sleep(40)` on the ClusterPostgres data source.
- [2026-12-03] A re-run cell keeps its previous output on screen while it
    runs, so a "running" mock (no output) only matches a cell that has never
    run. Make a fresh notebook per eval run; deleting a cell that has run
    was a 500 (notebook_runs FK) until fixed. A notebook Stop restarts the
    query worker, and a run queued at that moment fails "never run".
- [2026-12-03] A commit here does not expire loaded objects, so a bulk
    UPDATE with `synchronize_session=False` leaves them stale and the
    response is built from stale rows. Use `synchronize_session="evaluate"`.
    In tests the request shares the test's db session: a refused request's
    writes stay until `db.session.rollback()`, collections stay stale until
    `expire_all()`.
- [2026-12-03] A backend test pod must get the whole tree copied in, not
    just the branch's changed files: the base image's other files are older
    and a test fails on code the branch never touched (the MCP mail test did).
- [2026-12-03] Never run the full backend suite (4053 tests) on minikube
    while the 5090 stack and UI evals are up: the node went NotReady (load
    50, 5.7 of 6 GB) and the run stalled at test 192 after 56 min. Scale
    5090 down first (minikube discipline), then run it.
