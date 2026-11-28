# SQLDesk stream demo

A Kafka broker with a schema registry, and a small shop's events on six topics,
in **every format SQLDesk streams can read**. For trying
[streams](https://sqldesk.org/guide/streams.html) without a producer of your own.

| Topic | Format | Message format in SQLDesk | About |
|---|---|---|---|
| `orders` | JSON | Automatic | ~2 a second; three times that during a flash sale every 10–15 minutes |
| `payments` | Avro, through the schema registry | Automatic | One per order, a few seconds later. Enums, a decimal, a nullable nested record, a timestamp |
| `shipments` | Protobuf, through the schema registry | Automatic | One per approved payment, then status changes until delivered. Enums, a nested message, a repeated field, a map |
| `page_views` | JSON Schema, through the schema registry | Automatic | ~6 a second, in sessions |
| `inventory` | Avro, **no registry header** | **Avro**, upload `inventory.avsc` | Stock falling as orders arrive, and topped up when low |
| `refunds` | Protobuf, **no registry header** | **Protobuf**, upload `refund.proto` and `common/money.proto`, message `sqldesk.demo.Refund` | A few a minute. Imports another file and `google.protobuf.Timestamp` |

The events refer to each other: a payment names its order, a shipment its
order, a refund its payment and order. So a query can join two topics and find
matches.

The broker is [Redpanda](https://redpanda.com)'s own image, with its built-in
schema registry, which speaks Confluent's API. The generator is
`ghcr.io/bot-netizen/sqldesk-stream-demo`, built from this folder.

It is a toy. Redpanda runs with one core and well under a gigabyte, and
nothing here is a way to run Kafka.

## With Docker Compose

```bash
docker compose -f examples/stream-demo/compose.yaml up -d
```

| | Inside the `sqldesk-stream-demo` network | From your machine |
|---|---|---|
| Kafka | `redpanda:9092` | `localhost:19092` |
| Schema registry | `http://redpanda:8081` | `http://localhost:18081` |
| Schema files | `http://generator:8088/` | `http://localhost:18088/` |

`docker compose -f examples/stream-demo/compose.yaml logs -f generator` shows
what it is sending, every 30 seconds.

**To connect a SQLDesk that runs in Docker**, put its server, worker and
stream worker on the demo's network. For example, with `compose.prod.yaml`,
add a `compose.override.yaml` beside it:

```yaml
services:
  server:
    networks: [default, stream-demo]
  worker:
    networks: [default, stream-demo]
  stream-worker:
    networks: [default, stream-demo]
networks:
  stream-demo:
    external: true
    name: sqldesk-stream-demo
```

Then use `redpanda:9092` and `http://redpanda:8081` in the data source.

Stop it with `docker compose -f examples/stream-demo/compose.yaml down`. Add
`-v` to drop the topics too.

## On Kubernetes

```bash
kubectl apply -f examples/stream-demo/kubernetes.yaml
```

Everything goes in its own namespace, `sqldesk-stream-demo`. From a SQLDesk
in the same cluster, whatever its namespace:

- Kafka: `redpanda.sqldesk-stream-demo.svc.cluster.local:9092`
- Schema registry: `http://redpanda.sqldesk-stream-demo.svc.cluster.local:8081`

To download the schema files to your machine:
`kubectl -n sqldesk-stream-demo port-forward svc/generator 18088:8088`,
then open `http://localhost:18088/`.

If SQLDesk runs with `networkPolicy.enabled`, its stream worker needs egress
to that namespace. Remove everything with
`kubectl delete namespace sqldesk-stream-demo`.

## In SQLDesk

1. **Settings → Data Sources → New**: type **Kafka stream**. Set the
   bootstrap servers and the schema registry URL from above, then save.
   Saving checks that both answer.
2. **Settings → Streaming Data Sources**: pick the data source, and turn on
   the topics.
   - `orders`, `payments`, `shipments` and `page_views` need nothing:
     leave the message format on **Automatic**.
   - `inventory`: message format **Avro**, and upload `inventory.avsc`.
   - `refunds`: message format **Protobuf**, upload `refund.proto` and
     `money.proto` (from `common/`), and choose `sqldesk.demo.Refund`.

   The schema files are in [`demo/schemas`](demo/schemas), or download them
   from the generator at the address above.
3. **Query**. Each topic is a table:

```sql
-- Orders a minute, by channel
SELECT date_trunc('minute', placed_at) AS minute, channel, count(*) AS orders
FROM orders GROUP BY 1, 2 ORDER BY 1;

-- What was paid, by country and outcome: two topics joined
SELECT o.country, p.status, count(*) AS payments, round(sum(p.amount), 2) AS amount
FROM orders o JOIN payments p ON p.order_id = o.order_id
GROUP BY 1, 2 ORDER BY 3 DESC;

-- Shipments by carrier and status (destination is a struct)
SELECT carrier, status, destination.country AS country, count(*) AS shipments
FROM shipments GROUP BY 1, 2, 3 ORDER BY 4 DESC;

-- The pages people stay on longest
SELECT page, device, round(avg(duration_ms) / 1000, 1) AS seconds, count(*) AS views
FROM page_views GROUP BY 1, 2 HAVING count(*) > 5 ORDER BY 3 DESC;

-- Stock running low
SELECT warehouse, product, min(on_hand) AS lowest FROM inventory
GROUP BY 1, 2 HAVING min(on_hand) < 30 ORDER BY 3;

-- Refunds by reason (amount is a struct, from the imported Money message)
SELECT reason, count(*) AS refunds, sum(amount.minor_units) / 100.0 AS refunded
FROM refunds GROUP BY 1 ORDER BY 2 DESC;
```

An install consumes a limited number of topics at once (its stream slots).
A query on a topic nobody is watching starts it, and it goes quiet again once
nobody is.

## Settings

The generator reads these from its environment:

| Variable | Default | |
|---|---|---|
| `KAFKA_BOOTSTRAP` | `redpanda:9092` | The broker |
| `SCHEMA_REGISTRY_URL` | `http://redpanda:8081` | The registry |
| `DEMO_RATE` | `1.0` | A multiplier: `5` sends five times as much |
| `DEMO_PARTITIONS` | `3` | Partitions for each topic it creates |
| `DEMO_HTTP_PORT` | `8088` | Where it serves the schema files; `0` turns that off |

It creates the topics and registers the schemas if they are missing, so it can
point at a broker and registry of your own as well.

## Publishing the image

`.github/workflows/stream-demo-image.yml` builds the generator and checks it
starts on every pull request that touches this folder, without publishing.
It publishes `ghcr.io/bot-netizen/sqldesk-stream-demo` when a change here
reaches main, tagged `latest`. To publish on demand, use **Run workflow** on
the **Stream demo image** workflow in the Actions tab. From main that is
`latest`; from another branch, the branch's name.
