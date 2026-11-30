---
title: "Query pools: a ceiling for the warehouse that does not move when the workers do"
date: 2026-11-28
draft: true
summary: >-
  How SQLDesk decides how many queries a warehouse is given at once, and who gets them: named pools
  held in Redis, slots that expire on their own, a floor and a ceiling for people, schedules, notebooks
  and AI agents, all set in the app without a redeploy. What other tools do, and why we built it
  this way.
lede: >-
  For most BI tools, the number of queries running against your warehouse is whatever the deployment
  happens to be. Here is how we replaced that with a limit you set, why it lives in the workers rather
  than a scheduler, and the one rule in it that matters more every month: an AI agent may use idle
  capacity, and may never take the last slot.
description: >-
  A technical look at query pools in SQLDesk: Redis-held slots with leases, per-kind floors and
  ceilings without preemption, pools set in the app, and how this compares with Superset, Metabase,
  Looker, Airflow pools, Trino resource groups, Snowflake and YARN.
next:
  label: Query pools in the guide
  link: /guide/administration.html#pools
---

Ask a BI tool how many queries it will send your warehouse at once and the honest answer, for most of
them, is "it depends how you deployed me". SQLDesk was no different. It is a fork of Redash, and in
Redash a query runs on an RQ worker. So the number of queries running at once is the number of worker
processes times the number of replicas, and nothing else.

That number is an accident. Nobody chose it for the warehouse; it was chosen for the worker's memory,
or the node size, or by an autoscaler that moved it while a query ran. Meanwhile:

- **One dashboard is fifty queries.** Open it on a Monday morning with ten other people and the
  warehouse gets everything the workers can carry, all at once.
- **Two data sources can be one machine.** `prod-readonly` and `prod-analytics` are two rows in
  SQLDesk, with different credentials, and one Postgres. Any per-data-source limit gives that machine
  double.
- **AI agents write queries nobody reviewed.** Through MCP, a model exploring your warehouse can
  issue dozens of queries in a minute. None of them is urgent. All of them compete with the person
  presenting a dashboard to the board.

What we wanted was a ceiling that belongs to the **warehouse**, holds whatever the worker topology
is, and knows **who** is asking. That is a query pool.

## What other tools do

Most tools limit something nearby, not the thing itself.

| Tool | What it limits | What it does not know |
|---|---|---|
| Redash (upstream) | Worker processes, and which queue each data source uses | Anything about the warehouse; the cap moves when you scale |
| [Superset](https://superset.apache.org/docs/installation/async-queries-celery) | Celery worker count for async SQL Lab; a task rate limit applies to every database alike | A per-database cap: you would build one from dedicated queues and workers |
| [Metabase](https://discourse.metabase.com/t/control-pool-size/8538) | A JDBC connection pool per database, 15 by default (`MB_JDBC_DATA_WAREHOUSE_MAX_CONNECTION_POOL_SIZE`), one value for every database | Who is asking: a person and a background job wait in the same line |
| [Looker](https://docs.cloud.google.com/looker/docs/admin-panel-database-queries) | Max connections and concurrent queries per connection, plus per-user limits; excess waits in Looker's queue and times out | That two connections are one machine |
| [Airflow pools](https://airflow.apache.org/docs/apache-airflow/stable/administration-and-deployment/pools.html) | Named pools of slots; a task can take several with `pool_slots`; the scheduler enforces them and orders the queue by priority weight | — this is the closest prior art, and where we borrowed the most |
| [Trino resource groups](https://trino.io/docs/current/admin/resource-groups.html) | Concurrency, queue length and memory per group, on the coordinator, with weighted scheduling between groups | Anything above the SQL: a dashboard, a schedule and an agent are all "the BI tool's user" |
| [Snowflake](https://docs.snowflake.com/en/user-guide/performance-query-warehouse-max-concurrency) | `MAX_CONCURRENCY_LEVEL` per warehouse, 8 by default; more queue, and can be timed out | The same: it sees statements, not intent |
| [YARN capacity scheduler](https://hadoop.apache.org/docs/stable/hadoop-yarn/hadoop-yarn-site/CapacityScheduler.html) | A guaranteed share and a maximum per queue, with idle capacity lent out and preemption to take it back | — the model our floors and ceilings follow, minus preemption |

The pattern is clear. **Client-side tools cap connections**, which is the wrong unit and does not
know who is waiting. **Warehouse-side controls know the load**, but by the time a query reaches Trino
or Snowflake it is just SQL from a service account. Whether a dashboard or an agent sent it is gone.

SQLDesk sits at the one point where both are known: it knows which data source and warehouse a query
is for, and why it is running. A pool does not replace your warehouse's own controls. Use Trino
resource groups or Snowflake's concurrency level as well; they protect the warehouse from everything,
and a pool decides who among SQLDesk's users gets its share.

## A pool is named, and a data source points at one

The first draft put the budget on the data source. It could not express the case above, two data
sources on one machine, so the unit became a **named pool**, as in Airflow.

Every data source draws from a pool of its own unless it joins a shared one. So a pool switched on
gives a per-source ceiling, and two sources share a budget by joining the same pool. You make a shared
pool on **Admin → Query Pools** (a name and a size), then choose it on each data source's page. A pool
need not be a database: a rate-limited HTTP API is the same kind of scarce.

None of it needs a redeploy. Our first version kept shared pools in an environment variable, so
resizing one meant a rollout, which is the wrong moment to need one: you resize a pool when a
warehouse is in trouble. The sizes now live in the app, cached in Redis so a query still reads its
pool's size with one lookup. Installs configured as code can still set them in
`SQLDESK_QUERY_POOLS`; those show in the app as set by the deployment.

The default is **unlimited**. An upgrade must not suddenly cap an install that has run thirty
refreshes every night for a year.

And a pool set to **0** takes no new work at all. That is the kill switch for a warehouse in trouble:
queries already running finish, everything new is refused with a sentence, and the data source keeps
its queries, dashboards and permissions. Getting that right took one more value than you might think.
The install-wide default is also written `0`, and there it has to mean "nothing configured", so
unlimited. A `0` somebody types on a pool is a decision, so the code keeps the two apart.

## Enforced in the worker, held in Redis

Airflow enforces pools in its scheduler, one process deciding what may run. SQLDesk has no such
dispatcher. Its scheduler only puts due work on queues, one copy at a time under a Redis lock, and
making it decide what may run would turn a warm spare into a single point of failure. So the check happens in the worker, at the moment a query is
about to start. That is the only point where the topology does not matter: four processes on one
node, or forty across twelve with an autoscaler moving them, all ask the same Redis.

A pool is one Redis hash. Each running query is a field, keyed by its job id. The value is a lease:

```text
HSET pool:warehouse  <job id>  "<expires at>:<weight>:<kind>:<who>"
```

Three properties make this robust.

**A lease expires on its own.** Nothing depends on a worker surviving long enough to give its slot
back. A killed process, a drained node and an out-of-memory kill all end the same way, with the slot
free within two minutes (`SQLDESK_QUERY_SLOT_TTL_SECONDS`, 120). While the query runs, a daemon
thread in the worker renews the lease every 40 seconds, a third of its lifetime, so two renewals
have to be missed before a live query loses its slot. When the query finishes, the worker removes
the field straight away, so the next query starts at once rather than when a timer says so.

**Expired leases are dropped when the hash is read, not by a sweeper.** The only moment the count
has to be right is when somebody asks for room, and that is when it is read. No background job means
no background job to fail.

**The count is taken under a short lock.** "Is there room?" is asked by several processes at once,
and a count that two of them pass at the same moment is a ceiling that does not cap. The lock is a
`SET pool:lock:warehouse 1 NX EX 1`, held for one read and one write:

```python
def acquire(pool, holder, feature, limit):
    with lock(pool):                      # SET ... NX EX 1, waits up to 2 s
        entries = held(pool)              # HGETALL, dropping expired leases
        if holder in entries:             # a retried job keeps its own slot
            write(pool, holder, feature)
            return None
        taken = by_kind(entries)          # {"interactive": 3, "scheduled": 6, ...}
        if room_for(feature, taken, limit) < 1:
            return f"{sum(taken.values())} of {limit} slots on {pool} are in use, " \
                   f"and {feature} work may take no more. Try again shortly."
        write(pool, holder, feature)      # HSET with a fresh expiry
        return None
```

Keying the lease by **job id** makes `acquire` idempotent: a retried job finds its own entry and
refreshes it instead of taking a second slot while the first is still counted.

This was not new code. Streams already had it: a Kafka topic being consumed holds a slot the same
way (a slot is a topic, not a viewer, so five people watching `orders` share one). Query pools are
that module generalised.

## A refusal must not hold a worker

The trap in any semaphore is a process blocked on it. A worker waiting for a slot is a worker not
running anything, and a cap that causes head-of-line blocking can make throughput worse than no cap.

So the wait is short: the worker tries every 250 ms for up to 10 seconds
(`SQLDESK_QUERY_SLOT_WAIT_SECONDS`), then gives up with a sentence. "8 of 8 slots on warehouse are in
use, and interactive work may take no more. Try again shortly." That reaches a person in the editor,
or an agent through MCP, as the query's error. A scheduled refresh records that the pool was full,
not that the query was broken, and the next tick tries again.

We chose a sentence over a hidden queue on purpose. A query that sits silently behind fifty others
looks exactly like a broken one.

## Who gets the slots: a guarantee each, and priority

A single number per warehouse stops the stampede, but not the starvation. A refresh storm can still
take every slot while somebody presents a dashboard. So each kind of work is **guaranteed** a share of
every pool, and they come in a priority order:

| Priority | Kind | Guaranteed |
|---|---|---|
| 1 | Interactive: the editor and dashboards | 50% |
| 2 | Scheduled refreshes | 25% |
| 3 | Notebooks | 10% |
| 4 | AI agents, through MCP | **0%** |

An administrator changes these on **Admin → Query Pools**, together at most 100%; whatever is not
guaranteed goes to whoever asks first.

**A guarantee and borrowing need each other.** A guaranteed slot nobody is using is money burning,
so free slots are lent out. But lending everything lets whatever is busiest take everything.

The hard part is that **nothing here preempts a query already running**. YARN can kill a container
to hand capacity back to the queue that is owed it; we will not kill somebody's query. Without
preemption, a guarantee can only be kept by refusing somebody. And if every kind's guarantee were held
back from every other kind, the pool would sit idle protecting work that may never arrive.

So the order is a priority, and the rule is asymmetric. **A query never takes a slot still guaranteed
to a kind above it, and may borrow freely from the kinds below.** Interactive work can fill the whole
pool. An agent has to leave everyone else's guarantee alone:

```python
def room_for(feature, taken, limit):
    order = list(GUARANTEES)                        # most important first
    held_by_others = sum(w for f, w in taken.items() if f != feature)
    reserved_above = sum(
        max(0, guaranteed_slots(other, limit) - taken.get(other, 0))
        for other in order[: order.index(feature)]
    )
    return max(0, limit - held_by_others - taken.get(feature, 0) - reserved_above)
```

Here is a pool of 20, computed with that function:

| | Guaranteed | Most it can hold in an empty pool |
|---|---|---|
| Interactive | 10 | **20** |
| Scheduled | 5 | **10** |
| Notebooks | 2 | **5** |
| AI agents | 0 | **3** |

- **A refresh storm** gets at most 10 slots. When people arrive, the other 10 are there for them.
- **People can borrow everything.** With agents holding 2 and refreshes 4, the editor and dashboards
  may still take 14.
- **An agent** gets 3 in an empty pool, because 17 slots are guaranteed to kinds above it. While
  people hold 3 and refreshes 6, it may take 2. Once people hold 12, it gets none.

That last line is the point of the whole table. **An agent may use capacity that is idle, and may
never take the last slot.** A queue cannot say that, and a worker count cannot either. It is the
rule that matters more every month. Give agents a guarantee of their own and they always have it.

An earlier version also gave each kind a ceiling, a most it could ever hold. We took the ceilings
out: in practice the guarantees above a kind were what bound it, and two numbers per kind was one
more than anybody could keep in their head.

Borrowing without preemption has a known cost: YARN's operators know capacity that is lent can be
slow to come back. It matters less here because a query holds a slot for seconds or minutes, not the
hours a YARN container can. Borrowed capacity comes back when the query ends, and the guarantee is
waiting for it.

## One query, one slot

Airflow lets a task take several slots, with `pool_slots`, and we built the same: a query weighed one
slot for every *N* of the engine's estimated cost, so a four-terabyte scan counted for more than a
lookup. We took it out before it shipped.

It only ever applied to queries somebody had estimated, because we would not put an `EXPLAIN` in
front of every query just to weigh it. In practice that was a few queries, picked by who happened to
tick a box, and every administrator who read "one slot per 100 GB scanned" asked what it meant for
the other queries. A number on a page that needs a paragraph to explain is a number nobody can act on.

So a slot is a query running, and a pool of 8 is 8 queries at once. The warehouse's own controls
(Trino's resource groups, Snowflake's warehouse sizes) still see the bytes.

## Seeing it

A limit nobody can see is a support ticket. **Admin → Query Pools** shows each pool with a limit as a
row: in use now, by kind of work, refused in the last hour, and a state. Select one and its last 60
minutes is a chart beside it, a line for each kind of work against the limit, with the minutes that
refused a query marked, and who holds a slot now. A data source's own page shows the same for its
pool. Every figure has an ⓘ that says what it means, with an example.

It refreshes every five seconds and reads only Redis, never the warehouse. The hour costs no more than
that: the scheduler takes one sample of each pool used this hour once a minute, and a refused query
adds one to a counter that expires after the hour.

## What it costs

- **With no pool configured, almost nothing.** The worker sees "unlimited" and skips the lock,
  the renewal thread and the lease. What remains is one `HDEL` of a lease that was never written.
- **With a pool:** one lock, one `HGETALL` and one `HSET` when a query starts, one `HSET` every
  40 seconds while it runs, and one `HDEL` when it ends. Against a query that takes a warehouse
  seconds or minutes, that is noise.
- **No new process.** No dispatcher, no sweeper, and no leader election. Redis, which every SQLDesk
  install already runs for its queues, is the only shared state.

## What it does not do

- **It does not preempt.** A running query keeps its slot until it ends. Floors are kept by refusing
  new work, not by stopping old work.
- **It does not queue.** A query that finds no room within ten seconds is refused with a sentence,
  and a scheduled one tries again on its next tick. A visible "try again" beat an invisible wait
  every time we watched people use it.
- **It counts queries, not connections or bytes.** A slot is a query running; see above for why.
- **It trusts one Redis.** The lock and the leases are as correct as Redis is consistent, which for
  the single Redis SQLDesk runs is what you want. A partitioned Redis cluster would need a different
  lock.
- **It is not your warehouse's own control.** Keep Trino resource groups and Snowflake's
  concurrency settings. They see everything that reaches the warehouse; a pool sees what SQLDesk
  sends, and decides who gets it.

## Try it

Pools are in SQLDesk 0.8 and later; pools set in the app and the live view are in the next 0.8
release. Switch a pool on from a data source's page, or make a shared one on **Admin → Query Pools**,
and keep that page open. The [administration guide](/guide/administration.html#pools) has every
setting, and the code is short enough to read in one sitting: `sqldesk/pools.py`, and
`_take_a_slot` in `sqldesk/tasks/queries/execution.py`.
