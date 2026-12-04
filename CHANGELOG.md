# Changelog

## 0.8.8-rc.2

Fixes found running 0.8.8-rc.1. No migrations; from rc.1, upgrade in place.

- **A worker no longer quits when Redis answers slowly.** The worker checks on
  a running job every five seconds; if the job had not yet been marked started,
  the check failed with a `TypeError` and the worker quit. Inherited.
- **Test connection says when it could not test.** A test whose job died was
  reported as "success", and one no worker picked up made the request fail
  with an error; each now says "Not connected" and why, and the wait ends
  after 210 seconds. Inherited from Redash.
- **A Spark cluster that is down says so.** Test connection gave up after 30
  seconds, before the cluster's own check did, and said only "Task exceeded
  maximum timeout value". It now waits 90 seconds and says the server did not
  answer.

## 0.8.8-rc.1

Compute. What a query costs, before it runs and after: the engine's own
estimate when an administrator offers it, and what the engine says the
query used, priced where an administrator set a price. Notebooks choose
their compute, a Spark cluster being a Spark Connect data source; Scala
cells run there. Query pools set up in the app and shown live. One
migration, for text cells in notebooks.

**Upgrading with Spark.** `notebooks.spark.remote` (`EXECUTOR_SPARK_REMOTE`)
is no longer read: a cluster is a data source now, not a setting of the
executor. Before upgrading, note the `sc://` address you set. Afterwards, add
a **Spark Connect** data source with that address (and its token and TLS, if
it had them), give the groups that used Spark full access to it, and choose it
as the compute of each notebook that used `spark`. Until then those notebooks
run on Local Python, where `spark` is not defined. `notebooks.spark.egress`
is unchanged. Python cells that never used `spark` need nothing.

### What a query used, after it runs

- **The result line shows what the engine reports the query used.** On Trino:
  CPU time across the cluster and the data it read. Hovering shows the rest:
  rows read, bytes from storage, peak memory, time queued and running, nodes,
  spill to disk, and Trino's query id. BigQuery, Athena, Azure Data Explorer
  and CloudWatch show the bytes they scanned, as before.
- **It costs nothing extra.** Trino sends these totals with its last page of
  results. Engines that keep no such account (Postgres, Vertica, the rest)
  show no usage line, because finding out would take a second query after
  every query.
- **A price, if an administrator sets one.** Each data source can have a
  price per CPU hour, a price per TB read (1024⁴ bytes, as BigQuery and Athena
  bill), and a currency. A result then shows roughly what it cost, for
  example "≈ CAD 0.08" or "less than $0.01". The price is applied when the
  query runs, so changing it later does not rewrite older results. With no
  price set, no money is shown.
- **Agents see it too.** MCP's `run_query` ends its rows with a line such as
  "Used: CPU 2.8 s, read 6,001,215 rows, less than CAD 0.01 at this data
  source's prices."
- **Show what each run used**, a setting on each data source, is on by
  default. Turned off, the worker stores none of these figures and the page
  hides them on older results too.

### What a query will cost, before it runs

- **Estimates come from the engine's own planner**, never a guess from the
  SQL:
  - Trino: bytes and rows read, from `EXPLAIN (TYPE IO, FORMAT JSON)`.
  - BigQuery: bytes, from a dry run (what it bills).
  - Postgres, Redshift and family: plan cost and rows, from
    `EXPLAIN (FORMAT JSON)`.
  - Vertica: plan cost and rows, from `EXPLAIN`.
- **Offered per data source, off by default.** An administrator turns on
  *Offer "Estimate cost" in the query editor* on a data source. Only then does
  the editor show the **Estimate cost** box for it. A person who ticks the box
  sees the estimate before running, with *Run it* and *Don't run*. The server
  refuses estimates on sources where it is off.
- **MCP asks before it spends.** Above a data source's *Ask before an AI
  client runs a query costing more than* amount, in money at its price per
  TB read (Trino, BigQuery), `run_query` runs nothing. It returns the estimate and a token,
  and the agent must put the figure to its person and call again with that
  token. The token is tied to that SQL, that person and that data source, and
  lapses within half an hour. The install-wide ceilings
  (`SQLDESK_MCP_MAX_QUERY_COST`, `SQLDESK_MCP_MAX_QUERY_BYTES`) still refuse
  outright, and now cover Trino and Vertica too.
- New setting: `SQLDESK_QUERY_ESTIMATE_WAIT_SECONDS` (20) is how long the
  editor waits for an estimate.

### Query pools

- **Nothing about a pool needs a redeploy.** Shared pools, their sizes and
  the default size are all set in the app.
- **Shared pools are made on Admin → Query Pools**, with *New shared
  pool* at the top of the pools: a name and a size, then resized or
  deleted from the pool's own panel. A data source
  chooses its pool from a list (its own, or a shared one), so a typo can no
  longer become a pool nobody sized. Pools in `SQLDESK_QUERY_POOLS` still
  work and show as set by the deployment, read-only.
- **A switch on each data source.** *Limit how many queries run at once*
  turns its pool on or off. Off, nothing caps it. A source nobody has
  switched keeps the cap it had before.
- **One default size**, Settings → General → *Default pool size* (8): the
  size of every pool that is on with no size of its own, so changing it
  changes all of them. New sources (when the install says so) and **Turn on
  for all data sources…** switch the pool on and follow it.
  `SQLDESK_QUERY_SLOTS_DEFAULT` now applies only to sources never switched.
- **A query is one slot.** A pool's number is how many queries run at once.
- **Each pool is shared its own way**, in a section under the pools when it
  is selected on Admin → Query Pools: one *Guaranteed %* per kind of work,
  what that always keeps for each kind and how far it can reach, in slots.
  Free slots go to whoever asks, in priority order (people, schedules,
  notebooks, AI clients), except a slot still guaranteed to a kind above.
  A pool nobody changed is shared the default way (50, 25, 10, 0); the "up
  to" limits are gone. `SQLDESK_QUERY_POOL_SHARES` still sets the default.
- **A shared pool is listed as soon as it is made**, and can be deleted
  even while in use: the confirmation names its data sources, which go
  back to pools of their own. A data source's own pool is switched off
  from the same panel.
- **Any pool's size can be changed from Admin → Query Pools**, a data
  source's own included. 0 stops it.
- **The last hour of each pool**, recorded in Redis only: one sample a
  minute of what each pool used this hour holds, and refused queries
  counted once each. Nothing is recorded for a pool with no limit.
- **Admin → Query Pools** shows each pool with a limit as a row (in use, by
  kind of work, refused this hour, state) and the selected pool's last 60
  minutes as a chart beside it, with who holds a slot now. It refreshes
  every five seconds and reads only Redis.
- **An ⓘ beside each pool setting and figure** says what it means, with an
  example. It opens on hover, on a tap and on keyboard focus.
- **Set on the data source's page**, apart from its connection settings, so
  saving the connection no longer drops them.

### Settings and admin pages, redesigned

- **Cost and usage on every data source**: your prices first (per CPU
  hour, per TB read, currency), then after a run (show what each run used
  and cost) and before a run (offer Estimate cost; ask AI clients before an
  expensive query), each saying what an estimate costs in round trips. What
  the engine cannot do is shown switched off, with the reason.
- **Full width, in cards**, on one set of shared pieces (stat tiles, rows
  that line up like a table, meters, small charts), so the pages match.
- **A data source's page**: a header with Test connection, Pause and Save
  changes; a list of sections; the connection's fields two or three to a
  row; cards for who can query, the queues, the query pool, and cost and
  usage, saved together; and on the right what its pool holds now and held
  this hour.
- **A user's page**: the whole profile at once. Name and email, groups, sign-in
  and API key in cards, with their role and when they were last seen in the
  header. An administrator adds someone to a group, or removes them, with
  one click each, saved at once.
- **Admin → Overview**: what needs attention (no worker, no mail, a paused
  source, a stopped pool), headroom as rows, storage, and the last hour of
  executions split into ran and from cache. Gauges refresh every ten
  seconds from Redis. The rest refreshes once a minute, with two Postgres
  queries for the hour where there were four. It no longer fetches every
  running job.
- **Queues live on RQ Status**; System Status keeps each queue's depth and
  links there.
- **Admin → RQ Status** in the same cards, on one page instead of four
  tabs: workers busy, running, waiting and failed; the queues (the same rows
  as System Status); each worker's state, queues, job in hand, what it has
  done and how long it has been up; and every job running, a query linked to
  its query, data source and person.
- **Admin → System Status** and **Admin → Audit** in the same cards. System
  Status shows each queue's workers, what is running and what waits, with a
  state (Idle, Working, Waiting, Backing up, No worker), read from Redis
  every ten seconds. Audit shows every day in its window, including empty
  ones, and folds deleted queries and data sources into one row.
- Only figures SQLDesk records are shown. Nothing new is counted on each
  page view.

### People

- **Disable user is a kill switch, and says so first.** The confirmation
  lists what it ends: they are signed out everywhere at once, cannot sign
  in by password or single sign-on, their API key stops working, the AI
  apps they connected are disconnected, dashboard emails they set up stop,
  and **queries and notebook cells they have running or waiting are
  stopped** (new: before, those ran to the end). What they made stays, and
  scheduled refreshes go on. The same confirmation is on the users list.
  Disabling and enabling are recorded in the audit log, with how many jobs
  were stopped.
- **An admin sees the switch on their own page too**, greyed out, with the
  reason: nobody can disable themselves; another admin can.
- **Emails are for admins.** Somebody's address is shown to an admin and to
  themselves, and to nobody else: not on their profile, the users list, a
  group's members, a dashboard's owner, a subscription's recipients or an
  alert's subscribers. Others see the name.
- **An alert shows no email by default.** Its destinations start empty and
  say nobody is told; the row showing your own address with a switch is
  gone. That switch made a subscription with no destination, which has sent
  nothing since email became a destination like any other.

### Notebooks: compute, Scala cells, text cells

- **The notebook page, redesigned.** One top bar (name, Edit and Report,
  Schedule, Share, Publish, Run all, the compute chip); Outline and Data in
  the sidebar, Data listing what each cell hands on, the notebook's data
  source and its tables, and file snippets for a cluster; a divider between
  cells to add one; each cell's state in its head (running, failed at a
  line, out of date, stopped); and a Report view that shows only the text,
  charts and tables the author chose. Each part is checked against its mock
  by `scripts/ui-eval`.
- **A Spark Connect data source has its own page**: connection, a Test
  connection that says what it checked (the server, matching Spark versions,
  a `SELECT 1`, Scala), where files come from (S3, Ceph, HDFS, Hive tables,
  read with the cluster's own credentials), and which groups may use it,
  changed in place.
- **A Python cell on a cluster hands on its DataFrame by name.** A cell
  named `daily` that ends `daily = events.groupBy("day").count()` brings
  `daily` back for later cells, as one ending on the expression does, and
  says it is a Spark DataFrame brought back from the cluster.
- **A failed Python cell shows the line it failed on** and the traceback
  from the cell down, not only the last line. Run all no longer repeats a
  cell's failure in a toast: the cell says it, and says where Run all
  stopped.
- Scala cells no longer say the executor has no Scala for five minutes after
  one slow health check: an executor that did not answer says so and is
  asked again within seconds.
- **Each notebook chooses where its code runs**: Local Python, or a Spark
  cluster. A cluster is a **Spark Connect data source** (address, token, TLS,
  Spark settings, idle time), added by an administrator; its groups with full
  access may run code on it, and everybody sees it in the list, marked when
  they cannot. It is never queried like a warehouse. Switching stops the
  notebook's session. `notebooks.spark.remote` is gone; see the upgrade note
  above.
- **The session says what it is doing**: starting (and how long it usually
  takes), ready, running which cell, stopped and why (idle, by hand,
  switched), or failed, at the start or after it was running. Reading it
  costs a page load one Redis read, never a call to the executor.
- **Scala on Spark Connect, through the executor.** Build the executor from
  `Dockerfile.executor-scala` at your clusters' Spark version (4.0 or later).
  In a notebook on a Spark Connect cluster, each notebook gets a Scala
  interpreter in the executor, with `spark` connected to that cluster and
  `functions._` and `spark.implicits._` imported. The Scala compiles in the
  executor and the cluster receives the plans, plus the classes of any lambda
  or `udf`, so `map` and UDFs work. Livy is not supported.
- **Text cells**: Markdown between the steps. They have no name, never run,
  and Run all goes past them. Each existing cell title becomes a `### Title`
  text cell above its cell (the migration); the title itself is kept.
- **Every cell says how it last ran** (state, time, rows, who), read for the
  whole notebook in one query. Adding a cell between two others moves the
  cells below it in one statement.
- **Fixed: a shared notebook never showed any output.** A reader on a public
  link was refused each cell's result; it now has its own endpoint, which
  leaves out what the author left out of the report.
- **Fixed: Remove cell failed on any cell that had ever run** (a 500 since
  0.8.0). Its runs go with it.
- Earlier cells a Scala cell names arrive as DataFrames, up to 10,000 rows. A
  DataFrame the cell ends on becomes its table, for later SQL, Python or Scala
  cells.
- **Stop** cancels the cell's work on the cluster and keeps the session's
  values. A cell busy in plain Scala rather than Spark is ended after 15
  seconds.
- Each notebook's interpreter is a JVM of `notebooks.spark.scala.heap`
  (512 MB) and counts against `notebooks.maxSessions`.
- New settings: `SQLDESK_NOTEBOOK_SCALA_ROWS` (10,000, the rows an earlier
  cell sends to a Scala cell and a Scala cell brings back;
  `SQLDESK_NOTEBOOK_LIVY_ROWS` is still read). In the Scala executor:
  `EXECUTOR_SCALA_HEAP`, `EXECUTOR_SCALA_START_SECONDS` (120) and
  `EXECUTOR_SCALA_STOP_GRACE_SECONDS` (15).

### A stream demo

- **`examples/stream-demo`**: a Kafka broker with a schema registry (Redpanda's
  own image), and `ghcr.io/bot-netizen/sqldesk-stream-demo`, which produces a
  small shop's events on six topics, in every format a stream reads:
  - JSON, and Avro, Protobuf and JSON Schema through the registry, all read
    with the message format left on Automatic;
  - Avro and Protobuf with no registry header, read with uploaded schema
    files. The Protobuf one imports a second file and Google's Timestamp.
- The events refer to each other, so a query can join topics.
- Run it with `docker compose -f examples/stream-demo/compose.yaml up -d`,
  or `kubectl apply -f examples/stream-demo/kubernetes.yaml` beside SQLDesk.
  Its README has the setup steps and queries to start from.
- It replaces `examples/kafka-demo.yaml`, whose broker advertised an address
  only its own namespace could resolve.
- The image has its own workflow (`stream-demo-image.yml`). It checks every
  pull request that touches the demo, publishes when a change reaches main,
  and has a manual **Run workflow** to publish on demand.

### Fixed

- **A pool or data source set to 0 query slots now stops new work**, as the
  data source form and this guide always said. Until now 0 removed the limit
  instead, so an administrator who typed 0 to stop a warehouse in trouble got
  the opposite. Running queries finish; new ones, notebook cells included, are
  refused at once with a sentence, and the pool's page says "Stopped".
  `SQLDESK_QUERY_SLOTS_DEFAULT=0` still means unlimited.
- **Notebook SQL cells draw on the notebooks' share of a pool** (10% floor,
  50% ceiling) instead of counting as people at a dashboard. They now hold
  their slot for as long as they run: a cell running past two minutes used to
  drop out of the count while still using the warehouse. They also wait
  briefly for room, as queries do, instead of being refused at once.

- **Bar chart tooltip bolded the wrong series.** On a stacked bar, the
  segment above the one under the cursor was bolded (pointing at red bolded
  green). Grouped and horizontal bars could do the same, and moving up a
  column kept the first answer. Bars are now measured as rectangles, and the
  tooltip redraws as the cursor moves.
- **Trino estimates:** a table read with zero bytes and no row count is now
  "no estimate" rather than free. On `tpch` sf100, `count(*)` had been
  estimated at 0 bytes for 600 million rows.
- **Trino usage:** a connector that reports rows read but no bytes, such as
  `tpch`, is shown as "Read 6,001,215 rows", not "Read 0 bytes".
- **Scala cells could not receive more than about 8,000 rows** from an
  earlier cell. One string per row went past the JVM's 64 KB limit on a
  method; the rows now go across in pieces.
- **Upgrading with `helm upgrade --reuse-values`** failed on the new
  `notebooks.spark.scala.heap` value, which the chart now reads safely.
- "about 1 rows" is now "about 1 row", and a currency code is spaced
  ("CAD 0.08", "$0.08").

### Upgrading

- **One database migration**, `8d2c4e6a1b93`: each notebook cell's title
  becomes a `### Title` text cell above it, and the title itself is kept.
  The chart's migration Job runs it; on Compose, run `manage db upgrade`.
- **Check for pools set to 0 before upgrading.** A data source whose *Query
  slots* is `0`, or a `SQLDESK_QUERY_POOLS` entry of `name=0`, used to mean
  unlimited and now stops that source. Clear the field, or remove the entry,
  to keep it unlimited.
- Nothing new is on by default except the usage line, which shows what the
  engine already sent with the result. Estimates, prices, the MCP question
  and query pools all need an administrator to turn them on per data
  source.
- The executor images are not published by CI. Build the Scala one yourself:
  `docker build -f Dockerfile.executor-scala --build-arg SPARK_VERSION=<your Connect server's> .`

## 0.8.7

Never Silent. A query slower than a minute keeps its result again (since
0.7.7 it was lost when the worker came to store it). A large warehouse
result is cut at a limit you set, the rest of the query is cancelled on the
warehouse, and the page says so; whenever a result cannot be shown, the page
says why. Trino, Vertica and StarRocks read results faster, and a worker
holds less while it stores one.

### Large results

**A limit on how much of one result a worker keeps**: `queryResults.maxMB`
in the chart, `SQLDESK_QUERY_RESULT_MAX_MB` elsewhere, 50 by default. Past
it the worker stops reading, cancels the rest of the query on the
warehouse (Trino, Vertica, StarRocks and MySQL, Hive), and keeps the rows
it has. A notice above the table says how many rows are shown, the limit, and
what to do. Without it one result bigger than the worker's memory got the
container killed, every query on it came back "failed" with an empty error
-- which reads as no rows -- and the warehouse kept the query open.

**Less memory while a result is stored.** The worker writes the JSON and lets
go of the rows before the insert, instead of holding both while the driver
copies the JSON into it. The million-row Trino query that killed a 2Gi
worker at a 100 MB limit now peaks at 1.34 GB.

**Size the workers with the limit**: 600Mi + workersCount x maxMB x 8.
`helm install` and `helm upgrade` warn when a query worker's memory limit is
under it.

### Never silent

**A worker that died says so** -- killed, restarted or abandoned by RQ --
instead of failing with no message. A runner error with no text of its own
(MemoryError among them) says what it was.

**Trino names what went wrong**, with the query id: a connection dropped
mid-result, a coordinator SQLDesk cannot reach, a gateway error, spooling
storage the workers cannot reach -- and stops the query on Trino whichever it
was. Storage out of reach used to come back as the raw connection error, with
the query left running.

**The page never waits for ever.** A job that finished with nothing stored,
or a result too large to download to the browser, gets a reason and what to
do, instead of "Executing query..." or "check your Internet connection".

### Faster

| 1M rows, fetch + store | 0.8.6 | 0.8.7 |
|---|---|---|
| Trino 476 | 16.8s | 6.9s |
| Vertica 25.4 | 25.8s | 15.4s |
| StarRocks 3.5.8 | 16.4s | 9.0s |

**Results are stored with orjson**: the same values, 48s to 8s on a million
rows. **Trino** converts the common types itself (identical stored results,
checked on 22 types), and Result transfer offers Direct beside Automatic.
**Vertica** reads with binary transfer: doubles are exact rather than 15
digits; a year-month interval reads as days. **StarRocks and MySQL** stream
the result instead of buffering all of it in the driver.

### Fixed

- **A query slower than a minute lost its result.** The worker opened a
  database transaction just before running the query and left it open
  while the warehouse worked; since 0.7.7 Postgres ends a transaction idle
  for a minute, so storing the result failed and the page showed
  "(Background on this error at: http://sqlalche.me/e/13/e3q8)". The worker
  now holds no connection while the query runs, and a failure's own message
  is never replaced by a rollback that failed after it.
- **A query lost to a worker restart no longer waits for ever.** A worker
  stopped between taking a job and starting it left the job "queued" on no
  queue: the page polled for ever, and running the query again joined the
  same job. One killed mid-query left it "started" until RQ swept it after
  the time limit -- up to a quarter of an hour. Both now say what happened
  (a force-killed worker is reported in about a minute), and running the
  query again starts it. A worker stopped normally still finishes the query
  it is running.
- **Spooled Trino results never wait for ever on storage.** The client
  downloads a segment with no timeout, so storage the workers could not
  reach held the page on "Executing query" for six and a half minutes, then
  showed the raw connection error and left the query running. It now says
  so in under a minute, names the storage, and cancels the query.
- **Query result cleanup on installs with notebooks.** A result a notebook
  cell still showed was picked for deletion, the foreign key refused it, and
  the whole batch failed: nothing was ever cleaned up.
- **Vertica's Cancel and time limit** left the statement running on Vertica.
- **Vertica INTERVAL columns** failed to store.
- **Hive's Cancel** never reached HiveServer2 (fixed and unit-tested; not
  tried against a live HiveServer2).

## 0.8.6

As You See It. A picture sent to Slack is the picture Export as image makes
on your screen; a sankey can be read when one flow is most of it; bars over
numbers in the order of the numbers.

### Pictures

**Drawn the way your screen shows the dashboard.** A dashboard's widgets
keep their height and take their width from the screen, so the renderer's
1400px window showed 8 of a status grid's 20 tiles where the sender's own
export, on a 2800px screen, showed them all -- and drew tables in the
query's order where the export showed them sorted by a header. Exporting,
sending or subscribing now tells the server how wide the dashboard is on
that screen, the browser's time zone, and the order each table is in
(`POST /api/users/<id>/screen`, kept on the user). Every picture sent in that
person's name -- Send to Slack, schedules, alert attachments -- is drawn at
that width, in that zone, with those tables in that order. The renderer
takes `width` and `time_zone` per request and draws fewer pixels per point
past 2000px, so a wide picture stays a sensible size.

**The same header as an export.** Owner, Generated by and Generated at, in
one format with the zone, on both. The names come only through a render
pass; a public link still names nobody.

### Sankey

**Quieter colours.** Soft, Calm and Blues beside the classic palette (still
the default, so saved sankeys draw as before) and the chart palettes; a
colour for any label, grey included; Exit grey on any chosen palette.

**Five ways to colour the flows.** Fade between stages, as before; one
colour from the stage left; each journey in its first stage's colour end to
end; the colour of the stage reached, for outcomes; or one colour for what
continues and grey where it stops. Hover lights the whole journey.

**Percentages, worked out from the flows** -- of the total or of the stage
before -- on the stages, in every tooltip, and optionally on the flows. A
percentage per query row cannot be added up where rows meet, so none is
read from the query.

**When one flow dwarfs the rest.** Leave labels out of the drawing -- the
rest fills the chart, percentages stay of the full total, and the chart
says what is not drawn -- or compress the widths by square root with the
real numbers on the labels. Stages can sit in their own columns from the
left. Labels that would collide give way, stage names never to a flow's.

### Charts

**Bars over numbers in numeric order.** A bar chart puts its x on a text
axis, so ids sorted 1, 11, 12 ... 2, 20 -- and with the axis labels off,
every bar read as the wrong one. All-numeric categories now sort as numbers
(bar charts and heatmaps).

### MCP

**`run_query` waits five minutes**, not 45 seconds:
`SQLDESK_MCP_RUN_TIMEOUT`, inside the ten-minute request budget.

### Upgrading

- No migrations.
- Deploy both images: the renderer takes the new `width` and `time_zone`.
  An older renderer ignores them and draws at 1400px as before.
- Pictures follow a person's screen from the first time they export, send
  or subscribe after upgrading; until then they use the renderer's window.

## 0.8.5

The Headline. A new visualization that writes the result as a sentence for
the top of a page; pictures sent to Slack on the same branded page Export
as image draws; and an alert history that says when, and what was sent.

### Summary

**A new visualization: the result, in a sentence.** Words with the query's
values in them -- the paragraph somebody would write at the top of a report,
true every time the query refreshes. Values go in `{{ }}`: the first row's
(`{{ revenue }}`), over every row (`{{ sum(revenue) }}` -- sum, avg, min,
max, count), or one row found by another column
(`{{ revenue where region = "West" }}`), formatted left to right
(`currency`, `percent`, `number`, `integer`, `round(n)`, `date`, `upper`,
`suffix(%)`, `arrow`...). Rules colour a value by what it is -- good, bad,
watch -- with an arrow or a mark. Sentence, bullets or status line. A column
the result does not have is said in place, with the one probably meant;
values are always text. The demo dashboard opens with one, and
`save_visualization` takes `kind: "summary"`.

### Pictures

**Every picture the server takes is on the branded page.** Send to Slack,
schedules and alert attachments are drawn on the page Export as image
draws -- the SQLDesk mark, the name, and when it was taken with its time
zone -- and cropped to it, so a short dashboard no longer arrives as a
window-sized picture with empty page below. The renderer image changed too.

### Alerts

**The history says when, and what was sent.** The last ten changes, each
with its status, its value, the full time in the viewer's zone with the
relative time under it, and what every destination did: sent; not sent,
with its reason; sent to nobody; not sent because muted. Destinations do not
report failures, they log them; the alert task now listens while each one
sends, and Slack (app) reports its own outcome (`alert_fires.deliveries`).

**An alert with several pictures delivers all of them.** Each extra one went
as a message with empty text, which Slack refuses; they are now shared into
the channel as files with their titles. A refused layout sends the words,
then the picture as a file.

### Upgrading

- One migration, `b2f6d9e4a1c7`: a nullable `deliveries` column on
  `alert_fires`. With Compose, `manage db upgrade` before `up -d`; the Helm
  chart runs it itself.
- Deploy both images: the renderer now crops to the branded frame.

## 0.8.4

Plain Sight. A dashboard's picture was not reaching Slack from an install
being tried out, and nothing said why. Now every step says what it did, a
button never points at localhost, and a message Slack refuses still
delivers the picture.

### Slack

**No button to localhost.** A message's *Open dashboard* (or *Open query*)
button pointed at `SQLDESK_HOST`, and on an install being tried out that is
`http://localhost:...` -- an address that means the reader's own machine, and
one Slack may refuse a whole message over. A button now goes only to an
address people in the channel could open: not localhost, `127.0.0.1`, `::1`
or a bare container name like `http://sqldesk:5000`. A private address or an
internal name with a dot in it is kept, because an install behind a VPN is
what this feature is for. Without a button the picture still goes.

**When Slack refuses the message, the picture still arrives.** If Slack
rejects the message's layout (`invalid_blocks`), the picture is uploaded again
and shared straight into the channel as a file, with the message's words
above it. Slack's own explanation of what it refused -- "must be a valid URL
[json-pointer:/blocks/3/elements/0/url]" -- is now part of any error shown,
rather than just its error code.

**Every step is logged.** Who sent which dashboard where, how long it took to
draw and how big it was, each call to Slack with its timing and Slack's own
reason when it refused, whether the button was left off and why, and whether
the picture went as a message or a file. INFO when it works, WARNING when it
does not; never the token, and never the words of a message.

### Upgrading

- No migrations. Pull the image and restart.
- To read what Slack did: `docker compose -f compose.prod.yaml logs server
  worker | grep slack` -- Send to Slack is in the server's log, a schedule's
  sends in the worker's.
- A message without its button means SQLDESK_HOST is an address nobody in
  the channel could open; set it to the one people use.

## 0.8.3

Read Back. Settings -> Slack failed on every install made before 0.7.0: the
bot token went in and could never be read back out. Reported, with the
cause and the conversion, from one of those installs.

### Slack

**Saving a bot token under Settings -> Slack returned 500, and so did the
page from then on.** The migration that made the table, `f9b3d61c48a7`,
created `slack_workspaces.encrypted_bot_token` as Text, where the model's
`EncryptedType` reads and writes bytes. The write went in -- Postgres kept the
ciphertext as its `\x...` hex text -- and every read after it failed with
"string argument without an encoding", so once a token was saved, nothing on
the table could be queried. Only installs made before 0.7.0 and upgraded
since have the Text column: a fresh install builds its tables from the
models, and so did every test, which is how it shipped -- the same trap a
comment in `d2b81f4a7c65` had already warned about. Reported, with the
cause, from an upgraded install.

`f9b3d61c48a7` now creates the column as bytea, and a test now reads the
migrations, not the models, and fails on any column the models store as
bytes that a migration creates as anything else.

### Tests

**The Kafka broker tests leaked a topic each.** Their cleanup did not wait
for the delete, so after a week of runs the development broker held 125
leftover topics, hit its 128-partition limit, and every broker test failed
at setup. The cleanup now waits, as the setup does.

### Upgrading

- One migration, `d7e3ae10b9a9`, which converts the token in place: the
  `\x...` text decodes to the exact ciphertext, so **nobody has to paste the
  token again**. On a column that is already bytea -- a fresh install, or one
  fixed by hand -- it does nothing.
- With Compose: `docker compose -f compose.prod.yaml run --rm server manage
  db upgrade`. The Helm chart runs it in its migration Job.
- Until then, the same fix by hand:
  `ALTER TABLE slack_workspaces ALTER COLUMN encrypted_bot_token TYPE bytea
  USING decode(substr(encrypted_bot_token, 3), 'hex');`

## 0.8.2

The Right Channel. Four things reported from sharing to a real Slack
workspace, and a fault in the Helm chart that took a laptop's cluster down.

### Slack

**The channel list offered every public channel in the workspace.** The
app has `chat:write` and not `chat:write.public`, so it can post only where
it has been added -- and the dialog listed hundreds of channels it could not
post in, saying it would join them when it posted. The list is now the
channels the app is in (`users.conversations`) and nothing else, with the
exact `/invite @app` command under it, and that command is the whole message
when the app is in no channel yet. A channel is checked against the list
again before a subscription or an alert destination is saved.

**A dashboard can be sent to a Slack channel on a schedule.** Send on a
schedule offers *People, by email* or *A Slack channel*, every hour, day or
week. A channel always gets a picture, with an **Open dashboard** button and
a line saying who set it up. A post Slack refuses is recorded beside the
subscription and on Settings -> Slack.

**Too big to send is said as the dialog opens.** A dashboard is sent as a
one-page picture: up to twelve widgets, one page tall. That used to be the
reply to pressing Send. Send to Slack and Send on a schedule now ask first,
say what to change -- remove *N* widgets, or make it shorter -- keep Send
off, and offer **Make a copy to trim**, which opens a copy in a new tab.

**An alert picks its Slack channel.** *Post to a Slack channel*, under an
alert's destinations, lists the app's channels; picking one uses that
channel's Slack (app) destination, or makes it, so nobody has to ask an
administrator first. An administrator making one by hand picks from the
same list instead of typing a name.

### Helm chart

**Postgres and Redis no longer drop out of the Service when slow.** Neither
readiness probe set a timeout, so both had Kubernetes' one-second default.
On a loaded laptop `pg_isready` took just over a second, Postgres was marked
unready and taken out of the Service, and every page returned 500 while the
database was up. Five seconds now, as the server's own probes already had.

### Upgrading

- One migration, `a8d3f6c1e924`: two nullable columns on
  `dashboard_subscriptions`. Existing subscriptions are untouched.
- Nothing to change in the Slack app: `users.conversations` needs the
  `channels:read` and `groups:read` scopes it already has.

## 0.8.1

What the pictures found. The website was rebuilt around screenshots of
SQLDesk itself running its own demo, and taking them turned up faults a
green suite had not. Then every visualization was measured the same way,
which turned up more. Each is fixed, with a test that fails without the
fix.

### Charts and notebooks

**Stacked bars on a time axis sat on the wrong bar.** ECharts stacks series
by array position, not by x. On a category axis every series is written
against the one category list, so it never showed; on a time or value axis
each series carried only the points it had, and the first series to skip an
x shifted every later point of every series above it onto the neighbouring
bar -- floating over a gap, or overlapping the bar below. A stream is the
ordinary case: orders by region in ten-second buckets, and a quiet region in
one of them. Stacked series on those axes are now written against the same
sorted x values, null where a series has nothing, exactly as a category axis
does.

**A notebook's table printed `91965.68000000001`.** It wrote every value with
`String()`, so a sum added up in floating point printed every digit of its
error, and a revenue of 132212.86 had no thousands separator beside a query
table that says 132,212.86. Integer and float columns now use the
organization's number formats, the ones every query table uses, and sit
right-aligned.

**A time axis labelled four ticks "23:24".** Labels took their precision
from the chart's span and ticks their spacing from the span divided by
thirteen, and nothing held the two together: three minutes ticked every
fifteen seconds under minute labels, a four-day chart read "6 Nov" four
times, half-yearly ticks read every year twice. A label is now at least as
fine as the step between ticks; a test walks two dozen spans from seconds
to years and reads neighbouring labels.

**The tooltip on a chart with many lines marks the line under the cursor.**
The cursor already lifted the line out of the plot; the tooltip beside it
listed every series in the same weight. The row for the hovered series is
now bold, on a band ruled in that series' colour -- for stacked charts too,
where a band is not drawn at its own value.

### Every visualization, measured

Asked for after a treemap was reported running into its widget's corner:
every widget on the demo dashboard and every visualization on its query
page was screenshotted and the distance from each edge to the first drawn
pixel measured.

- **Treemap.** Laid out at x=20 and kept 100% wide, so it ran 20px off the
  right and into the corner, over an empty strip kept for a breadcrumb on
  a treemap with nothing to zoom into. Now inset evenly on every side; the
  strip appears only when there is a breadcrumb.
- **Cohort.** A blank box when its columns were named anything but its
  defaults -- `date` and `day_number` -- with nothing to say which setting
  to change. It now names the columns it cannot find and where to choose
  them.
- **Details.** Four rows by default is a hundred pixels, which a widget's
  header and footer use up: the card was a 7px strip. It now sizes itself
  to its fields, like a table.
- **Counter.** Eight rows by default instead of six, which left the number
  about 14px tall.
- **Calendar.** Pinned to the top left, so a wide or tall widget had it in
  a corner. Centred in the space its squares cannot fill, with its colour
  key under it.
- **Radar, word cloud, tree, streamgraph, status grid.** The top spoke's
  name touched the edge; the cloud touched whichever edges limited it; the
  tree kept 12% margins whatever its labels needed, leaving 164px of
  nothing beside the root; the first time label hung half off the left;
  the tiles sat 4px from the edge. Each now keeps clear of all four.

### Streams

**A Kafka cluster's schema browser stayed empty.** A topic has no columns
until its consumer has read something, and the browser cached the empty
list it saw on its first look -- so the cluster showed nothing under it
while a chart of that topic filled up beside it. The flush that learns a
stream's columns now drops the cached schema.

**A streaming query said "Query in queue" while it streamed.** It re-runs
every couple of seconds, so it is nearly always executing, and the corner
under the results reported that like a warehouse query: a queue, a Cancel
button and a timer counting up from Start streaming. For a stream it now
reads like a result that keeps being replaced -- the rows, and when.

### The demo

**All 27 visualizations reach the demo dashboard.** Five were built by
`manage demo seed` and never laid out, so the dashboard that exists to show
every type showed 22.

**And all 27 draw.** The demo's cohort now names its columns, so it is no
longer a blank box, and its calendar covers the three months its data
does rather than twelve, nine of them empty.

### The website

**A new front page, made of the application.** Every picture on it is a
screenshot of SQLDesk running the demo; the transcript of an agent is the
MCP server's own replies. The page it replaced said there were fifteen MCP
tools when there are eighteen, called 0.8 "Next" after it shipped, listed
Databricks as if every image had it, and drew its "live" chart from random
numbers. The numbers and names on the page are now held to the code by
tests.

**60+ data sources, counted honestly.** The image enables 76 connectors, but
some are a second way into the same product -- MySQL on RDS, Redshift with
IAM, four flavours of Elasticsearch -- and five read files, URLs or other
queries rather than a data source. Counted as products it is 63, so the
site, the README, the chart and the repository say 60+. Rockset is no longer
listed: its service shut down on 30 September 2024, and its connector
reaches nothing.

**Search, on every page.** A button in the bar, `/` or Cmd-K: every section
of the guide, every release and every post, matched as you type.

**A contents list on every guide page**, and an id on every section so a
search result -- or anybody's link -- lands on it. Two guide pages used an id
twice, so one link of each pair went to the wrong section.

**The releases page caught up**: it stopped at 0.7.9 and still called 0.8
"Next".

## 0.8.0

Notebooks — the work a saved query cannot hold, where everything else here
ends in one SELECT — and six more ways to draw what comes back.

### Notebooks — in beta

Shipped and supported, and still settling. Nothing here will lose your work: a
notebook is rows in the database like a query or a dashboard, and the handoff
between cells is a file that re-running rebuilds. What may change between
releases is the shape of the page and what a cell is allowed to do. The app
says so on the page, not only here.

**A chain of cells, in SQL and in Python.** Pull this, join it to that,
reshape it, look — with the data source permissions and the result store you
already have. People do that work in Jupyter today, and when they do, the
warehouse never hears about it: the lineage, the permissions and the
scheduling all stop at the edge of somebody's laptop.

**Cells are named, never numbered.** A later cell refers to this one by name —
a relation in SQL, a dataframe in Python — so inserting, deleting and
reordering leave every reference pointing at what it meant.

**A SQL cell either queries a data source or reads earlier cells, never
both**, and says which before you run it. A warehouse has never heard of a
cell called `orders`, and SQLDesk is not going to push four million rows into
it to pretend otherwise.

**A Python cell computes; it cannot query.** It reads an earlier cell's output
and nothing else. That is the strongest decision in the design, for what it
removes: no credential ever reaches the interpreter, because there is nothing
for it to reach.

**Stale is shown and never corrected for you.** Every run records which cells
it read, so a cell whose inputs have re-run since says so — and is left
exactly as it was. The number on the screen is still the number that was
computed; re-running it is your decision. Staleness carries down the chain. A
cell whose input was *deleted* says something different, because that one
cannot be reproduced at all.

**Three lifetimes, kept apart.** The output on the page is a truncated slice
in Postgres, which is why reopening a notebook draws instantly and attaches
nothing. The handoff between cells is the whole result, in a DuckDB file of
the notebook's own, thrown away and rebuilt by re-running. The record of each
run is tiny and kept for ever, because that is what makes staleness
answerable.

**A chart on any cell that produced a table**, with the same editor and the
same chart types as a query — or one the cell draws itself. End a Python cell
on a figure and it is rendered: `matplotlib`, `seaborn` and `df.plot()` come
back as images, and `plotly` comes back interactive, so it can be hovered in
the notebook and in anything shared from it. Drag a chart's bottom edge to
resize it, as on a dashboard.

**You never have to remember what a cell is called.** The name a later cell
types sits on the cell in monospace, one click to copy. Titling a cell *Orders,
cleaned* names it `orders_cleaned` — while the name is still the generated one
and nothing refers to it yet, because those references live in other cells' SQL
and rewriting somebody's query quietly is worse than an unhelpful name. Under
each editor is a line naming what that cell can read, and typing completes
against the cells above and the columns inside them. Only what is really
readable is offered, and only from *above*.

**A notebook reads like a document.** Fold a cell away and one line stands in
for it; hide the code or the output separately, because reading a finished
notebook and writing one want opposite things on screen. A contents list down
the side jumps to a cell by its title.

**Run all, on a worker.** The whole chain in order as one job rather than a
loop in a browser tab, so closing the tab does not stop it halfway and leave a
notebook that looks like it ran. It stops at the first cell that fails, because
everything below would be reading what that cell did not produce.

**And on a cron.** A published notebook can run itself — every morning before
the standup, every weekday at seven. Cron rather than a query's interval
because it answers a different question: a query's schedule means *keep this no
more than an hour stale*, a notebook's means *have this done by the time I
look*. The expression is checked when it is saved; one that does not parse
would otherwise quietly mean "never".

**Share it the way a dashboard is shared** — a public link for somebody without
an account, a PDF, or an image, all behind one button. The PDF runs to as many
pages as the notebook takes and breaks at cell boundaries, so a page never
lands halfway down a table. What is captured is the cells, and folded cells
stay folded: a notebook somebody tidied is the report they meant to send.

**Download a cell's whole output** as CSV — the handoff, not the thousand-row
slice on the page. A download that quietly handed over a thousand rows of four
million would be wrong in the way that is hardest to notice.

**`print()` is kept** and shown under the cell. A cell that printed has no
relation for the next cell to read, and the page says which it produced rather
than leaving somebody to find out by writing a reference that fails.

**Python runs in a container of its own**, never in the worker — which is the
process holding every data source's decrypted credentials. Off by default.
Deny it egress and give it a memory limit, and the sandbox is the container
rather than a promise.

**And optionally on a Spark cluster**, over Spark Connect. `spark` in a cell
opens a session the first time something reaches through it, so opening a
notebook and running pandas-only cells open nothing. A returned Spark
DataFrame is collected within a bound, and a result over it is refused with a
sentence rather than quietly cut down.

Who may use notebooks is a permission an administrator grants per group.

### Notebook cells while they run

**A cell says how long it has been running.** A slow cell looked exactly like a
finished one — the Run button became a Stop button and nothing else moved, so
the only way to tell was to notice which icon was showing. The header carries a
spinner and a clock, in tenths under ten seconds.

**All three kinds of output resize.** A cell's output pane has a drag handle,
and the table, the Plotly figure and the visualization each follow it. Two of
the three previously resized the space around themselves and not the drawing
inside it.

### Six shapes the catalog could not make

**Donut.** A third pie style. The pie already set an inner radius for `rose`,
but a rose encodes value in the radius rather than the angle — so reaching for
it to get a hole gave you the wrong encoding of your data.

**Streamgraph.** A stacked area with no baseline, for when the question is how
a mix is changing rather than how much there is in total. Nothing is pinned to
zero, so every band reads as its own shape instead of as the gap between two
lines that are both moving. You cannot read an absolute value off one, which is
why the tooltip carries the numbers.

**Candlestick.** A day that opened at 10, fell to 2 and recovered to 11 draws
the same stroke on a line chart as one that drifted from 10 to 11. The candle
keeps the range and the direction, which is the whole reason the shape exists.

**Network.** A sankey draws a flow through ordered stages; a treemap draws a
hierarchy. Accounts that trade with each other, services that call each other,
tags that co-occur have no left-to-right order, and a sankey invents one for
them. Laid out by force, so the shape comes from the connections.

**Parallel coordinates.** A scatter compares two things; six series compare six
against one axis. Neither answers the question behind most outlier hunting,
which is about a row's whole profile. Every column gets a vertical axis and
every row is a line crossing all of them: rows that behave alike run parallel,
and the one that cuts across the rest is the one to look at.

**Tree.** A treemap and a sunburst both spend their area on size, so a small
branch under a large one is a sliver whose name you cannot read — and the shape
of the hierarchy is exactly what nesting hides. A tree spends its space on the
structure instead: a leaf worth nothing takes the same room as a leaf worth
millions, which is the point.

### A sankey as long as the funnel

**As many stages as the query has columns.** The loop counted to five and
stopped, so a query returning eight stage columns had three of them dropped
with nothing said about it — which reads as the query being wrong rather than
the chart refusing. An ad funnel is longer than five before attribution is
mentioned: impression, bid, win, render, view, click, visit, convert.

**Values on the stages.** Reading a funnel means asking what each stage is
worth, and the only answer was a tooltip, one node at a time — no answer at all
when the question is where the drop-off is. A checkbox writes the value on each
stage. Off by default: on an eight-wide funnel the numbers are what make it
unreadable, and existing sankeys keep the labels they have.

### Charts that read correctly

**Every daily bar was labelled the day before.** Times on an x axis are parsed
as UTC and ECharts renders in the viewer's own zone unless told otherwise.
Nothing told it, so a daily bucket stored as midnight UTC was drawn, labelled
and tooltipped as "2026-09-24 20:00:00" in Toronto — the wrong day, on every
bar, for everybody west of Greenwich, with a time of day the data never had. It
was reported as the axis being hard to read, which is what a correctness bug
looks like from the outside.

**Dates are written the way the span asks for.** A fortnight gets days, two
years gets months, an hour gets clock time — on the labels, in the tooltip
heading and on the crosshair, which previously disagreed with each other.

**Ticks are evenly spaced.** A time axis interleaved two rhythms, one anchored
to the data and one to each month, so gaps alternated between three days and
seven. The positions are now chosen on a calendar ladder and stated outright,
because `minInterval` is a request ECharts declines.

**The line under the cursor lifts out of the crowd.** On a chart with a dozen
lines, every one of them was the same weight and the tooltip was the only way
to tell which was which. The nearest series to the cursor is highlighted and
the rest fade.

**The axis name is clear of the legend.** An x axis title sat 7.5px from the
legend above it and read as part of it; on parallel coordinates the axis names
were printed through the middle of it.

**Ten visualizations drew at nothing in the editor preview.** A container asking
for `height: 100%` inside a preview pane that has no height of its own resolves
to zero, and an ECharts chart has no content to fall back on — so it drew
perfectly at zero pixels. Five were new; histogram, radar, timeline, treemap
and waterfall had been blank for longer. Found by measuring rather than
reasoning, and a test now refuses a container that states no fallback height.

### A demo of everything

**`manage demo seed`** builds a complete install out of nothing: a DuckDB file
it generates, 19 queries over it, one visualization of every type in the
catalog, a dashboard laid out with them, and a notebook that chains SQL into
Python and back. `manage demo remove` takes it all out again.

It exists because "do the visualizations work" is a question nobody can answer
by reading code, and the answer rots silently — a chart that breaks breaks on
somebody's dashboard, not in CI.

### Warehouses have a ceiling

**Query pools.** Each data source draws from a pool with a budget, so fifty
widgets refreshing at once cannot open fifty connections to a warehouse that
allows ten. Two data sources on one warehouse can share a named pool. A budget
of zero is the kill switch. A notebook's SQL cell takes a slot like any other
query — the limit does not get larger because something was typed into a
notebook.

### Streaming dashboards say what they are doing

**Each panel says what its own topic is doing.** The refresh is per dashboard
and the events are per widget, so a single "● Live · every 2 seconds" badge
describes the redraw and nothing about whether data is arriving: a chart that
stopped twenty minutes ago looked exactly like one keeping up. A panel's
corner now carries the rate, or `paused`, or — loudest, and never silent —
that the stream is sampled and the number is therefore an estimate.

**And the board is honest when its panels disagree**: "2 of 3 streams
consuming" rather than one badge that implies they agree.

### Data sources and admin

**A data source has a pause button.** `paused_at` has been on the row since
query pools landed and everything that would touch a warehouse checks it — but
there was no control, and a kill switch you can only reach with `curl` is not
one you reach at eight in the morning with a warehouse falling over.

**Admin pages sit where every other page sits.** They had no horizontal gutter,
so the tab strip and the cards ran flush into the edge of the window with their
rounded corners cut off; the white panel was square where every other page's is
round; and each tab padded its own content differently, so none of them lined
up with each other or with the caption above them.

### Running it

**A Prometheus endpoint.** `/metrics` reports queue depth, worker saturation,
query-pool use, stream slots and database connections, read at the moment of
the scrape. Behind a bearer token and unmounted without one. StatsD still
works; this is the shape a cluster already scrapes.

**Archived dashboards are somewhere you can look.** Queries have had an
archive since the fork; dashboards never got the matching half.

**DuckDB 2.0**, which uploads, stream windows and notebooks all sit on. It
writes a file format 0.7.x cannot open, so `SQLDESK_DUCKDB_STORAGE_COMPATIBILITY`
keeps writing the old one by default and going back stays possible. One SQL
change to know about: the single-arrow lambda `x -> x + 1` is re-enabled for
now, and DuckDB removes it in 2.1.

**MCP gets ten minutes, not fifty seconds.** The queries people point a model
at are the slow ones, and the budget was derived from gunicorn's default
timeout. It cannot be raised on its own — MCP answers inside a web request, so
a budget past gunicorn's timeout means the worker is killed mid-reply and the
client sees a dropped connection rather than an answer. The entrypoint now
sizes gunicorn's timeout *from* the budget, with a minute of headroom.

**A DuckDB data source can point at a file.** `dbpath` was offered on the form
and setting it made the source fail outright, because the runner connected
before it had been told which directory to allow. DuckDB also permits one
writer per file across the whole machine, so a file source worked for whichever
process reached it first and was refused to every other — which on a dashboard
is most of the widgets. Read-only connections are now shared per file.

### Fixes

**An alert to Slack says the number.** It carried the alert's name and a link
and left the value out, which is the one thing somebody woken by it needs.

**Email is no longer sent automatically** to an alert's subscribers when
another destination is configured.

**The Format button no longer breaks scientific notation.** `1e-12` came back
as `1e -12`, which is a syntax error. The tokenizer had no rule for an exponent,
so it read a word, a minus and a number, and spaced out what it took to be an
operator. Only a *signed* exponent produced it, which is why it went unnoticed.

**Running Queries was empty on every install**, two faults deep: the job ids
were passed as a lazy generator to something that walks its argument twice, and
the second pass paired nothing. It returned an empty list and raised nothing.

**Widget tabs no longer need pressing twice.** Everything inside a dashboard
grid item is a drag handle unless it is named as not being one, so while a
dashboard was being edited a mousedown on a tab started a drag and swallowed
the click that followed — a button that worked on the second press, or the
first, depending on whether the pointer moved a pixel in between.

**A table widget can carry tabs.** Tables were excluded alongside counters on
the reasoning that a table is already a grid of numbers — which was about the
table rather than about the widget. The useful case is one that opens on its
rows and offers the charts of the same query beside them.

**Deleting a user who had ever logged in** failed with a raw database
traceback: a single login writes a row to `events`, which does not cascade.
It now names what the account still owns and points at disabling it instead.

**Deleting a data source whose tables had been described** failed the same way.
The catalog arrived after that method was written and nothing brought the two
together.

**An embed carries no branding.** A dashboard in a customer's portal, or a
chart in a wiki, had a "Powered by SQLDesk" footer and a logo linking to
sqldesk.org. A reader of that page has never heard of the tool and cannot sign
in to it. The link back to the query stays, because it is useful to whoever
embedded it, but it says "Open the query" rather than naming us.

**The loading spinner no longer swings on a hinge.** antd puts the gap between
spinner and label as padding on the icon, and the icon is also the element it
rotates — so the box was 8px wider than tall and the arc orbited a point four
pixels off its own centre. The broken profile picture beside it is fixed too.

**A choropleth with no region joined** logged two console errors, the second of
which hid the first.

### Documentation

**[The notebooks guide](https://sqldesk.org/guide/notebooks.html)** covers how
they work in full: what a cell is allowed to do, how the handoff is stored,
what a Spark cluster changes, and how to turn the Python interpreter on without
handing it anything it should not have.

**[The work a query cannot hold](https://sqldesk.org/blog/the-work-a-query-cannot-hold.html)**
is five pieces of analysis that do not fit in one SELECT — cross-warehouse
churn, a month-end reconciliation, a cohort table, a reorder forecast, and the
investigation that becomes a monthly report — written out as the cells you
would actually type.

### Upgrading from 0.7.10

Notebooks add three tables; run the migration as usual. Nothing else changes
shape.

If you use uploads or streams, read the DuckDB note above before rolling back
to 0.7.x: files written by 0.8 with `latest` set cannot be opened by it.

## 0.7.10

Charts that can hold more than one idea, and an agent that can reach alerts.

### Reading several things at once

**Stacked panels.** A chart can be split into up to four plots sharing one x
axis, one legend and one cursor — for series whose scales are too different to
share an axis. Spend at ~1,400, a percent change at ~20 and a rate at ~5 have
no single scale on which all three are readable; a second y axis handles two
of them and a column of dashboard widgets shares no cursor. Each series picks
its panel. Two settings and no more: per-panel titles and heights were built
and cut for being more editor than the feature was worth.

**One widget, several views.** A dashboard widget can offer any of its query's
visualizations behind small buttons — revenue by region, by channel, by
product, on one panel. Every view draws the result the widget already has, so
the query is run once however many views it carries, where three separate
widgets fetch and parse it three times. Views must belong to the widget's own
query, which is what keeps that true and keeps a second query's rows from
appearing behind a widget whose access was checked against the first.

### Rows that share an x

**The roll-up has a name and a choice.** Plotting a query keyed on more
columns than the chart draws has always collapsed the repeats by adding them
up, silently. That is right for money and wrong for a rate — the average of
four conversion rates is a conversion rate, their sum is nothing at all. Sum,
average, lowest, highest or a count of rows now, said out loud in the editor.
`sum` stays the default, so no saved chart changes the numbers it draws.

**An average divides by the rows that had a number**, not by the rows, and an
x with no readings is a gap rather than a zero. A zero is a claim about the
measure. `count` is the exception: an order with no total is still an order.

### Alerts over MCP

**An agent can read an alert.** `find_alerts` matches on the alert's name and
the query's, and gives the condition in words, the state, how often it fired
in the last 24 hours and whether it is muted. `explain_alert` adds the value
the query last returned and when, the recent history with the value on each
line and whether anybody was told, and the destinations.

**And build one, which wakes nobody.** `save_alert` creates it muted with no
subscribers. An alert is not a draft — it starts evaluating at once and one
with a destination starts waking people — and muted is the same safety in the
vocabulary alerts already have. It also buys a trial run: leave it muted a day
and `explain_alert` says how often it would have fired.

**Two refusals**, both about alerts that look like they work: a column the
query does not return, named along with the ones it does, and a query that has
never run.

### More of the editor reachable from MCP

**Box plots, bubble charts and heatmaps.** `save_visualization` wrote six
chart types where the editor offered nine. A heatmap with no `value` draws a
full grid at the bottom of its colour ramp and says nothing; a bubble chart
with no `size` is a scatter chart with a misleading name. Both are refused by
name rather than drawn.

### Fixes

**The table header is white.** 0.7.9 removed the header fill in two places and
it stayed cream, because a third rule painted it — the sticky-header rule in
the table visualization, with `!important`, which nothing the variables said
could reach. It was verified on a rendered specimen, and a specimen has
nothing to scroll, so it has no sticky header and the rule never applied.


## 0.7.9

Mostly alerts, and mostly things that said one thing while doing another.

### An alert says how often, not just whether

**An alert remembers when it fired.** The alert row carried only where it is
now and when it last moved, so one that had gone off six times since breakfast
looked exactly like one that went off once and stayed there. There is a row per
state change now, keeping the value the decision was made on — "it fired at 412
against a threshold of 400" is the line worth being woken for — and whether
anything was actually sent.

**The list counts them and the alert shows them.** A Fires (24h) column, blank
where an alert has been quiet, and the history beside the alert's settings. The
count is fires only: `ok → triggered → ok → triggered` is two fires and four
transitions, and "it went off twice" is what people mean. The recoveries stay
in the history, where they show the shape of a flap.

**Counted over a rolling 24 hours, not "today".** There is no organization
timezone, so today would have to mean since UTC midnight — and for anybody west
of it an alert that went off during the evening falls into tomorrow and the
count reads zero.

### Slack

**A template is escaped for where it is going.** Mustache escapes the values it
interpolates, and every destination got the same escaping. Right for an HTML
email, where a result containing `<b>` is text rather than markup. Slack is not
HTML, so a value with an `&` in it arrived reading `&amp;`. The two Slack
destinations ask for the unescaped form now; the other eleven are unchanged.

**The guide says how to write one.** All twelve template variables, and the
mrkdwn differences that actually bite: a link is `<url|label>` rather than
`[label](url)`, bold is `*bold*` rather than `**bold**`. That link is how a
dashboard goes into an alert without a picture. The template editor links
straight to it.

**An alert saved before `selector` existed could not notify.** `evaluate`
defaults a missing selector; the template renderer read it unguarded, so an
older alert with a custom template raised at the moment it had something to
say. Read with defaults now.

### Avatars stay on your machines

**Nothing is fetched from gravatar.com.** Every avatar used to be a URL built
from an MD5 of the email address. Offline it drew a broken image beside every
query and logged a failed request for each; online it told gravatar.com the
MD5 of every address in the organization on every page load, from a tool whose
point is that it runs on your own machines. And almost nobody has a gravatar,
so what usually came back was the identicon — an abstract pattern no more
recognisable than initials, a round trip more expensive.

**Initials instead**, in a colour worked out from the name, drawn locally and
the same every time, so a face in a list is findable by its colour before it
is read. A picture somebody set is still used, and the disabled-account image
still wins, because that one is saying something.

### MCP

**`run_query` hands back every row it promised.** Its description said "up to
1000 rows" and it rendered fifty. The rest had already been fetched — the cap
is applied to the SQL before it runs — so the smaller number saved nothing and
hid what somebody had waited for. One constant now, where there were three
numbers that had to agree and two did.

### Tables you can read

**The header was marked by nothing.** It was painted `@n-100`, which is also
`--color-surface-sunken` — the colour of a recessed area, sitting on top of a
white card. Against the rows it labelled that is 1.10:1, and a fill has to
reach about 1.25:1 before the eye reads it as a band. On a dashboard it was
three near-identical warm off-whites stacked: page, card, header.

**And its text failed AA.** `@table-header-color` was `@n-600`, which the
palette's own note records at 3.3–3.7:1 across our surfaces. It measured
3.33:1 on the header it was paired with — every table in the application.

**So the fill goes.** The header is white with `@n-900` at 17.2:1 and a 2px
rule beneath it, marked by weight rather than by a wash. A list page's columns
keep their upper-case micro-label; a result table's keep sentence case,
because those names come from the query and upper case would widen
`customer_lifetime_value` and read worse.

**The bar below zero had no colour at all.** Reported as "very light", it was
absent: the default negative colour was `danger`, which is not one of the six
colour names and not a CSS colour, so the browser discarded the whole
declaration. The name appeared once in the codebase, as that default.

**Data bars are solid now**, including on columns saved earlier — those are
the ones whose bars could not be seen, so the new default is the fix. The
number is restated over the bar in an ink measured against the fill, clipped
to the bar's own rectangle, because a single colour cannot work when the
number spans the cell and the bar covers part of it. The number can also be
hidden so a column is read as shapes, and the column can be given a width,
because a bar in a column sized to its widest number says nothing. Cell
backgrounds take the same solid option. Tinted stays for anybody who liked it.

### Charts

**A line can say which line it is.** Series settings offered a label, an axis,
a type and an order, so two lines of the same measure — this week and the same
hour last week — could only be told apart by colour. A second colour says "a
different thing"; a second pattern says "the same thing, earlier".

Six patterns, drawn in the picker rather than named, because "dash-dot" and
"long dash" are hard to tell apart as words. The lengths are fixed rather than
ECharts' own, which scale with the stroke: at 2px its built-in dotted has a
gap shorter than its dot and reads as a textured solid line.

### Exporting

**A picture of a dashboard has no pages.** Downloading one as an image refused
at thirteen widgets, saying "Export makes a one-page report". It is not a
report — the canvas is sized to the dashboard, not to A4. Both renderers
shared one size check, so the PDF's rule reached the image. A PDF keeps the
rule exactly; an image is asked only whether the browser will allocate the
canvas, which at 1440 wide means a dashboard about 44,000 pixels tall.

### Upgrading from 0.7.8

**One migration**, creating `alert_fires`. Nothing else to do.

**Data bars and table headers change appearance** without anything being
reconfigured. Both were doing less than they looked like they were doing: a
header fill at 1.10:1 and a negative bar with no fill at all.

## 0.7.8

Twelve things reported from using 0.7.7, worked through in order. Not a themed
release: a list of what was wrong and what was missing.

### Things that were wrong

**"Something on this page did not work", on a page that worked.** ResizeObserver
says "loop completed with undelivered notifications" whenever a resize callback
resizes something itself, which is what `useElementSize` does for every
visualization that scales its text to its widget. It arrives with no `error`
object, so the chunk-error guard next to it never saw it and the handler went on
to show a fault. Reloading appeared to fix it only because the warning does not
fire twice on a settled layout.

**Searching a list that is fetched whole did nothing at all** — alerts, groups,
group members, outdated queries. `updateSearch` reports `{ search: true }` and
the fetcher only went back to the server for tags or sorting, so the term was
dropped and the same unfiltered rows were re-paged. The comment above that
condition claimed otherwise. Alerts has a search box now too, which matches the
query's name as well as the alert's.

**Search on queries and dashboards was behind a funnel marked "Filter".** It is
a box on the page now. A text field inside an antd Dropdown also fought it: a
click in the overlay closed it, so the field vanished as you reached for it.

**A data source type with no logo was asked for over the network** on every page
that listed it, to find out what the build already knew. Kafka did it before
Mimir did.

**`/api/config` met a brand new install with a traceback.** Everything that
endpoint assembles reads settings off the current organization, and there is no
organization until `/setup` has run — so the first thing a browser holding a
cached SPA asks for answered 500. Nobody meets it on the path people take, since
a new install is sent to `/setup`, which is server-rendered. It now answers with
`org_slug` null and `setup_required`, which a client can act on. Inherited
rather than introduced: the line was byte-identical in 0.7.6.

### Things that were missing

**Bars can be coloured by their own value.** One breakpoint, a colour below it
and a colour at or above it, in the Colors tab. On a horizontal bar chart of
variances the sign is the whole message and one colour hides it.

**A table's data bars point, and take a colour.** The bar was the magnitude
alone, always growing from the left, so -90 and 90 drew the same bar. Where a
column has values on both sides of zero, zero is now the middle and a line is
drawn on it.

**An agent can draw a result and put it on a dashboard.** `save_visualization`
draws a draft query as a chart, a counter or a table; `save_dashboard` puts
visualizations on a draft dashboard. Fifteen MCP tools now: nine read-only and
six that write, all of them capped, audited, and producing drafts a person
publishes.

### Things that turned out to be nothing

**Chart palettes were not removed.** Four of them, in Colors &rarr; Color
Scheme, for every chart type except pie and heatmap, which have their own colour
panels.

**There is no page-load regression from 0.7.6.** The bundle grew about 6 KB
against a CI-enforced budget, `webpack.config.js` is byte-identical between the
two tags, the initial payload is 0.50 MB of brotli served in about 44 ms, and
the request path got faster rather than slower. `plan/0.7.8-plan.md` records
what was measured, including the trap: probing with `Accept-Encoding: gzip`
alone reports 2.38 MB uncompressed, because flask-compress will not gzip a
streamed response and a static file is streamed.

### Configuration

**Schemas are refreshed every three hours, not every half hour**
(`SQLDESK_SCHEMAS_REFRESH_SCHEDULE`, 180). Every source is read on every pass,
which on a warehouse with thousands of tables is minutes of work. What that
costs is bounded: the schema browser's refresh button forces a live read of the
one source in front of you, and running a query never depends on the cache.

**`SQLDESK_WORKERS_COUNT` is documented**, because it reads as a rate and is a
concurrency. Two workers is two queries in flight — about twenty a second at
100ms a query, two a minute at a minute a query — and the real ceiling is
usually the warehouse's own connection limit.

### Upgrading from 0.7.7

Nothing to do. No migrations. If you had set `SQLDESK_SCHEMAS_REFRESH_SCHEDULE`
yourself, your value is still used; only the default moved.

## 0.7.7

**The web tier serves more than four requests at a time.** gunicorn ran sync
workers, so four processes meant four concurrent requests and a fifth waited
behind a dashboard. It runs threaded now (`--worker-class gthread`,
`SQLDESK_WEB_THREADS`, 8 by default). Connections from the web tier carry a
30-second statement timeout, every connection is checked before it is handed
out (`SQLALCHEMY_ENABLE_POOL_PRE_PING`, now on), and both tiers get an
idle-in-transaction timeout. Workers deliberately get no statement timeout:
storing a very large result is one long INSERT, and cancelling it would fail
a query that had already run.

**Scheduling, alerts and mail no longer wait behind two slow queries.** The
periodic jobs had been sharing a worker with query execution. They have one
of their own (`periodicWorker` in the chart, a second worker in compose), so
a warehouse having a bad afternoon no longer stops alerts from firing.

**Three defaults changed, each because the old value was "no limit".**
`SQLDESK_ADHOC_QUERY_TIME_LIMIT` is 900 seconds, `SQLDESK_SCHEDULED_QUERY_TIME_LIMIT`
1800, and `SQLDESK_MCP_WRITES_PER_DAY` 50. Each can be set back to no limit;
the point is that the default is not.

**Four indexes, a lock that cannot be stolen, and a pause that survives a
restart.** The indexes cover the paths a dashboard view actually walks, and
are created `CONCURRENTLY` so an install with large tables is not locked out
while they build. The job lock is compare-and-delete, so a finishing job
cannot release the lock a newer one has taken. A paused data source is
recorded in Postgres rather than only in Redis, so a Redis restart does not
quietly un-pause it.

**The image is 1.22 GB, down from 1.59.** A two-stage build: the compiler,
the headers and `uv` stay in the stage that needs them, and the runtime
carries the drivers and nothing that built them. Verified by running it --
75 of 75 runner types, every driver importing, and the suite running inside
the image.

**An agent is given the same answer for less than half the tokens.**
`structuredContent` is gone: it was sent with no `outputSchema` declared, so
no client could rely on it, and it repeated about 90% of each answer's bytes.
Panels of one query collapse onto one line, four dashboards are described
rather than eight and the rest are named, and the tool descriptions say what
a tool does and when to reach for it instead of selling it. Measured against
the same catalog: one exploration fell from 2,247 tokens to 967, and the tool
list from 1,087 to 892. Nothing was taken from the catalog, the column
meanings, the verified badges or the agreed measures -- they cost 153 tokens
and they are why the rest can be short.

**An agent can write back, and be held to it.** `save_query`,
`update_query`, `propose_measure` and `update_table`, offered only to a
personal API key whose owner may already do that by hand. Saved queries
arrive as drafts, measures as proposals a curator agrees, writes are capped
per day, and every call is audited with what it changed -- refusals
included.

**Grafana Mimir, and PromQL that arrives as it was written.** A Prometheus
runner that can carry a credential, a tenant header, a configurable API
prefix and a timeout; `a + b` no longer reaches the server as `a   b`;
scalars, strings and native histograms are results rather than KeyErrors; and
an empty answer is an empty answer rather than an error.

### Security-shaped fixes

- A dashboard subscription is not sent to somebody who cannot see every
  widget on it.
- A catalog curator sees only the data sources their groups can read.
- A ClickHouse password stays out of URLs and logs, and a query that times
  out is stopped on the server rather than left running.
- A stream query cannot reach outside its own window.

### Found by deploying it

- `strategy: type: Recreate` on the bundled Redis made every `helm upgrade`
  of an existing install fail, because Kubernetes owns the defaulted
  `rollingUpdate` and will not take Recreate over it. It is `maxSurge: 0`.
- Regenerating a query's API key answered without the key, so the dialog
  blanked its own field and offered `?api_key=undefined` URLs.
- A textbox widget posted without `visualization_id` was a 500. Absent means
  a textbox, as the docstring already said.
- Two tests left global state behind -- a MagicMock on `Alert.evaluate`, and
  alembic's `fileConfig` switching off every logger in the process. The
  second silenced `manage db upgrade` as well as the suite.

### CI

A tag cannot publish an image whose tests were never run: the build job reads
the Tests run for that commit and refuses otherwise. The image is started and
asked for `/ping` before it is pushed, every runner module is imported, and
the chart is rendered three ways on every push.

### Upgrading

**Four migrations.** `catalog_provenance`, `indexes_for_the_hot_paths`,
`pause_in_postgres` and `subscription_backoff`. The index migration creates
its indexes `CONCURRENTLY` inside an autocommit block, so it does not lock
the tables it is indexing -- but for the same reason it cannot be run inside
a surrounding transaction, and on a large install it takes as long as it
takes.

**Helm:** the bundled Redis changes its update strategy, and a second worker
appears for the periodic queues. Both apply cleanly over 0.7.6.
`--reset-then-reuse-values`, not `--reuse-values`, or the new values come
through empty.

**Compose:** `compose.prod.yaml` gains the periodic worker. Pin the image,
migrate, then start:

    # .env
    SQLDESK_IMAGE=ghcr.io/bot-netizen/sqldesk:0.7.7
    docker compose -f compose.prod.yaml pull
    docker compose -f compose.prod.yaml run --rm server manage db upgrade
    docker compose -f compose.prod.yaml up -d

## 0.7.6

**Streams read Avro and Protobuf, not only JSON.** A topic's message format is
chosen under How it reads, where it is analysed and enabled:

- **Automatic**, the default, needs nothing set per topic. JSON is read as it
  is; anything written through a **schema registry** -- Confluent's wire
  format, which Confluent, Redpanda, Karapace and Apicurio all speak -- is
  decoded by what the registry says it is: Avro, Protobuf or JSON Schema.
- **Avro** with an uploaded `.avsc`, and **Protobuf** with uploaded `.proto`
  files that may import each other and the `google/protobuf` types, for
  messages with no registry header.

The registry is set once on the Kafka data source: its URL, and a username and
password if it wants them (Confluent Cloud's API key and secret). Saving the
data source checks it answers. Uploads are checked the moment they are chosen,
so a `.proto` that does not compile says where, under the button.

Fields become columns DuckDB types properly -- timestamps as TIMESTAMP, 64-bit
integers as numbers, enums by name, nested messages as structs -- and every
field is a column whether a message set it or not. JSON still costs what it
did: it is never parsed on the way in. Avro and Protobuf are decoded after
sampling, at about 45,000 messages a second on one core.

Changing a topic's format starts its window again, including under a running
consumer. When nothing on a topic can be read, the stream's page and the
analysis say why.

Checked on minikube against Redpanda's own registry, with topics encoded by
`rpk` and plain Avro and Protobuf by their own libraries.
`examples/kafka-demo.yaml` now carries Avro and Protobuf topics, and exposes
the registry.

### Upgrading

**One migration**, adding three columns to `streams`. Every existing stream
reads as it did: its format is Automatic.

## 0.7.5

**One migration Job, not one per upgrade.** Helm removes the previous hook Job
of the same name before making the next, and the chart put the release
revision in the name -- so no two were the same and none was ever removed. A
minikube upgraded 84 times had 79 Jobs and their pods left behind. The name is
fixed now: the last migration stays, with its log, and nothing older does.
Proved by two upgrades in a row and by a first install.

The chart's restricted pod security from 0.7.4 is now tested: every container
drops its privileges and every pod has a seccomp profile, and each check fails
when its rule is broken.

**With Argo CD, make the Secret yourself.** The chart keeps its generated
secrets by reading them back from the cluster, which works under `helm
install` and `helm upgrade` but not under `helm template` -- which is how Argo
CD renders a chart. There every sync would make a new `secretKey` and leave
every data source's credentials unreadable. The production values file and the
deploying guide now give the command that makes the Secret once; proved by
rendering with `helm template` and applying twice into a restricted namespace,
the Secret unchanged after both. The guide's backup command also named the
Secret wrongly: it is `sqldesk-secrets`.

### Upgrading

**No migration.** The Jobs earlier versions left behind are not removed by the
upgrade; remove them once:

    kubectl get jobs -o name | grep -E '/sqldesk-migrate-[0-9]+$' | xargs kubectl delete

## 0.7.4

Hardening for a real cluster, found by putting the chart where minikube never
does and by reading 0.7.3 again with fresh eyes.

**The chart installs where Kubernetes enforces "restricted" pod security.** A
namespace labelled to enforce the restricted Pod Security Standard -- which
locked-down clusters commonly do -- rejected every SQLDesk pod at admission.
The pods already ran as a non-root user, but restricted also requires no
privilege escalation, every capability dropped, and a seccomp profile, and
none were set. All nine SQLDesk containers and the bundled Redis now comply;
proved by a fresh install into such a namespace with every add-on on. The
bundled Postgres deliberately does not: running it non-root from the start
makes its data directory group-writable, which Postgres refuses to start with
-- and it is the development database the chart already says to replace.

**`examples/values-production.yaml`**, installed as written to prove it: an
Ingress with TLS and an upload-sized body limit, a managed Postgres, two
replicas, add-ons off. The deploying guide has a section around it.

**Kafka over TLS with a certificate you give it.** A cluster on an internal
PKI, a self-signed one, or one that wants client certificates could not be
reached at all. A Kafka data source now takes a CA certificate, a client
certificate and key, the key's password, and a switch for the hostname check
-- handed to librdkafka as PEM text, so a long-lived consumer needs no
temporary files. Proved with real TLS handshakes: a private CA is trusted and
a wrong one refused, mutual TLS presents its certificate, and a name mismatch
is refused unless the check is off.

**Every pod on the uploads volume shares its node.** A ReadWriteOnce volume
mounts on one node. The workers were pinned to the server's node, but the
server was not pinned to itself -- so a second server replica could land on
another node and wait forever on a Multi-Attach error, and a rolling update
with one replica could deadlock: the new pod unable to mount the volume until
the old one let go, the old one kept until the new one was ready. The stream
worker mounted the volume with no affinity at all. A single-node minikube can
show none of this; a real cluster shows it on the first upgrade.

**A stream on a topic that is not there says so.** 0.7.3's consumer assigns
itself partitions; on a missing topic it assigned none and sat silent,
looking exactly like a quiet topic. It now stops with the reason on the
stream's page. Checked against a real broker, including that asking does not
create the topic.

**A verified dashboard cost a statement per widget.** The "changed since"
check walked the lazy widgets relationship -- 39 statements for fifteen
widgets where 18 would do. It now reads the widgets the page already loaded.

**`manage db current` works again.** Flask-Migrate 2.5.2 passed an argument
alembic 1.14 no longer takes; it is 2.7.0 now. Broken since before 0.7.

### Upgrading

**No migration.** Nothing to configure. The chart's pods gain security
settings that change nothing about how they run.

## 0.7.3

Four gaps closed in features 0.7 shipped, three of them asked for by somebody
using it, and three faults found on the way.

**SQLDesk stops appearing in lag monitoring.** Every stream joined a consumer
group, `sqldesk-stream-<id>`, as a live member that never committed -- which to
a lag monitor is a group with no position at all, and exactly what it exists to
alarm on. The default is now no group the broker can see. It cannot literally
be none, because librdkafka will not build a consumer without a `group.id`, so
one is set and never used: the consumer assigns itself every partition and
commits nothing. One consumer per topic was already guaranteed by a lock, so
the group never balanced anything. Existing streams take the default on
upgrade, so the alarms stop without anybody changing a setting.

Per topic, where it is analysed and enabled: an optional **consumer group
name**, for monitoring that ignores consumers by prefix; **save position**, off
by default and saying so in words, which commits after each flush and only
then; and **start from** latest, earliest, or where it left off -- a setting
rather than a prompt, because a stream starts when somebody opens a dashboard.

Found designing it: every consuming job, hand-overs included, sought to the end
when it started, so each hand-over dropped whatever arrived between two jobs.
Positions are now carried across a hand-over, so the start setting applies only
to a cold start -- which is also what stops "earliest" replaying the topic
every few minutes. Checked against a real broker: an unnamed consumer is never
in the broker's group list and never gets a member id; a named one does.

**The catalog can be searched, and told what to ignore.** The page is sent the
200 most used tables and the limit was on the server, so a table past it was
unreachable from the page rather than merely off it. A search now runs on the
server over every table, by name and description, and the page says "Showing
the 200 most used of 1,432" when that is what it is doing. A table can be
**hidden** -- off the page and out of what MCP offers a model, since hundreds
of Mimir metrics are noise to both; still queryable, and still kept hidden by
a re-harvest. Filters for tables with a description and without one. An empty
description shows the shape of a good one: what it is for, the grain, how it
is partitioned, what the key looks like.

Found on the way: the edit set the description from whatever request arrived,
so hiding a table would have wiped what somebody had written about it. It now
changes only what was sent.

**An administrator can curate the catalog over MCP.** `update_table` describes
or hides a table from whatever MCP client they already use -- the first MCP
tool that writes. It needs a personal API key from somebody with the catalog
permission; an OAuth token never reaches it, because those carry `mcp:read`,
and it is listed only to a caller who may use it. It will not replace a
description a person wrote unless told to, and what it writes is tagged "via
MCP" on the page and left alone by harvests.

**A dashboard can be verified.** With a required note on what was checked,
shown on a tap beside the title. Editing the SQL behind a chart, or adding or
removing a widget, turns the badge to "verified, then changed" -- a
verification that silently outlived what it vouched for would be worse than
none. Moving a widget does not count.

### Upgrading

Three migrations, each adding columns with defaults; all reversible. Nothing to
configure. **Streams change how they look to the broker on upgrade**: the
`sqldesk-stream-<id>` groups stop appearing, which is the point. A topic that
should be visible under a name needs one set on its page.

## 0.7.2

Nothing compressed a response, every driver was behind, and a DuckDB upgrade
uncovered a fault older than the upgrade.

**Nothing in SQLDesk compressed a response.** Not the app, not the chart, not
the ingress templates. A `/ping` asked with `Accept-Encoding: gzip` came back
with no `Content-Encoding` at all, which is how it survived: there was nothing
to notice. So a 20,000-row result sent its full **3,715,944 bytes**, and the
**6,747,167 bytes** of JavaScript and CSS behind a cold page load -- which
gzip to 1,630,082, a factor of 4.1 -- went out byte for byte.

Responses are compressed now, with codecs chosen from measurement: brotli q4
and gzip 6, both 8.8x. Level 9 is deliberately absent, costing five times the
CPU for ten percent more. Only text is compressed; a PNG from the renderer, an
.xlsx and a Parquet upload would each get bigger for the trouble.
`SQLDESK_COMPRESS_RESPONSES=false` turns it off.

**Every number and timestamp from DuckDB was declared a string.** `TYPES_MAP`
has always been keyed by DuckDB's own type names, and up to 1.3 the driver
reported DB-API ones instead -- `NUMBER`, `STRING`, `DATETIME`, `bool`. Of
twelve ordinary column types only five matched, and the seven that did not
included every numeric type and every timestamp. So every number and every
timestamp from a DuckDB source, and therefore from every uploaded CSV and
Parquet file, arrived typed as text. It was invisible because the browser
sniffs the type of any column declared `string` and recovers most of it.

1.5 reports `INTEGER`, `TIMESTAMP`, `BOOLEAN` and the rest, which the table
already knew, so the upgrade fixes it: eleven of twelve now map with nothing
but a `str()`, and the twelfth, `DECIMAL(10,2)`, is parameterised exactly like
Trino's and handled the same way. A test now asks DuckDB for a column of each
of seventeen types, so a rename fails loudly rather than quietly typing
everything as text.

The upgrade also broke the runner outright before that was fixed:
`cursor.description`'s type code became a `DuckDBPyType`, and `.upper()` on
one forwards to its child-type lookup rather than raising an ordinary
attribute error -- so the failure read *"Tried to get child type by the name
of 'upper'"*, which says nothing about the cause.

### Drivers

Eight upgrades, each checked rather than bumped:

| | from | to |
|---|---|---|
| `trino` | 0.330.0 | 0.340.0 |
| `duckdb` | 1.3.2 | 1.5.6 |
| `mysqlclient` | 2.1.1 | 2.3.0 |
| `pymongo` | 4.6.3 | 4.18.2 |
| `snowflake-connector-python` | 4.5.0 | 4.8.0 |
| `pyhive` | 0.6.1 | 0.7.0 |
| `impyla` | 0.22.0 | 0.24.0 |
| `psycopg2-binary` | 2.9.11 | 2.9.13 |

**DuckDB persists real database files** -- a stream window is one, and a
DuckDB data source points at one -- so the storage format was checked in both
directions: 1.5.6 reads and writes a file written by 1.3.2, and 1.3.2 reads
one written by 1.5.6. The upgrade and the rollback are both safe.

**MySQL's `ssl_mode` is what 0.7.1 fixed**, so 2.3.0 had to still take it as
its own connect argument: it does, and it still ignores an unknown key in the
`ssl` mapping without complaint, which is the behaviour that made the original
fault invisible.

**`pymongo` loses `[srv,tls]`**, which turns out never to have been real --
neither extra has existed since pymongo 3.x, so the pin has been asking for
nothing since the Redash days. SRV connection strings are unaffected;
dnspython is a hard dependency.

**`pandas`, `oracledb` and `pyathena` are deliberately held**, with the reason
written beside each pin. pandas 3 changes copy-on-write and the default string
dtype; oracledb is an eight-major-version jump; pyathena 3 renames its cursor
classes, and its `ArrowCursor` belongs with the columnar work rather than a
patch release.

### Added

**Trino can use the spooled protocol.** Under the standard protocol every row
of every result is paged through the coordinator's heap as JSON, which is
Trino's own ceiling on large results; spooling has the workers write segments
to object storage for the client to fetch directly, compressed with lz4 or
zstd. It is a field on the data source and off unless chosen, because it needs
a server that offers it -- Trino 466 and later, with spooling configured --
and there is no way to tell from here whether one does.

There is no ADBC driver for Trino, which is what prompted looking: it is not
on PyPI, and Trino does not speak Flight SQL natively either.

### Upgrading

Nothing to do beyond the image. **No migration**, no configuration change.

One thing to expect: a DuckDB column that was text may now be a number, a
boolean or a date, because it always was one and is finally declared as such.
Charts that were already working will keep working -- the browser had been
guessing the same answer -- but a column could change its alignment or its
formatting.

## 0.7.1

Five faults in the data source layer, four of them found by reading the
runners rather than from a report -- which is the point, because not one of
them raises anything an operator would ever see.

**Vertica has not been offered since we moved to Python 3.13.**
vertica-python 1.1.1 imports the standard library's `crypt`, removed by
PEP 594. `import vertica_python` raised, `enabled()` caught it as an
ImportError and returned False, and the type disappeared from the data source
list -- no log line, no failed request, nothing. `manage ds list_types` on a
0.7.0 install does not mention Vertica at all. Anybody who went looking for it
concluded we do not support it. The driver is now 1.4.0, which vendors its own
crypt; every numeric type code was checked against the new driver and there is
a test that fails if an upgrade renumbers them. While it was open: Vertica had
**no TLS option of any kind**, so every connection and every password crossed
the network in the clear with no way to say otherwise, and `read_timeout` was
being passed to a driver that no longer has the option.

**The MySQL SSL Mode dropdown decided nothing.** The value was filed into the
`ssl` mapping under the key `"preferred"` -- the value of a lookup table used
as its key -- and mysqlclient reads only `ca`, `capath`, `cert`, `key` and
`cipher` out of that mapping, ignoring the rest without complaint. So an
install that set Verify Identity verified nothing and the form reported that
it had. A security control that reports success is worse than one that is
missing, because nobody goes looking. The mode is now passed as its own
connect argument and translated into MySQL's spelling. **On RDS**, where we
ship Amazon's CA bundle and hand it to the driver, we were then asking for no
verification against it -- so the default applied and an unencrypted
connection was accepted if the server offered one. Use SSL now means
VERIFY_CA.

**Trino returned columns with no type.** The type map held bare names and
`cursor.description` carries the declared type: `varchar(255)`,
`decimal(10,2)`, and since precision became explicit, `timestamp(3)`, which
is the default. Every parameterised type missed the lookup, so an ordinary
table of varchars, decimals and timestamps produced columns typed `None` and
nothing downstream could format a date or align a number. A `decimal` was
also mapped to *integer*, so every price and rate arrived with its fractional
part treated as noise.

**Trino's error handler was the error.** It read
`db.args[0].get("failureInfo", {"message", None}).get("message")` -- a set
literal where a dict was meant, a comma where a colon belonged. With
`failureInfo` absent the default was a `set`, `.get` on a set raises
AttributeError, and the code whose only job was to report the failure threw
instead. It also never closed its connection, so a worker accumulated one HTTP
session to the coordinator per query it had run.

**A data source without a logo file drew a broken image.** A logo is a file
named after the type, and all ten places that draw one were a bare `<img>`;
a type without its file rendered the browser's broken-image glyph, silently,
because a 404 on an image is reported to nobody. Kafka shipped that way once.
They go through one component now, and a missing file degrades to a tile with
the type's initials.

### Added

**Grafana Mimir**, and a Prometheus runner that can carry a credential. The
Prometheus runner could authenticate exactly one way -- a TLS client
certificate -- because it extends `BaseQueryRunner` rather than
`BaseHTTPQueryRunner`, so anything behind a gateway, a token or basic auth
could not be added at all. It now takes a username and password, a bearer
token and free-form headers, which also unblocks Thanos, Cortex and
VictoriaMetrics. Mimir adds the `/prometheus` prefix for you either way you
spell the URL, requires a **Tenant ID** because Mimir refuses a request
without `X-Scope-OrgID` whenever auth is enabled, and tests its connection
against the query API rather than the root URL -- the inherited check passed
on any 200, so a gateway's welcome page counted as success.

**MariaDB** is in the list under its own name. The MySQL runner could always
talk to it, but only for somebody who already knew MariaDB speaks the MySQL
protocol. Existing connections keep the `mysql` type; nothing is migrated.

### Upgrading

Nothing to do beyond the image. **No migration**, no configuration change, no
default moved. Vertica, Mimir and MariaDB appear on their own once the new
image is running.

## 0.7.0

Two faults in alert attachments, both of which made a picture fail silently --
a failed render is meant to cost the picture and not the alert, which is right,
and is also what let these survive.

**Chromium could not resolve the address the renderer was given.** The chart
pointed it at the Service's short name, `http://sqldesk:5000`, which every
other client in the cluster resolves and the browser does not: Python in the
renderer's own container gets a 200 from that URL and Chromium fails it with
`ERR_NAME_NOT_RESOLVED`. **Every screenshot on Kubernetes timed out.** Both
ends take the fully qualified name from one helper now -- the worker that
builds the URL, and the renderer that refuses anything which is not the SQLDesk
it serves.

**A render pass could fetch a query but not the query's result.** The result
endpoint checks access to the *data source*, and a pass knew only about the
object it names and the queries drawn on a named dashboard. So a query
attachment fetched the query, was refused its stored result, and the page sat
loading until the renderer gave up: **every query attachment ever added to an
alert was blank.** Dashboards were unaffected, because the public dashboard
handler serves each widget's data itself.

Verified end to end on a cluster this time: an alert fired with a dashboard and
a query attached arrives with both pictures inline.

Nothing else changed since 0.7.0-rc.1.

## 0.7.0-rc.1

Kafka topics you can query, with the same editor, the same visualizations and
the same dashboards as everything else -- and nothing new switched on for
anybody who does not ask for it.

**A cluster is a data source; its topics are its tables.** A stream query is a
*query*: written in the query editor, saved like any other, charted like any
other, put on a dashboard like any other. What differs is that Execute says
**Start streaming** and **no result is ever stored** -- a window is what a
consumer saw while somebody was watching, and writing it down would be making a
copy of the one thing whose point is that it is current. A topic is consumed
only while somebody is watching it, and stops about a minute after the last
person looks away.

**Analyse a topic before enabling it.** It reads the last few hundred messages
and says what the columns are, how many could not be parsed, how fast they
arrive, how much history that buys, and whether it will be sampled. None of
that can be guessed from a topic's name, and finding out an hour later is the
bad way. Each topic's row budget and events-per-second ceiling are set per
topic; over the ceiling, events are kept one in N by a hash of the message key,
so per-key counts still scale back up honestly -- and anything drawn from a
sampled stream says so.

**A slot is a topic, not a viewer.** Five people watching `orders` share one
consumer and one window and take one slot between them, which makes a team
round one dashboard during an incident nearly free. When there is no room, the
editor says so beside the button that will not start.

**Streaming is a kind of query, not a section of the application.** There is no
Kafka in the navigation: streaming queries are a half of **Queries**, streaming
dashboards a half of **Dashboards**, and the two halves never overlap, so
nothing is filed in two places. Which topics may be queried is a tab beside
Data Sources, because it configures a connection. A dashboard declares which
kind it is when you make it, carries a **streaming** chip when it is open, and
shows a band that turns green while its topics are actually being consumed.
`Live` keeps its old meaning throughout: refreshing right now, which an
ordinary dashboard can also be.

**Dashboard folders, with a stated meaning.** A folder says what belongs in it,
which is the thing a label never did. A locked folder is an administrator's to
change and read-only for everyone else, including the dashboard's author. A
folder holds both kinds of dashboard on purpose -- it is a place, not a type.

**Dashboards by email, on a schedule.** A PNG inline and a one-page PDF, or a
link for people who should sign in. Shares to Slack as well.

**OAuth 2.1 for MCP.** Discovery, PKCE, refresh with rotation, revocation and
dynamic client registration, so a client can connect without anybody pasting a
key. *Client ID Metadata Documents are not implemented.*

**Permissions an administrator hands to a group.** Streams, the catalog, live
dashboards, keeping uploads, MCP and sending dashboards are each granted rather
than implied by being an administrator -- and a permission the install does not
offer is not offered to anybody, instead of leading somebody to a page that
never fills.

**An admin section that answers the question you arrive with.** Overview,
System Status, RQ Status, Storage Status, Running Queries, Streaming Queries,
Outdated Queries and MCP. Where the headroom is going, who has been running
what, why a quiet stream is quiet, and what to clean up now rather than at its
next slot.

**Uploads expire on a clock people can see**, and stop, if they may.

**Nothing heavy is on by default.** Streams, MCP, uploads and the screenshot
renderer are each off until a chart value or an environment variable asks for
them, so an install pays for what it uses and the parts can be scaled apart.

**Half the initial download**: 931 KB gzipped to 525 KB, held there by a CI
budget. One spinner, drawn in CSS instead of typed from an icon font.

## 0.6.0

A tool server over your warehouse, a catalog built from the queries people
have already written, and an audit of everything it was asked.

**MCP.** One endpoint, JSON-RPC over streamable HTTP, authenticated with the
API key on your profile page. Every call runs as that user and sees only the
data sources that user can read; there is no service account and no way to
configure one, because a tool server with more access than its user is a way
to launder permissions. Eight tools, in the order they are meant to be used:
`find_queries` and `find_dashboards` to look for work that already exists,
`find_context`, `expand_table` and `list_data_sources` to understand the data,
`check_sql` for the shape and `explain_query` for the cost, then `run_query` --
at most 1000 rows, the editor's own ceiling reused rather than invented, run on
a worker like any other query, so it appears in Admin under the name of
whoever's key it was and can be cancelled there. Every request leaves an audit
row, including the refused ones, and never the question somebody put to their
client nor the SQL that came back.

**MCP gives no more than the editor gives, and only reads.** `run_query` and
`explain_query` check what the editor checks, paused sources included, and
accept one statement that reads -- `SELECT`, `WITH`, `SHOW`, `DESCRIBE` --
refusing a write anywhere in it, a `DELETE` inside a `WITH` and `SELECT ...
INTO` included. That stops a model doing damage by accident; the database
account's grants are still what stop it on purpose, so give each data source a
read-only user. One request waits at most ten seconds less than gunicorn's
timeout, across all its calls.

**A catalog, built from what you already have.** You have no data hub and most
installs never will. But the warehouse states its own structure, several
engines carry `COMMENT ON` text nobody was reading, and every dashboard is
built on SQL somebody wrote and saved. Harvesting reads all three: what exists,
what it is called, which tables anyone uses, which columns anyone selects,
which joins anyone writes. It learns only from queries that have *run* in the
last week -- measured by when a query last ran rather than when it was last
edited, because a dashboard refreshed every morning and untouched for a year is
the most important thing in the warehouse. It runs on a schedule, and from
buttons on Admin -> Catalog for a source that has nothing in it yet.

**Measures are proposed, never assumed.** `SUM(amount) AS gross_revenue` in a
saved query is a person naming a metric, and the alias they chose becomes its
name. Admin -> Catalog shows each proposal with how many distinct queries
define it that way, and it reaches a model only once somebody agrees it -- with
a Deny beside Agree, because a proposal nobody can reject comes back every
night until the list stops being read. Aggregates across a join and arithmetic
around an aggregate are refused rather than guessed: a metric definition that
is merely plausible is worse than none.

**The semantic layer lives in git.** `manage ai export` writes it as
cube-shaped YAML, one file per table, into a directory you can commit from;
`manage ai import` reads it back on deploy. There is a Download button too,
because the person writing the descriptions is often not the person with access
to a container. SQLDesk never speaks to git itself, and importing never creates
anything the warehouse has not stated, nor lets a file redefine what a measure
computes.

**Core and add-ons.** The core is the server, worker, scheduler, Postgres and
Redis. MCP & Catalog and Rendering are add-ons -- compose profiles and chart
values -- off until asked for, and the published image is the same size either
way. A Helm chart for Kubernetes, with NodePort for minikube.

**File uploads are confined to their own folder.** The DuckDB behind file
uploads let SQL read any file the worker could -- another organization's
uploads, `/etc/passwd` -- write over the application, and install extensions.
Each upload source's SQL now reads its own uploads and nothing else, with the
setting locked so SQL cannot switch it back.

**Dashboard export is a one-page report.** Past twelve widgets or one page
tall, Export says so straight away. What fits exports in under a second.

**A panel shows its chart's description**, not its query's, as text under the
title rather than an "i" mark nobody on a phone or a wall screen could read.

**A security review of everything reachable from outside** -- five passes over
authentication, the REST API, the query runners, MCP and the browser. Most of
what it found needed a signed-in account or a foothold on the cluster network;
none of it was reachable anonymously from the internet. The details are under
0.6.0-rc.4 below.

**Removed: the model-provider layer.** SQLDesk calls no model; MCP serves tools
to the client's. `manage ai configure/status/test/disable/forget` are gone with
it.

**Twelve guide pages** covering concepts, architecture, connectors, queries,
visualizations, dashboards, alerts, MCP, administration and deploying, with the
in-app help links pointing into them.

## 0.6.0-rc.4

A security review of everything reachable from outside: five passes over
authentication, the REST API, the query runners, MCP, and the browser. Most
of what follows needed a signed-in account or a foothold on the cluster
network; none of it was reachable anonymously from the internet.

**Read this before upgrading.** Invite, reset and verification links sent
before this release stop working -- send them again. The bundled Redis in
the Helm chart gains a password, so it restarts once during the upgrade. A
query's API key, and a dashboard's public link, are now shown only to the
people who may regenerate or revoke them.

**One link, one purpose, one use.** Invite, reset and verification links
were the same signed token, so an invite already accepted -- which `/invite`
refused -- still worked as a password reset for a week, and a reset link
stayed valid after it had been used. Each kind of link is now separate,
carries a fingerprint of the password it was issued for, and dies the moment
a password is set. Disabled accounts are refused, and the link no longer
reaches the log.

**Nobody reaches past what they can see.** An alert could be pointed at any
query by id, and then mailed that query's rows. A query's owner and
organization came from the client, and its stored result could be any result
in the organization -- which its dropdown then served. A view-only owner, or
anyone granted editing on a query alone, could rewrite its SQL through the
API and run it; the editor never allowed that. Dropdown queries were checked
as a group, so one readable query vouched for a locked one. Forking a
dashboard copied panels the copier could not read into a dashboard they
owned and could share. Any member could archive any dashboard. A dashboard's
public link handed out the SQL, author and API key of every query on it.
Public links kept working after an organization switched them off, and
worked in any organization.

**MCP refuses writes on every engine.** The read-only guard decided by the
runner's Python class, so Athena, Presto, Cassandra and Couchbase were
waved through unparsed and a `DROP TABLE` ran. It decides by the source's
language now, and reads the statement's tokens before parsing it -- which
also stops SQL Server's `SELECT 1 DELETE FROM t`, where no semicolon is
needed and both statements run, and MySQL's `SELECT ... INTO OUTFILE`,
which writes a file on the database host. A language the guard cannot read
is refused rather than assumed harmless. A client could also switch off its
own audit trail with an over-long session header, and a notification was
recorded as a tool that ran.

**A query result's text stays text.** Values from a query reached the page as
markup in the map's default popup and in every chart's tooltip. A link or
image column built from a cell holding `javascript:` made a link that ran it.
A dashboard textbox could carry a form: "Session expired, sign in", posting
what anyone typed to another site, on SQLDesk's own address and visible to
anonymous viewers of a public dashboard. Forms may now only post to SQLDesk,
nothing can move the page's base, and cookies carry `SameSite`. They are also
marked `Secure` whenever `SQLDESK_HOST` is `https` -- including TLS
terminated at a proxy, where the session had been travelling in the clear
over any plain link to the same host.

**The databases are not the cluster's.** The chart's Redis had no password
and no network policy, and anything that can put work on a queue can run it
on a worker. It takes a generated password now, and a NetworkPolicy admits
only this release's own pods to Postgres, Redis and the renderer. The
renderer would fetch any page for anyone who could reach it; it renders
SQLDesk's own address only, for a caller holding a token. Compose publishes
its port on the machine itself unless `SQLDESK_BIND` says otherwise, and
tells SQLDesk how many proxies stand in front of it, which decides whether
the login throttle can be side-stepped.

**Two fixes worth calling out on their own.** Refreshing a data source's
schema has been broken since 0.5.0: the job carried no owner, so the page
that polls it was answered "unknown job" and the schema never appeared.
And `create_app` read Redis at startup for the "new version" badge, so an
unreachable Redis stopped the server, every `manage.py` command, and the
database migration -- a migration that has nothing to do with Redis.

Also: date parameters, which a view-only user may set because they are
"safe", accepted `2020-01-01' --` and truncated the query's own conditions.
A crafted client event broke the admin events page for good. Embedded
dashboards were never actually frameable, because the policy that allows it
was appended after the one that forbids it.

## 0.6.0-rc.3

Fixes found testing rc.2.

**Harvest from the Catalog page.** Admins no longer need `manage ai harvest`
or the schedule. **Harvest new data sources** fills the catalog for sources
that have nothing in it yet, without re-reading every other one: what a data
source added this morning needs. A new **Data sources** tab shows each
source's tables, when it was last harvested and whether a harvest is waiting
or running, with a Harvest button per source. The scheduled harvest and the
buttons use the same queue entry per source, so a harvest already waiting is
never queued twice.

**A panel shows its chart's description, not its query's.** The chart's
description is written for the chart, so it now sits under the panel's title
as text, at most two lines, with the rest on hover when it is cut. Before, it
was an "i" mark nobody on a phone, a wall screen or an exported picture could
read. The query's description, written mostly for MCP, is no longer shown on
panels.

**MCP reads charts.** `find_queries` and `find_dashboards` search charts'
names and descriptions, and list each chart in one line: its kind, which
columns it plots, its description, and on a dashboard the query behind it.
A chart on a data source the user cannot read is left out, and no longer
makes its dashboard match a search either.

**"Too big to export" is a dialog.** A dashboard past the one-page limit
says so where you are looking, instead of a spinner and a notice in the
corner.

**The help "?" opens the docs in a new tab** instead of squeezing the whole
site into a side drawer.

**Docs.** Deploying has a section on moving a Docker Compose install to
minikube. Blog posts are Markdown files in `blog/`, built when the site is
published, and the site now publishes itself from release branches.

**Upgrading from rc.2.** Nothing in the database or the chart's settings
changed, so this is a new image and nothing else. On Kubernetes, check out
the `v0.6.0-rc.3` tag and `helm upgrade` with the same values as before; the
migration job runs and finds nothing to do. With Compose, set
`SQLDESK_IMAGE=ghcr.io/bot-netizen/sqldesk:0.6.0-rc.3`, `pull`, then
`up -d`.

## 0.6.0-rc.2

The second release candidate: an audit of rc.1 before anyone depends on it.
Most of what changed is things rc.1 got wrong.

**MCP gives no more than the editor gives.** In rc.1 a user in a view-only
group could run any SQL through `/mcp` that the editor refuses them, and a
user without the `execute_query` permission could run SQL at all; `run_query`
and `explain_query` now check what the editor checks, paused sources
included. With no data source named, `find_context` and `expand_table`
searched the whole organization's catalog, and `find_dashboards` listed every
dashboard in it; both are now limited to what the user can see. And
`explain_query` put `EXPLAIN` in front of whatever it was given, so
`ANALYZE DELETE FROM t` deleted.

**MCP only reads.** `run_query` and `explain_query` accept one statement that
reads -- `SELECT`, `WITH`, `SHOW`, `DESCRIBE` -- and refuse a write anywhere in
it, a `DELETE` inside a `WITH` and `SELECT ... INTO` included. This stops a
model doing damage by accident; the database account's grants are still what
stop it on purpose, so give each data source a read-only user.

**MCP keeps within the web server's time.** One request waits at most ten
seconds less than gunicorn's timeout, across all its calls, rather than 120
seconds a call against a 60-second timeout. Batches hold at most ten
messages, SQL at most 100,000 characters. `/mcp` also worked only with CSRF
checks off -- the development compose file turns them on -- and is now exempt,
since an API key is not a session.

**File uploads are confined to their own folder.** The DuckDB behind file
uploads let SQL read any file the worker could -- another organization's
uploads, `/etc/passwd` -- write over the application, and install extensions.
Each upload source's SQL now reads its own uploads and nothing else, with the
setting locked so SQL cannot switch it back.

**Dashboard export is a one-page report.** Past twelve widgets or one page
tall, Export says "Too big to export" straight away. What fits exports in
under a second: the capture copies the styles that decide how a widget looks
rather than all 560, and draws the widgets at once. Export of rc.1 failed
outright on any dashboard with a map, on any dashboard of real size, and on
the sankey.

**Core and add-ons.** The core is the server, worker, scheduler, Postgres and
Redis. MCP & Catalog and Rendering (pictures in alert emails) are add-ons:
compose profiles `mcp` and `rendering`, and `mcp.enabled` and
`rendering.enabled` in the chart. The renderer is published as
`ghcr.io/bot-netizen/sqldesk-screenshots`, sends the API key only to SQLDesk,
and no longer runs as root.

**Removed: the model-provider layer.** SQLDesk calls no model; MCP serves
tools to the client's. `manage ai configure/status/test/disable/forget`,
`/api/ai/status`, `/api/ai/test`, `/api/queries/optimize`, the
`SQLDESK_AI_PROVIDER` family and the chart's `ai.*` values are gone, and a
migration drops the `ai_providers` table. `SQLDESK_FEATURE_AI` stays: it is
the MCP switch.

**Also fixed.**
- The Helm chart had no volume for uploads, so an upload succeeded and every
  query on it failed. It has one now, shared by the server and every worker.
- A worker being stopped was killed ten seconds in, mid-query, whatever the
  grace period said. It now finishes the query, for up to five minutes.
- The chart's first-run note ran `users create_root` without a password, which
  makes an account nobody can sign in to. It points at the setup page.
- A harvest that got an empty schema -- a failed read, usually -- deleted the
  catalog and the descriptions people had written. It now keeps them.
- `manage ai import` matched tables by name across every data source, so
  staging's description could land on production's table. The folder a file
  is in now says which source it is about. Export no longer reads the join
  list once per table.
- The MCP audit is pruned after 90 days (`SQLDESK_MCP_AUDIT_RETENTION_DAYS`),
  and a script trying keys can no longer fill it: refusals past 60 a minute
  from one address are still refused, just not each written down.
- Every in-app help drawer was blank: the content security policy lost its
  `frame-src` for the docs site in the rename.
- The compose file's default image was still 0.5.0.

**Upgrading from rc.1.** Run `manage db upgrade`: it adds nothing and drops
`ai_providers`. If you set `ai.enabled` on the chart, set `mcp.enabled`
instead; the chart now refuses to render with `ai.*` set rather than silently
ignoring it. Upgrade the chart with `--reset-then-reuse-values`, not
`--reuse-values`: the latter keeps rc.1's defaults, which have no `uploads`
or `rendering`. With Compose, move `SQLDESK_FEATURE_AI` into `.env` if it is not
there, and add `COMPOSE_PROFILES=mcp` for MCP's own worker.

**Upgrading from 0.5.** Set `SQLDESK_IMAGE`, `pull`, `run --rm server manage db
upgrade`, then `up -d`. MCP stays off until `SQLDESK_FEATURE_AI=true`.

## 0.6.0-rc.1

SQLDesk answers questions about your warehouse over the Model Context
Protocol, and learns what to say from the queries people have already written.

**MCP.** One endpoint, JSON-RPC over streamable HTTP, authenticated with a
SQLDesk API key -- the one on your profile page. Every call runs as that user
and sees only the data sources that user can read; there is no service account
and no way to configure one, because a tool server with more access than its
user is a way to launder permissions. Eight tools, in the order they are meant
to be used: `find_queries` and `find_dashboards` to look for work that already
exists, `find_context`, `expand_table` and `list_data_sources` to understand
the data, `check_sql` for the shape and `explain_query` for the cost, then
`run_query`, which returns at most 1000 rows -- the editor's own ceiling,
reused rather than invented -- and runs on a worker like any other query, so
it appears in Admin under the name of whoever's key it was and can be
cancelled there. Every request leaves an audit row, including the refused
ones. The handshake negotiates the protocol version rather than announcing
its own regardless.

**A catalog, built from what you already have.** You have no data hub, and
most installs never will. But the warehouse states its own structure, several
engines carry `COMMENT ON` text nobody was reading, and every dashboard is
built on SQL somebody wrote and saved. Harvesting reads all three: what exists,
what it is called, which tables anyone actually uses, which columns anyone
selects, which joins anyone writes. It runs on a schedule now rather than
waiting for somebody to remember a command, and learns only from queries that
have *run* in the last week -- measured by when a query last ran rather than
when it was last edited, because a dashboard refreshed every morning and
untouched for a year is the most important thing in the warehouse.

**Measures are proposed, never assumed.** `SUM(amount) AS gross_revenue` in a
saved query is a person naming a metric, and the alias they chose becomes its
name. Admin -> Catalog shows each proposal with how many distinct queries
define it that way, and it reaches a model only once somebody agrees it --
with a Deny beside Agree, because a proposal nobody can reject comes back
every night until the list stops being read. Aggregates across a join and
arithmetic around an aggregate are refused rather than guessed: a metric
definition that is merely plausible is worse than none.

**The semantic layer lives in git.** `manage ai export` writes it as
cube-shaped YAML, one file per table, into a directory you can commit from;
`manage ai import` reads it back on deploy. There is also a Download button,
because the person writing the descriptions is often not the person with
access to a container. SQLDesk never speaks to git itself -- no deploy key, no
conflict handling -- and importing never creates anything the warehouse has
not stated, nor lets a file redefine what a measure computes.

**Documentation.** Twelve guide pages covering concepts, architecture,
connectors, queries, visualizations, dashboards, alerts, MCP, administration
and deploying, with the in-app help links pointing into them. A Helm chart for
Kubernetes, with NodePort for minikube.

## 0.5.0

A dashboard that costs less to look at, and more room on it to say things.

**Dashboards stopped doing the same work several times.** A query behind five
widgets was fetched and parsed five times; now one request serves all of them,
keyed on the query, its parameter values and the auto limit, so widgets share
a result only when they are genuinely asking for the same thing. The server
side closed the matching gap: the query lock now covers *writing* the result,
not just running it. A dashboard loads its widgets in one call instead of
walking them one at a time, an index was added for the lookup `get_latest`
actually does, and a widget that is off screen waits its turn before drawing.
Live dashboards stopped retrying a failing query every ten seconds.

**The chrome gave the charts their space back.** A widget's header carries one
name -- the visualization's, not the query's repeated after it -- in 44px
instead of 47, and the row under it 36. The top of a chart no longer reserves
room for a title it does not draw, Y labels thin out only when they would
crowd, and the grid moved to twenty-four columns and 25px rows so a widget can
take a third of the width. Filters left their full-width band: on a dashboard
they are one button in the header with a count, and a widget's own filter sits
on its title's row. Editing the layout puts both back in a row, because that
is where they are dragged into order.

**Textboxes became somewhere to write.** The markdown library was from 2013
and refused tables, fenced code, task lists, strikethrough, bare URLs and raw
HTML; all of those work now, sanitised by DOMPurify, with a type scale that
does not render a heading at 36px. A textbox can turn its tile off, so a
section heading divides a page instead of sitting on it in a white card, and
it can be aligned left, centre or right. The editor has Write and Preview
tabs, and the preview carries the style and alignment chosen underneath it.

**Eight more chart types** -- the whole of the roadmap's second tier -- drawn
by ECharts, with a matrix test that puts every visualization through every
option it offers. A reading tile for the gauge, a visualization can say what
it is of, and `numeral` was retired for one formatter that respects the
organization's own separators.

**An Admin section**: what is running, who is running it, and what is about to
run out -- with the ability to cancel a query and to run the cleanup job now.
A running query is no longer everyone's to cancel, which it was.

**Alerts can carry a picture.** Up to five dashboards or queries render into
the email, from a headless browser in its own optional container -- the
published image does not grow by a byte, and the feature is off unless
`SQLDESK_SCREENSHOT_URL` is set.

**A dashboard for a wall**: `/wall/dashboards/<token>`, refreshed by the
server once for everyone looking.

Dashboards are saved when you say so -- dragging a widget changes nothing
until Done Editing. Sorting and searching arrived on the list pages. 1,144
lines nothing reached were deleted, and 336 type suppressions went with two
declaration fixes.

## 0.5.0-rc.1

The release candidate for 0.5, and what 0.5.0 is apart from one thing.

**Dashboards built before 0.5 were going to come out shrunken.** The grid went
from twelve columns and 50px rows to twenty-four and 25px, and every number
the *frontend* refers to doubled with it -- but the numbers already in the
database did not. A widget saved six columns wide was half a screen and would
have become a quarter of one. 0.5.0 adds the migration that doubles them,
which upstream shipped when they went from six columns to twelve and which
this change had been missing.

If you ran rc.1, its data is already on the new grid: stamp past
`c9f1a67b3d84` rather than letting it run.

## 0.4.0

Dashboards you watch rather than read.

A dashboard can be made **live**: the server refreshes it every 30 seconds to
5 minutes, once for everyone looking, and only while somebody has it open. The
visualizations that go on a wall came with it -- a gauge, a stat with a
sparkline and a target, progress and bullet bars, a status grid, table cells
that colour and carry data bars, reference lines and bands, and a rolling
window so a live chart slides instead of rescaling. Charts are drawn by Apache
ECharts now rather than Plotly, which is what made the animation between one
result and the next possible, and cut the production JavaScript from 9.6 MB to
4.3 MB.

`latest` and `0.4` point here. Published as
`ghcr.io/bot-netizen/sqldesk:0.4.0`.

The three release candidates below carry the detail of what changed and why;
this release is rc.3 as rebuilt on 19 September, with no further changes.

### Upgrading

**From 0.3.2:**

- **Run `manage db upgrade`.** 0.4 adds a `live` column to `dashboards`:

  ```bash
  docker compose -f compose.prod.yaml run --rm server manage db upgrade
  ```

- Restart the scheduler as well as the server and worker (`up -d` does all
  three). Live dashboards are refreshed by a periodic job that a scheduler
  running the old image never starts.
- **Dashboard auto-refresh now starts at ten minutes.** The 1 and 5 minute
  choices are gone, and a link carrying `?refresh=60` refreshes every ten
  instead. Anything that needs to move faster is what live mode is for.
  `SQLDESK_DASHBOARD_REFRESH_INTERVALS` still sets the menu; values under ten
  minutes are ignored.
- **Nobody can turn live mode on until an admin grants it.** Open a group and
  tick *Members can make dashboards live*. Admins always can.
- Saved charts keep their appearance. A chart saved as `custom` -- which held
  JavaScript written against the Plotly API -- is drawn as a column chart,
  because there is no longer anything to run that code.

**From any 0.4 release candidate:** pull and `up -d`. No migration.

**Going back to 0.3.2:** `manage db downgrade a8e1d0c4b726` while still on the
0.4 image, then switch the image back.

## 0.4.0-rc.3

The third release candidate for 0.4, and the one to try: rc.1 and rc.2
looked right but did not refresh. Published as
`ghcr.io/bot-netizen/sqldesk:0.4.0-rc.3` and marked as a pre-release;
`latest` stays on 0.3.2.

### Rebuilt, 19 September 2026

The rc.3 tag and image were moved rather than a fourth candidate cut, so an
instance that pulls `0.4.0-rc.3` now gets everything below as well. Pull
again and `up -d`; still no migration.

- **A table's data bar collapsed after the first refresh.** The bar is sized
  against its cell, and it was being wrapped in the highlight that marks a
  changed value -- which shrinks to fit the number. From the first change
  onwards the bar measured the digits rather than the column, leaving a
  sliver behind the number. It looked right until then, because the highlight
  only appears once something has changed.
- **A live dashboard retried a failing query every ten seconds.** A refresh
  that works leaves a result behind and the next one waits out the interval;
  a refresh that fails leaves nothing, so the check found nothing on every
  tick of the ten-second scheduler -- about thirty times the intended rate on
  a five-minute dashboard, against a data source already in trouble. Live now
  remembers that it asked, for as long as a result would have stayed fresh.
  That also closed the one way a viewer could make the server run something
  repeatedly: leaving a tab and coming back. Live refreshes moved to the
  scheduled queue, so a wall screen no longer competes with queries somebody
  is waiting on.
- **A counter counting rows against a target took the widget down** when the
  result was empty. It shows no target now, the same as a counter with no
  target column.
- **Dashboards are read in one go.** Showing one walked every widget
  separately -- its visualization, query, author, data source and groups --
  and re-read the viewer's permissions per widget. On a real dashboard that
  was 30 statements to serialize and 34 for every live viewer's check-in,
  four times a minute each; it is now 4 and 8, and serializing no longer
  grows with the number of widgets.
- **Large results are taken in faster.** The test for "is this string a
  date?" ran a full date parse on every string in every cell before the
  cheap check that rules most of them out.
- Internal tidying that changes nothing you can see: two type declarations
  fixed, which removed 336 suppressions across the visualization editors;
  1,144 lines nothing reached deleted; `moment` and `lodash` declared as the
  dependencies they always were.

### Upgrading

- From rc.1 or rc.2: pull and `up -d`. No migration.
- From 0.3.2: as before -- run `manage db upgrade`.

### Fixed

- **No dashboard refresh showed anything new.** Since rc.1, Refresh, the
  auto-refresh timer and live dashboards all quietly reused the result the
  page already had. The browser's query code reuses a known result whenever
  the caller says how old a result it will accept, and rc.1 started saying
  so everywhere: a minute for Refresh, half an interval for auto-refresh,
  "any" for live. Refresh then announced "Already up to date" about a result
  an hour old, and a live dashboard sat on "refreshing…" while the server
  made a new result every 30 seconds. A known result is now reused only when
  no age is given -- a page loading; every other refresh asks the server.
- **A live dashboard never drew the results it fetched.** The grid re-renders
  a widget only when certain things about it change, and a live reload
  changed none of them, so new data arrived and stayed off screen until the
  page was reloaded.
- **Line, area and scatter charts over time were drawn on a number line.**
  An x axis left on automatic asked "are these numbers?" before "are these
  dates?", and a timestamp is also a number -- its epoch milliseconds -- so
  every time series was squeezed against the right-hand edge of an axis
  running from zero. Bars escaped it, being categorical. Dates are now
  checked first, including dates that arrive as text.
- **Time axes were labelled "1789852380000".** They are labelled with times.
- **Legend placement did nothing.** The editor has always offered Right, and
  always drew the legend below. Right now runs it down the side, with the
  plot giving up the width the names need and pies moving over. Charts saved
  with the default get their legend on the right.
- **The home page checklist never ticked off.** It read counts fetched once,
  when the app opened, so a data source or dashboard made since still showed
  as a step to do until the page was reloaded.
- **Widget headers said everything twice** when a visualization was named
  after its query ("Requests per second - Requests per second").
- **Gauge ticks carried the reading's decimals**: "20.0 40.0 60.0" round a
  0-100 dial.

### Changed

- **Refresh always runs the queries**, on the dashboard and on each widget.
  The one-minute reuse rc.1 added, and its "Already up to date" notice, are
  gone: pressing Refresh means run it now.
- **Live widgets say what is coming**: "next in 18s", "refreshing…" while the
  new result is on its way, or "updated 2m ago" while paused -- one of them,
  never two. The countdown runs on the server's clock.
- **Coming back to a live dashboard catches up at once.** The first viewer to
  arrive at a dashboard nobody was watching has the server refresh what is
  stale there and then, and the tab checks in every few seconds until the new
  results are on screen, instead of showing old numbers for up to 25 seconds.
- **Visualizations move at a pace you can see.** A dashboard opening grows
  from nothing over a second -- bars rising, gauges sweeping up, Stat numbers
  counting from zero -- and new data moves from the old values to the new
  over a second. They were 300 and 450 milliseconds, over before anyone
  looked up.
- **Hovering a chart says which x you are on**: labelled on the axis under
  the pointer, and as a heading on the tooltip.

### Development

- The image builds in about four minutes instead of 35. The arm64 image was
  being built under emulation on an amd64 runner; each platform now builds
  on a machine of its own architecture, and the frontend -- the same
  JavaScript for both -- is built once.

## 0.4.0-rc.2

The second release candidate for 0.4: what testing rc.1 found
([milestone](https://github.com/bot-netizen/sqldesk/milestone/1)). Like
rc.1, it is published as `ghcr.io/bot-netizen/sqldesk:0.4.0-rc.2` and marked
as a pre-release; `latest` stays on 0.3.2.

### Upgrading

- From rc.1: pull and `up -d`. No migration.
- From 0.3.2: as for rc.1 -- run `manage db upgrade`.
- The scheduler logs "Removing … from schedule" and "Scheduling …" for each
  periodic job the first time it starts. That is the jobs being re-registered
  with records that no longer expire, and happens once.

### Fixed

- **Live dashboards stopped refreshing after the computer slept**
  ([#1](https://github.com/bot-netizen/sqldesk/issues/1)), and so did
  scheduled query refreshes, result cleanup and lock cleanup. Each periodic
  job keeps a record in Redis, and after every run that record expired after
  a set time -- 60 seconds for live dashboards, 10 minutes for scheduled
  queries. A laptop asleep or a Docker VM paused for longer came back to find
  the record gone, and the scheduler then dropped the job for good; nothing
  put it back until the scheduler was restarted. Periodic jobs now keep their
  record, and the scheduler checks every 30 seconds that each one is still
  scheduled, puts back any that are not and logs a warning when it has to --
  which also brings them back after a Redis restart. The weakness came from
  Redash, whose scheduled-query job has the same 10-minute record.

### Changed

- **A live widget says when it refreshes next** -- "next in 18s", then
  "refreshing…" while the new result is on its way. Paused, it says how old
  the result is instead ("updated 2m ago"). One or the other, never both. The
  countdown runs on the server's clock, so a browser that is a few minutes out
  still counts right.
- **Coming back to a live dashboard catches up at once.** The first viewer to
  arrive at a dashboard nobody was watching -- usually someone returning to a
  hidden tab -- has the server refresh whatever is stale on the spot, and the
  tab checks in every 3 seconds until the new results are on screen, instead
  of showing old numbers for up to 25 seconds. Going live, choosing a new
  interval and Resume do the same.
- **Refresh says when there was nothing to do.** On an ordinary dashboard,
  Refresh reuses anything under a minute old; when that brings back exactly
  the results already shown, it now says "Already up to date" instead of
  looking like a button that did nothing.

## 0.4.0-rc.1

**A release candidate, for testing.** It is tagged and published as
`ghcr.io/bot-netizen/sqldesk:0.4.0-rc.1`, but `latest` and `0.4` still point
at 0.3.2, and it is marked as a pre-release on GitHub. Try it on a copy of your
data before trusting it with the real thing.

This is the first part of the visualization roadmap
([sqldesk site → Roadmap](https://bot-netizen.github.io/sqldesk/roadmap.html)):
charts for dashboards that are watched rather than read, and a live mode for
the dashboards on the wall.

### Upgrading

- **Run `manage db upgrade`.** This release adds a `live` column to
  `dashboards`:

  ```bash
  docker compose -f compose.prod.yaml run --rm server manage db upgrade
  ```

- Restart the scheduler along with the server and worker (`up -d` does all
  three). Live dashboards are refreshed by a new periodic job, and a scheduler
  still running the old image never starts it.
- **Dashboard auto-refresh now starts at ten minutes.** The 1 and 5 minute
  choices are gone, and a link carrying `?refresh=60` or `?refresh=300`
  refreshes every ten. Anything that genuinely needs to move faster than that
  is what live mode is for. `SQLDESK_DASHBOARD_REFRESH_INTERVALS` still sets
  the menu, and values under ten minutes are ignored.
- Nobody can turn live mode on until an admin grants it: open a group, and tick
  **Members can make dashboards live**. Admins can always do it.

### Added

- **Live dashboards.** Pick 30 seconds, 1, 2 or 5 minutes from a dashboard's
  menu and the server refreshes it from then on. A live dashboard shows a
  **Live** badge, hides its Refresh buttons and parameter inputs, and only
  shows what the server made -- a room full of screens runs each query once
  per interval, not once per screen. It runs only while somebody is looking:
  every open tab checks in, a hidden or closed tab says it is leaving, and a
  dashboard nobody has watched for 45 seconds stops refreshing until someone
  opens it again. Pause and Resume sit next to the badge, say who paused it,
  and every viewer sees the change within a check-in. Public links to a live
  dashboard stay live. Parameters use their saved values: a live dashboard is
  one result, shared.
- **Gauge.** One value against a range, as a needle, a ring or a half ring,
  with coloured threshold bands and an optional target marker. The value
  eases to its new reading instead of jumping.
- **Progress Bars.** One bar per row against that row's own target, drawn as
  a bullet (a thin bar over threshold bands, with a tick at the target) or a
  filled bar.
- **Status Grid.** One tile per row, coloured by its state -- `ok`, `warn`,
  `down` and the usual spellings are understood without setup, and the list is
  yours to edit. Sort by severity or name. A tile whose state changed since
  the last refresh is outlined, so a wall screen shows what just moved.
- **Stat** (the Counter, grown up). A sparkline under the number, a change
  against a target, the previous row, _n_ rows back or the previous refresh,
  and a colour from thresholds. Numbers format as plain, compact (`27.2K`),
  percent, currency, bytes or duration, with prefix and suffix. Existing
  counters keep their old formatting until you switch them.
- **Tables** gain conditional formatting (rules or a colour scale, on the text
  or the cell), data bars, value mappings, a **Sparkline** column type for a
  column holding a list of numbers, and ▲▼ marks on cells that changed since the
  last refresh.
- **Charts** gain reference lines (a constant, a vertical line at an x value,
  or a series' average, min or max), shaded bands, a rolling window (the last
  _n_ points or the last _n_ minutes) and zoom (a slider, or scroll to zoom).
- One set of value options behind all of the above: number format, thresholds
  and value mappings work the same in Gauge, Progress Bars, Status Grid, Stat
  and Tables, and colours are named -- good, warning, serious, critical --
  rather than picked, so they follow the theme.
- Charts are exposed to screen readers with a generated description.

### Changed

- **The Refresh buttons reuse anything from the last minute.** Several people
  pressing Refresh on the same dashboard run each query once. Changing a
  parameter still always runs the query.
- Dashboard auto-refresh reuses a result younger than its interval, so two
  tabs on the same dashboard no longer run everything twice.

## 0.3.2

Fixes from using it.

### Fixed

- **The Filter field on the Queries and Dashboards lists closed as you clicked
  into it**, so there was no way to type a search. antd closes a dropdown when
  its overlay is clicked, which is right for a menu and wrong for a panel built
  around a text field.
- **Hiding a column on those lists lost it for good.** The column disappeared
  from the Columns menu as well as the table, leaving nothing to tick to bring
  it back. The page was filtering its column list and then handing the filtered
  list to the menu.
- **The results table header stood roughly twice the height of its rows** --
  63px against 34px. antd moves a sortable column's padding off the header cell
  and onto a wrapper inside it, so setting the cell's padding added to that
  rather than replacing it and the header carried it twice.

### Changed

- **One table density everywhere.** The compact rows added in 0.2.0 applied to
  the query editor only, so the same table looked one way there and another in
  a dashboard widget or an alert. It is now a property of the table itself.
- **The Queries and Dashboards lists match.** They were still on the roomier
  58px row from before the result tables were tightened; they are 42px now,
  with the same cell padding and the same 13px body text. A list row stays a
  little taller because it carries a star, a name and its tags where a data row
  carries text.
- **The home page is titled "My Desk"**, and each counter opens that user's own
  list rather than everybody's.
- **Dashboards lost the schedule control** added in 0.2.0. The refresh-rate
  button beside it already did what people wanted, and two adjacent controls
  both answering "how often" was the problem. Existing dashboard schedules stop
  running; nothing else changes.
- **One Share button on dashboards** instead of two side by side. Public link,
  export as PDF and export as image are one menu.
- **Refresh intervals gain 3 hours, 6 hours and daily**, and lose the crontab
  entry. A query already set to an expression keeps running on it and still
  shows it -- the server never stopped understanding them -- but the menu no
  longer offers new ones.
- The query editor has the same rounded corners as everything else on the page.

## 0.3.1

Fixes uploading a file, which 0.3.0 made worse rather than better.

0.3.0 added a shared volume at `/app/uploads` so the worker could read what
the server wrote. It also stopped shipping `uploads/` inside the image -- and
Docker takes a volume's ownership from the directory already in the image.
With no such directory it created the mount point owned by root, and the
container does not run as root, so saving an upload failed outright. Before
0.3.0 the upload at least succeeded and only the query failed.

The image now creates `/app/uploads` owned by the user the container runs as.

**Anyone on 0.3.0 should move to this.** No migration, no configuration
change: pull and restart.

## 0.3.0

**Tealdash is now SQLDesk.** The project moved to
[bot-netizen/sqldesk](https://github.com/bot-netizen/sqldesk) and the image to
`ghcr.io/bot-netizen/sqldesk`. Nothing else about it changed.

### Upgrading

- The image is `ghcr.io/bot-netizen/sqldesk` now. Pull from there.
- Environment variables are `SQLDESK_*`. **Your existing `.env` keeps working
  without edits** -- `TEALDASH_*` and `REDASH_*` are both still read, with the
  most recent name winning.
- Run `manage db upgrade`. 0.2.0 added a column to `dashboards` and this
  release moves saved chart palettes to the new name; charts work either way,
  because both former names resolve to the default palette.
- SAML group attributes: `SQLDeskGroups` is read first, then
  `TealdashGroups`, then `RedashGroups`. No identity-provider change needed.

### Fixed

- **Uploading a file and then querying it failed in Docker.** The server saves
  an upload to its own container, and the worker -- a different container --
  is what runs the query, so DuckDB looked for the file where it did not
  exist. `compose.prod.yaml` gave those services no volumes at all. They now
  share one, which also keeps uploads across a `compose up` that recreates a
  container; before, they lived in the container's writable layer and went
  with it. Development was unaffected, because `compose.yaml` bind-mounts the
  working tree into every service.
- An image built from a working copy no longer carries that copy's `.env` or
  its uploaded files. `.dockerignore` listed only build noise, so `COPY . /app`
  took both. Images published from CI were never affected -- it builds from a
  clean checkout, where neither file is tracked.

## 0.2.0

Scheduling, a home page that says something, and an editor that gives the
results room.

### Scheduling

- **A refresh schedule can be a crontab expression.** The menu offers five
  intervals, 5 to 60 minutes; anything else is written as `0 9 * * 1-5`, which
  says "09:00 on weekdays" in one field where the old dialog needed four. That
  dialog is gone, and with it the end-date option -- schedules that already
  carry one are still honoured, but nothing sets a new one.
- **Dashboards can carry a schedule too.** A dashboard has no data of its own,
  so its schedule refreshes the queries behind its widgets, and it runs with
  nobody watching. The refresh-rate button beside it is unchanged: that is a
  timer in your browser, for a display somebody is looking at.
- Nothing records when a dashboard last refreshed. Each query is measured
  against when it last ran, so there is no second clock to drift, and a query
  on two scheduled dashboards refreshes on whichever slot comes first.
- An expression the server cannot read is refused when it is saved. Stored, it
  would have failed later in the scheduler, which responds by disabling the
  schedule -- the query would have stopped refreshing with nobody told.

### Home

- Once the setup steps are done, the home page shows your own numbers: queries,
  dashboards, scheduled queries, alerts, and what your cached results occupy on
  disk. Below that, favourites on one side and your scheduled queries on the
  other, slowest first, with data source, runtime, result size and schedule.
- Inviting people is no longer a setup step. It is not something you do before
  the tool is useful, and being a step kept the welcome panel on screen
  permanently for anyone working alone.

### Query editor

- **Roughly six more rows of results before you scroll.** The editor sizes
  itself to the query instead of being a fixed 300px; result tables were inset
  31px on every side by two stacked paddings and are now inset once; the
  description moved to the left rail; rows, controls and tabs are scaled to
  each other rather than to three different defaults.
- **A running query reports itself in the footer corner**, where "Refreshed 20
  minutes ago" already sits, instead of an alert that appeared above the
  results and pushed the visualization down the page on every single run.
- The SQL editor uses the same monospace font as the rest of the application.
  It had been falling back to whatever the browser calls `monospace`.

## 0.1.1

A fix release. **The install documented in 0.1.0 could not work.**

### Fixed

- `compose.prod.yaml` mounted the Postgres volume at `/var/lib/postgresql/data`,
  the layout Postgres used before version 18. Postgres 18 keeps its data in a
  major-version subdirectory, refuses to start when it finds a mount that is not
  `PGDATA`, and restart-loops — so the healthcheck never passed and
  `run --rm server create_db`, the first documented command, could never
  succeed. Nothing caught it because the development compose file gives Postgres
  no volume at all.
- The daily version check crashed on every fresh install: it read the
  organization before one existed, which is the whole window between
  `create_db` and the setup form. It also gathered usage counts — six aggregates
  across every table — before checking whether there was anywhere to send them,
  which on a default install there is not.
- The footer reported `Version: 0.1.0 (dev)`. The frontend version was never
  stamped at build time, so it always differed from the real one. The backend
  version is the only one that can differ between deployments, and it is now the
  only one shown.

### Changed

- The usage-data prompt said data would be shared with "the SQLDesk team".
  There is no such collection: the counts only ever go to an endpoint the
  operator sets in `SQLDESK_VERSION_CHECK_URL`, which is empty by default. The
  wording now says what the setting does, and the prompt appears only when an
  endpoint is configured — otherwise it was asking about something that could
  not happen.

### Documentation

- macOS reserves port 5000 for AirPlay Receiver, so `up` fails with "address
  already in use" on the likeliest machine for a first try. Said in the compose
  file, `.env.example`, the README and the site.

### Housekeeping

- Removed configuration for services this project does not use, inherited from
  upstream: Restyled, Codecov, the request-info and weekly-digest bots, a
  CircleCI packaging script, and two release scripts superseded by GitHub
  Actions.
- `pytest.ini` and `.coveragerc` moved into `pyproject.toml`; `CONTRIBUTING.md`
  and `SECURITY.md` into `.github/`; `worker.conf` into `bin/`. The repository
  root holds 26 files rather than 33.

## 0.1.0

First release of SQLDesk.

SQLDesk is a fork of Redash. This changelog starts here; the inherited work is
described in [NOTICE](NOTICE), and the upstream project keeps its own history.
What follows is what is different in this release.

### Visualizations

- Charts render with [Apache ECharts](https://echarts.apache.org/) instead of
  Plotly, and **animate between values**. When a number changes the chart moves
  from the old value to the new one rather than being thrown away and redrawn.
  Column, line, area, scatter, pie, bubble, heatmap and box all render this way,
  as do error bars.
- Box plots compute their five statistics here rather than in the charting
  library, using the same linear quantile definition as before, so existing
  boxes do not shift.
- The counter visualization counts up to its new value.
- Every bar on a bar chart gets its own axis label, tilting when they would
  collide instead of dropping the ones that do not fit.
- Bar charts start at zero. An axis that starts elsewhere draws one bar four
  times another for a difference of a few percent.
- The horizontal toggle turns the chart on its side. It previously only
  relabelled the ticks.
- Sankey, sunburst and the deprecated boxplot were rewritten on ECharts,
  retiring d3 version 3 — a dependency last current in 2016.
- Custom JavaScript charts are gone. They were written against the Plotly API
  and there is nothing left to run them; a chart saved as `custom` opens as a
  column chart that can be edited into something else.

### Performance

- **Production JavaScript is 4.2 MB, down from 9.6 MB.** Plotly and its map
  stack accounted for over half the bundle, and the visualization library was
  being published as CommonJS, which meant nothing in it could be tree-shaken.
- Cached query results are served without re-encoding the stored JSON
  (547 ms → 99 ms on a 27 MB result).
- The cache lookup has a composite index (66.7 ms → 0.064 ms).
- DuckDB connections are reused per process rather than reopened per query.

### Project

- Relicensed under the Apache License 2.0. The inherited BSD 2-Clause notice is
  preserved verbatim in [LICENSE.redash](LICENSE.redash).
- Telemetry removed. Nothing is reported anywhere; version checking is off
  unless `SQLDESK_VERSION_CHECK_URL` is set to an endpoint you control.
- Configuration reads `SQLDESK_*` environment variables, with `REDASH_*`
  honoured as a fallback so existing deployments keep working.
- Published as a container image at `ghcr.io/bot-netizen/sqldesk`.
