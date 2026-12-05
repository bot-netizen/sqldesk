# Where the project is

Last true on **2026-12-04**. Update this in the same commit as whatever
changed it.

## In flight: 0.8.8-rc.2 "Compute", on release/0.8

**Published 2026-12-04** as a GitHub pre-release (tag `v0.8.8-rc.1` on
`851d96e06`; images `sqldesk:0.8.8-rc.1`, `sqldesk-screenshots:0.8.8-rc.1`),
not merged to main; 0.8.7 stays Latest. 5090 runs it (Helm rev 71). Waiting
on Iqbal's check before the final. **rc.2 published 2026-12-04** (tag on
`de47a1ad6`, 5090 on it at Helm rev 72; Iqbal: "the one with all fixes", to
deploy on another machine) adds the fixes rc.1's smoke
test found: a worker that quit with a TypeError when Redis answered slowly
(bug-229), and Test connection reporting "success" for a dead job, a 500 for
a lost one, and an RQ timeout for a Spark cluster that is down (bug-230).
For the final, consider: the migrate Job's `activeDeadlineSeconds: 900`
counts the image pull (a slow ghcr pull failed rev 70; the docs pair it with
`--timeout 15m`, but the 900 is fixed in the chart, so a longer `--timeout`
cannot help -- time the migration commands instead); a job a worker pops
while its Redis connection drops is lost (our workers take from three queues,
so RQ 1.16 uses BLPOP, not its single-queue BLMOVE) -- the page is told after
30 s ("never run ... Run it again", serializers `is_lost`, checked on 5090
2026-12-05); rerunning a lost job once, automatically, would hide it.

Cut 2026-12-03 on Iqbal's go-ahead, from the build on 5090. Since the list
below was written: the notebook page was redesigned to its mocks
(`plan/0.8-notebook-redesign.md`, every artboard checked by
`scripts/ui-eval`), a Spark cluster is a Spark Connect data source with its
own page, and **Livy is gone** -- `notebooks.spark.remote` and
`notebooks.spark.livy` are no longer read. The executor image is still not
built by CI: the chart's `ghcr.io/bot-netizen/sqldesk-executor` has never
been published, and the guide tells an administrator to build it.

Started 2026-11-28 from the 0.8 plan's leftovers (Cube stays deferred, by
Iqbal's choice). Built and committed; verified against a real Trino on a test
instance in minikube namespace `claude`:

- **Query cost before it runs** (`sqldesk/costs.py`): the engine's own
  estimate -- Trino bytes and rows read from `EXPLAIN (TYPE IO)`, Vertica plan
  cost and rows, Postgres family, BigQuery. **Opt-in twice** (Iqbal: no EXPLAIN
  on every query): an administrator switches "Estimate cost" on per data
  source (`estimate_cost`, off everywhere by default), then a person ticks it.
- **What a query used, after it runs** (`sqldesk/usage.py`): Trino's own
  totals from the last protocol page (CPU, rows/bytes read, peak memory,
  queued/elapsed, nodes, query id), BigQuery/Athena bytes scanned; priced at
  admin-set `price_per_cpu_hour` / `price_per_tb_read` / `price_currency`.
  On the result line, its tooltip, and MCP run_query's last line, behind a
  per-source `show_usage` switch (on by default: the figures are free; off
  drops them at the worker and hides kept ones). Live on 5090 against Trino
  476 (query 44).
- **MCP asks before it spends**: past a data source's `confirm_cost_above`,
  run_query returns the estimate and a signed token instead of running.
- **Pools weighted by cost**: `cost_per_slot`, from an estimate the run
  already carries (remembered 15 min); capped at what the kind of work may hold.
- **Pools on screen**: data source page (limits + live use), Admin -> Query Pools.
- **Scala cells on Spark Connect**, the main path (Iqbal, 28 Nov: "use scala
  mainly for that"): the executor's Scala image (`Dockerfile.executor-scala`,
  Spark's JDK and jars on the executor's Python 3.13) runs `SqldeskScala`, the
  Scala compiler's interpreter with `spark` a Connect session, one JVM per
  notebook. Live-checked on minikube against Spark 4.0.1: a 9,000-row SQL
  cell sent and aggregated, map lambdas, compile errors, stop that cancels
  and keeps the session, lost-session recovery. 5090 runs it (spark-connect
  deployment in `default`, notebook 5).
- The executor image is not built by CI; the Scala one would need a workflow
  job (or a documented manual build) before release.
- Bar tooltip bolding the series above the hovered one (bug-164).


| Version | Name | When | Notes |
|---|---|---|---|
| 0.8.7 | Never Silent | 14 Nov 2026 | Queries >60s lost their result since 0.7.7 (worker held a transaction across the query; idle-in-transaction timeout killed it) -- session closed before run_query; lost RQ jobs (queued on no queue) reported and replaced; Trino segment downloads get a timeout; Result limit queryResults.maxMB (50; cancels the rest on Trino/Vertica/StarRocks/Hive, notice on the page); store writes JSON before the insert and drops the rows (1M-row Trino at 100 MB: OOM -> 1.34 GB peak); Helm warns when worker memory < 600Mi + workersCount x maxMB x 8; worker-died / Trino dropped / storage unreachable messages; orjson store, Trino fast types, Vertica binary transfer, MySQL streaming; cleanup skips results notebook cells show (bug-157) |
| 0.8.6 | As You See It | 13 Nov 2026 | Server pictures drawn at the sender's dashboard width, time zone and table sort (POST /api/users/<id>/screen; renderer takes width + time_zone), same header as Export; Sankey palettes/flow colours/percentages/leave-out/compressed widths; numeric bar order; MCP run_query 300s |
| 0.8.5 | The Headline | 13 Nov 2026 | Summary visualization (a sentence with {{ }} values and colour rules; agents can write one); server pictures on the branded Export page and cropped to it; alert history with full times and per-destination delivery (alert_fires.deliveries) |
| 0.8.4 | Plain Sight | 12 Nov 2026 | Slack: no button to localhost or a container name (slack.public_link), a refused layout falls back to sharing the picture as a file, every step logged with Slack's own reason; never the token or the words |
| 0.8.3 | Read Back | 12 Nov 2026 | The Slack bot token's column was Text on installs made before 0.7.0, so Settings -> Slack failed on every read; migration d7e3ae10b9a9 converts it in place, and a test now checks migrations rather than models for bytes columns |
| 0.8.2 | The Right Channel | 12 Nov 2026 | Slack: only the app's own channels, dashboards to a channel on a schedule, too-big said as the dialog opens with a copy to trim, an alert picks its channel; Helm probes given 5 s so a slow node keeps Postgres in the Service |
| 0.8.1 | What the pictures found | 7 Nov 2026 | A front page built from screenshots of the running demo, site search and per-page contents; faults the screenshots exposed: stacked bars on a time axis on the wrong bar, an empty Kafka schema browser, "Query in queue" while streaming, notebook floats printed raw, time labels coarser than their ticks; every visualization measured for its margins (treemap off the edge, blank cohort, 7px details card, cornered calendar, five more against an edge); the tooltip marks the hovered series; the demo draws all 27 types |
| 0.8.0 | **Notebooks** | 6 Nov 2026 | SQL and Python cells, named not numbered, Python with no credentials; six new visualizations; query pools and a pause button per data source; time axes labelled on the right day; `manage demo seed` |
| 0.7.10 | **Prism** | 29 Oct 2026 | A chart splits into stacked panels sharing one cursor; a dashboard widget holds several of its query's visualizations behind buttons and still runs the query once; repeated x values roll up by sum, average, lowest, highest or count instead of silently adding; an agent can read, explain and build an alert; box, bubble and heatmap reachable from MCP; the table header is finally white |
| 0.7.9 | **Alerts and Legibility** | 28 Oct 2026 | An alert remembers every fire and the value behind it; Slack templates escaped for Slack; table headers and data bars marked by something the eye can actually see; six dash patterns per series; avatars drawn locally instead of fetched from gravatar |
| 0.7.8 | **Second Look** | 27 Oct 2026 | Twelve things reported from using 0.7.7: searching a list works at all, bars and table cells coloured by their own value, an agent that can draw and build a dashboard, and three reports that turned out to be nothing |
| 0.7.7 | **Scale** | 25 Oct 2026 | Threaded web tier with ceilings, a worker of its own for the periodic queues, the image at 1.22 GB, an agent's exploration at 967 tokens, and a tag that cannot publish an untested image |
| 0.7.6 | **Schemas** | 20 Oct 2026 | Streams read Avro and Protobuf: through a schema registry, or from uploaded `.avsc` / `.proto` |
| 0.7.5 | **Kept Secrets** | 20 Oct 2026 | One migration Job instead of one per upgrade; with Argo CD, make the Secret yourself |
| 0.7.4 | **Real Cluster** | 20 Oct 2026 | Restricted Pod Security, `examples/values-production.yaml`, Kafka TLS with your own certificates |
| 0.7.3 | Signal and Noise | 18 Oct 2026 | Kafka consumer groups and saved positions, catalog search/hide, dashboard verification |
| 0.7.2 | Over the Wire | 4 Oct 2026 | Response compression, driver upgrades, Trino spooling |
| 0.7.1 | Data Sources | 4 Oct 2026 | Mimir, MariaDB, Vertica driver, MySQL `ssl_mode`, Trino fixes |
| 0.7.0 | **Kafka Streams** | 4 Oct 2026 | Tagged `v0.7.0`, images published, smoke-tested through `compose.prod.yaml`, merged to `main` |
| 0.6.0 | **MCP** | 3 Oct 2026 | Tagged `v0.6.0`, images published, smoke-tested through `compose.prod.yaml` |
| 0.5.0 | Interface | Sep 2026 | |
| 0.4.0 | Live | 20 Sep 2026 | |

SQLDesk is a fork of **Redash 25**. The query editor, 35+ data sources,
alerts and the permission model came with it and were built on, not rewritten.

## Released: 0.7 — Kafka Streams

**`v0.7.0` released 4 Oct 2026** and `main` fast-forwarded to it, so `main` now
describes the current release for the first time since 0.5.

Two faults in alert attachments were found by turning the renderer on and
watching an alert arrive, which is the only way either could have been seen --
both cost the picture and not the alert, by design:

- Chromium could not resolve the Service's short name, so every screenshot on
  Kubernetes timed out.
- A render pass could fetch a query but not the query's stored result, so every
  query attachment was blank.

Both fixed and verified on a cluster before tagging.

Known limits of 0.7, recorded so they are not rediscovered:

- **Streams are Kubernetes-only.** `compose.prod.yaml` has no stream worker
  and its worker does not take from the `streams` queue.
- **No archived-dashboards list.** Archiving hides a dashboard everywhere and
  there is nothing that shows what was hidden. In [0.8-plan.md](0.8-plan.md).

Still waiting on Iqbal: see [open-questions.md](open-questions.md).

## Deploying on a real cluster

Start from `examples/values-production.yaml` and the guide's *On a real
cluster* section. What a laptop never shows, and 0.7.4–0.7.5 dealt with:

- **Restricted Pod Security.** Every SQLDesk pod and the bundled Redis comply;
  the bundled Postgres cannot, so use a managed one. `tests/test_chart.py`
  holds the line.
- **Argo CD renders with `helm template`,** where the chart cannot read back
  its generated secrets. Make the Secret yourself and set
  `secrets.existingSecret`, or every sync replaces `secretKey`.
- **ReadWriteOnce uploads pin every pod that mounts them to one node.** Use a
  ReadWriteMany class to spread them.

## Next: 0.8 — Notebooks

See [0.8-plan.md](0.8-plan.md). Scope agreed 2026-10-03.

## Deliberately not done

- **An assistant inside SQLDesk.** Nothing here calls a model. MCP serves
  tools to a client the user brings, which is a smaller and more honest
  promise. Not a gap.
- **`main` follows the latest 0.7 patch.** It is fast-forwarded to each
  release once the tag is out; `release/0.7` is where patches are made.
- **Cube export**, designed in the 0.7 plan and deferred to 0.8.
