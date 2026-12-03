<div align="center">
  <img src="client/app/assets/images/sqldesk_icon_small.png" alt="" width="88" height="88">
  <h1>SQLDesk</h1>
  <p><strong>Query it, chart it, share it. Then hand it to your agent.</strong></p>
  <p>SQL, dashboards, notebooks and alerts over 60+ data sources, with an MCP server that keeps your permissions — self-hosted, no per-seat pricing.</p>
  <p>
    <a href="https://sqldesk.org/">Website</a> &middot;
    <a href="CHANGELOG.md">Changelog</a> &middot;
    <a href="https://github.com/bot-netizen/sqldesk/discussions">Discussions</a>
  </p>
  <p>
    <a href="https://github.com/bot-netizen/sqldesk/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/bot-netizen/sqldesk/actions/workflows/ci.yml/badge.svg"></a>
    <a href="LICENSE"><img alt="Licence" src="https://img.shields.io/badge/licence-Apache%202.0-blue"></a>
    <img alt="Version" src="https://img.shields.io/badge/version-0.8.8-teal">
  </p>
</div>

<div align="center">
  <a href="https://sqldesk.org/#tour">
    <img src="docs/assets/shots/dashboard-1440.webp" alt="A SQLDesk dashboard: counters for revenue, orders and average order, a stacked area chart of weekly revenue by channel, a gauge of orders against plan, revenue by region and a table of recent orders" width="900">
  </a>
  <p><em>A dashboard from the demo <code>manage demo seed</code> builds.<br>
  <a href="https://sqldesk.org/#tour">Take the tour</a></em></p>
</div>

---

SQLDesk lets anyone connect to a data source, write a query, turn the result into a
visualization, and put it on a dashboard other people can use. SQL users get a fast
editor with schema browsing and scheduling; everyone else gets dashboards and alerts
built on that work.

It runs on your own infrastructure. Viewers are unlimited because there is nobody to
charge you for them.

## Features

- **Query editor** — schema browser, autocomplete, query formatting, parameters, scheduled refresh
- **60+ data sources** — PostgreSQL, MySQL, BigQuery, Snowflake, Athena, ClickHouse, Trino, MongoDB, Elasticsearch,
  Prometheus, DuckDB and many more; Databricks and SQL Server over ODBC in the amd64 image. `manage ds list_types`
  lists every connector an install has
- **File upload** — drop a CSV or Parquet file and query it with SQL, backed by DuckDB
- **Visualizations** — 28 kinds: charts, tables, pivots, cohorts, funnels, maps, sankeys, gauges, candlesticks, trees
- **Dashboards** — arrange visualizations, filter across them, export a one-page report as PDF or image
- **Alerts** — trigger on a query result and notify Slack, email, PagerDuty, webhooks and more
- **Permissions** — groups, per-data-source access, view-only roles, shareable public links
- **Notebooks** (beta) — chains of SQL, Python and Scala cells, named rather than numbered, over the same data
  sources, permissions and scheduler; a Python cell computes on the cells above it and never holds a credential,
  and a notebook's Python or Scala runs on a Spark cluster through Spark Connect, chosen per notebook
- **Query cost** — the engine's own estimate before a run, where an administrator offers it, and what the run
  used afterwards (CPU and data read on Trino, bytes scanned on BigQuery), priced at rates you set; query pools
  cap and weigh what each warehouse is given
- **Kafka streams** — a cluster is a data source and its topics are tables: SQL over a live window, charted and
  put on a dashboard, in JSON, Avro or Protobuf
- **MCP** — an endpoint at `/mcp` with eighteen tools over your catalog, saved queries, dashboards and alerts:
  eleven read-only, and seven that write back as drafts, proposals and muted alerts a person approves. Everything runs as
  the user whose key it is, capped per day and audited with what it changed; off until
  `SQLDESK_FEATURE_AI=true`. See the [MCP guide](https://sqldesk.org/guide/mcp.html)

## Running it

Published images are at `ghcr.io/bot-netizen/sqldesk`, built for amd64 and arm64.
SQLDesk needs Postgres and Redis alongside it, and `compose.prod.yaml` wires up
all three:

```bash
cp .env.example .env
```

Fill in the three secrets it asks for, then:

```bash
docker compose -f compose.prod.yaml run --rm server create_db
docker compose -f compose.prod.yaml up -d
```

SQLDesk comes up on `http://localhost:5000`, and the first page makes your
organization and administrator account. Set `SQLDESK_IMAGE` in `.env` to pin a
different tag. MCP and the alert-picture renderer are add-ons, off by default:
[Deploying](https://sqldesk.org/guide/deploying.html#services)
says how to turn each on.

On Kubernetes, the Helm chart in `charts/sqldesk` does the same:

```bash
helm install sqldesk ./charts/sqldesk --timeout 15m
```

> On macOS, port 5000 is taken by AirPlay Receiver and `up` fails with "address
> already in use". Set `SQLDESK_PORT` and `SQLDESK_HOST` in `.env` to another
> port, or turn AirPlay Receiver off under System Settings > General > AirDrop
> & Handoff.

> Keep `SQLDESK_SECRET_KEY`. Data-source passwords are encrypted with it, so
> changing it makes every stored credential unreadable.

## Developing

`compose.yaml` is the development setup — it builds from source and mounts the
working tree, so edits are picked up without rebuilding.

```bash
make env               # generate .env with generated secrets
make compose_build     # build the images
make create_database   # create the schema (once)
make up                # start redis, postgres, server, worker, scheduler
```

That comes up on `http://localhost:5001`.

For the frontend:

```bash
pnpm install --frozen-lockfile
pnpm start             # webpack dev server + viz-lib watch
```

## Configuration

SQLDesk reads `SQLDESK_*` environment variables. On an install that predates the
rename, `TEALDASH_*` variables are still honoured as a fallback — an explicitly
set `SQLDESK_*` always wins.

SQLDesk does not phone home. Version checking is off unless you set
`SQLDESK_VERSION_CHECK_URL` to an endpoint you control.

## Tests

```bash
make test              # backend + frontend + lint
pnpm test              # frontend only (type-check + jest)
docker compose run --rm server tests   # backend only
```

## Architecture

- **Backend** — `sqldesk/` (Python 3.13, Flask, SQLAlchemy, RQ)
- **Frontend** — `client/` (React, TypeScript, Webpack, Ant Design)
- **Visualizations** — `viz-lib/` (`@sqldesk/viz`, its own pnpm workspace package)

Workers, the scheduler and the web server are separate processes, so changes to task
logic need the worker restarted, not just the server.

## Licence

SQLDesk is licensed under the [Apache License 2.0](LICENSE).

SQLDesk is a fork of [Redash](https://github.com/getredash/redash), which is
copyright (c) 2013-2020 Arik Fraimovich and licensed under BSD 2-Clause. That licence
and its copyright notice are preserved in [LICENSE.redash](LICENSE.redash) and apply
to all inherited code. See [NOTICE](NOTICE) for full attribution.

SQLDesk is an independent project. It is not affiliated with, endorsed by, or
supported by the Redash project or its contributors.
