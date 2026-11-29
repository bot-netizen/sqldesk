---
title: "Query pools: a ceiling for the warehouse that does not move when the workers do"
date: 2026-11-28
draft: true
summary: >-
  How SQLDesk decides how many queries a warehouse is given at once, and who gets them: named pools
  held in Redis, slots that expire on their own, a floor and a ceiling for people, schedules, notebooks
  and AI agents, and heavy queries that weigh more than light ones. What other tools do, and why we
  built it this way.
lede: >-
  For most BI tools, the number of queries running against your warehouse is whatever the deployment
  happens to be. Here is how we replaced that with a limit you set, why it lives in the workers rather
  than a scheduler, and the one rule in it that matters more every month: an AI agent may use idle
  capacity, and may never take the last slot.
description: >-
  A technical look at query pools in SQLDesk: Redis-held slots with leases, per-kind floors and
  ceilings without preemption, cost-weighted slots, and how this compares with Superset, Metabase,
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

Every data source draws from a pool of its own unless it names another. So with nothing configured
you get a per-source ceiling, and two sources share a budget by naming the same pool:

```bash
SQLDESK_QUERY_POOLS="warehouse=8,reporting=4,vendor-api=2"
```

Then set **Shared pool** to `warehouse` on both data sources. A pool need not be a database: a
rate-limited HTTP API is the same kind of scarce.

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
def acquire(pool, holder, weight, feature, limit):
    with lock(pool):                      # SET ... NX EX 1, waits up to 2 s
        entries = held(pool)              # HGETALL, dropping expired leases
        if holder in entries:             # a retried job keeps its own slot
            write(pool, holder, weight, feature)
            return None
        taken = by_kind(entries)          # {"interactive": 3, "scheduled": 6, ...}
        if weight > room_for(feature, taken, limit):
            return f"{sum(taken.values())} of {limit} slots on {pool} are in use, " \
                   f"and {feature} work may take no more. Try again shortly."
        write(pool, holder, weight, feature)  # HSET with a fresh expiry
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

## Who gets the slots: floors, ceilings and borrowing

A single number per warehouse stops the stampede, but not the starvation. A refresh storm can still
take every slot while somebody presents a dashboard. So each kind of work gets a **floor**, reserved
for it, and a **ceiling** it may not pass:

| Kind | Floor | Ceiling |
|---|---|---|
| Interactive: the editor and dashboards | 50% | 100% |
| Scheduled refreshes | 25% | 50% |
| Notebooks | 10% | 50% |
| AI agents, through MCP | **0%** | 25% |

You can change the table with `SQLDESK_QUERY_POOL_SHARES="interactive=50:100,mcp=0:25,..."`.

**Both halves are load-bearing.** Floors without borrowing waste the warehouse: a reserved slot
nobody is using is money burning. Borrowing without floors lets whatever is busiest take everything.

The hard part is that **nothing here preempts a query already running**. YARN can kill a container
to hand capacity back to the queue that is owed it; we will not kill somebody's query. Without
preemption, a floor can only be kept by refusing somebody. And if every kind's floor were held back
from every other kind, the pool would sit idle protecting work that may never arrive.

So the table's order is a priority, and the rule is asymmetric. **A kind must leave room for the
unused floors of every kind above it, and may borrow freely from the floors below it.** Interactive
work can fill the whole pool. An agent has to leave everyone else's floor alone:

```python
def room_for(feature, taken, limit):
    order = list(SHARES)                            # most important first
    held_by_others = sum(w for f, w in taken.items() if f != feature)
    reserved_above = sum(
        max(0, floor_slots(other, limit) - taken.get(other, 0))
        for other in order[: order.index(feature)]
    )
    by_ceiling = ceiling_slots(feature, limit) - taken.get(feature, 0)
    by_pool = limit - held_by_others - taken.get(feature, 0) - reserved_above
    return max(0, min(by_ceiling, by_pool))
```

Here is a pool of 20, computed with that function:

| | Floor | Ceiling | Most it can hold in an empty pool |
|---|---|---|---|
| Interactive | 10 | 20 | **20** |
| Scheduled | 5 | 10 | **10** |
| Notebooks | 2 | 10 | **5** |
| AI agents | 0 | 5 | **3** |

- **A refresh storm** gets at most 10 slots. When people arrive, the other 10 are there for them.
- **People can borrow everything.** With agents holding 2 and refreshes 4, the editor and dashboards
  may still take 14.
- **An agent's 25% is rarely what binds it.** In an empty pool it gets 3, not 5, because 17 slots are
  other kinds' floors. While people hold 3 and refreshes 6, it may take 2. Once people hold 12, it
  gets none.

That last line is the point of the whole table. **An agent may use capacity that is idle, and may
never take the last slot.** A queue cannot say that, and a worker count cannot either. It is the
rule that matters more every month.

Borrowing without preemption has a known cost: YARN's operators know capacity that is lent can be
slow to come back. It matters less here because a query holds a slot for seconds or minutes, not the
hours a YARN container can. Borrowed capacity comes back when the query ends, and the lender's floor
is waiting for it.

## A heavy query weighs more

Airflow's second idea was worth more than its first: a task can declare that it needs several slots,
with `pool_slots`. A four-terabyte scan and a four-gigabyte one are not the same load, and counting
both as "one query" gives a ceiling that is either far too loose or far too tight.

In SQLDesk, a query weighs **one slot for every *N* of its estimated cost**, where *N* is set per data
source (**One pool slot per**). The estimate is the engine's own planner: Trino's IO plan, BigQuery's
dry run, a Postgres or Vertica plan cost. Never a guess from the SQL.

**We never estimate a query just to weigh it.** An `EXPLAIN` in front of every query would add a
warehouse round trip to every run to save a little room on some of them. A query is weighed only by
an estimate somebody already asked for: the editor's **Estimate cost** box, or MCP's
ask-before-you-spend line. That estimate is kept in Redis for 15 minutes, keyed by the data source
and the query text, so the run that follows a "Run it" is weighed by it. A query nobody estimated
weighs one.

**And no query may weigh more than its kind could ever hold.** We found this one on our own test
install. An agent's 150 MB query, at 50 MB a slot, weighed four slots, in a pool where AI clients
could hold at most one. Nothing was wrong with the pool. That query would simply have waited forever
for room that could never exist. The weight is now capped at what its kind may hold in an empty pool.
The capped query still takes everything its kind may have, which is the right answer for the heaviest
query of the day.

## Seeing it

A limit nobody can see is a support ticket. Each data source's page shows its pool as it is now:
"3 of 8 slots in use", and how much people, refreshes, notebooks and agents each hold. **Admin →
Query Pools** lists every pool, the sources that share it, and every query holding a slot (who, for
what, and how many slots). It refreshes every five seconds and reads only Redis, never the
warehouse, so it is the page to keep open while somebody's query waits.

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
- **It counts queries, not connections or bytes.** Weights bring it closer to load, but only for
  queries somebody estimated.
- **It trusts one Redis.** The lock and the leases are as correct as Redis is consistent, which for
  the single Redis SQLDesk runs is what you want. A partitioned Redis cluster would need a different
  lock.
- **It is not your warehouse's own control.** Keep Trino resource groups and Snowflake's
  concurrency settings. They see everything that reaches the warehouse; a pool sees what SQLDesk
  sends, and decides who gets it.

## Try it

Pools are in SQLDesk 0.8 and later; weighing by cost and the live view are in the next 0.8 release.
Set `SQLDESK_QUERY_POOLS`, or a data source's **Query slots** under Additional Settings, and open
**Admin → Query Pools**. The [administration guide](/guide/administration.html#pools) has every
setting, and the code is short enough to read in one sitting: `sqldesk/pools.py`, and
`_take_a_slot` in `sqldesk/tasks/queries/execution.py`.
