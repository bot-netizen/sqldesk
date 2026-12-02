from datetime import datetime, timedelta, timezone

from funcy import flatten
from rq import Queue, Worker
from rq.job import Job
from rq.registry import StartedJobRegistry
from sqlalchemy import desc, func

from sqldesk import __version__, redis_connection, rq_redis_connection, settings
from sqldesk.models import (
    Dashboard,
    DataSource,
    Event,
    Query,
    QueryResult,
    User,
    Widget,
    db,
)

# The marker a notebook cell writes into its execution event, imported from
# the side that writes it so the two cannot drift.
from sqldesk.notebooks.run import NOTEBOOK_CELL


def get_redis_status():
    info = redis_connection.info()
    return {
        "redis_used_memory": info["used_memory"],
        "redis_used_memory_human": info["used_memory_human"],
    }


def get_object_counts():
    status = {}
    status["queries_count"] = Query.query.count()
    if settings.FEATURE_SHOW_QUERY_RESULTS_COUNT:
        status["query_results_count"] = QueryResult.query.count()
        status["unused_query_results_count"] = QueryResult.unused(settings.QUERY_RESULTS_CLEANUP_MAX_AGE).count()
    status["dashboards_count"] = Dashboard.query.count()
    status["widgets_count"] = Widget.query.count()
    return status


def get_queues_status():
    return {queue.name: {"size": len(queue)} for queue in Queue.all(connection=rq_redis_connection)}


def get_db_sizes():
    database_metrics = []
    queries = [
        [
            "Query Results Size",
            "select pg_total_relation_size('query_results') as size from (select 1) as a",
        ],
        ["SQLDesk DB Size", "select pg_database_size(current_database()) as size"],
    ]
    for query_name, query in queries:
        result = db.session.execute(query).first()
        database_metrics.append([query_name, result[0]])

    return database_metrics


def get_status():
    status = {"version": __version__, "workers": []}
    status.update(get_redis_status())
    status.update(get_object_counts())
    status["manager"] = redis_connection.hgetall("sqldesk:status")
    status["manager"]["queues"] = get_queues_status()
    status["database_metrics"] = {}
    status["database_metrics"]["metrics"] = get_db_sizes()

    return status


def rq_job_ids():
    queues = Queue.all(connection=rq_redis_connection)

    started_jobs = [StartedJobRegistry(queue=q).get_job_ids() for q in queues]
    queued_jobs = [q.job_ids for q in queues]

    return flatten(started_jobs + queued_jobs)


def fetch_jobs(job_ids):
    """
    RQ's jobs for these ids.

    `list()` is load-bearing. `Job.fetch_many` walks `job_ids` **twice** --
    once to queue the pipeline, once to pair the answers back up with the ids
    -- so handing it a generator exhausts it on the first pass and the second
    pairs nothing. It returns an empty list, raises nothing, and the page that
    called it simply shows no rows.
    """
    job_ids = list(job_ids)
    return [
        {
            "id": job.id,
            "name": job.func_name,
            "origin": job.origin,
            "enqueued_at": job.enqueued_at,
            "started_at": job.started_at,
            "meta": job.meta,
        }
        for job in Job.fetch_many(job_ids, connection=rq_redis_connection)
        if job is not None
    ]


def rq_queues():
    return {
        q.name: {
            "name": q.name,
            "started": fetch_jobs(StartedJobRegistry(queue=q).get_job_ids()),
            "queued": len(q.job_ids),
        }
        # `connection=` matters: RQ_REDIS_URL can point somewhere other than
        # REDIS_URL, and without it this reads whatever connection rq happens
        # to have as its default -- which is the app's, where there are no
        # queues at all. `rq_job_ids` above has always passed it; these two did
        # not, so the RQ Status page went blank on exactly the split-Redis
        # setups that need watching most.
        for q in sorted(Queue.all(connection=rq_redis_connection), key=lambda q: q.name)
    }


def describe_job(job):
    return "{} ({})".format(job.id, job.func_name.split(".").pop()) if job else None


def rq_workers():
    return [
        {
            "name": w.name,
            "hostname": w.hostname,
            "pid": w.pid,
            "queues": ", ".join([q.name for q in w.queues]),
            "state": w.state,
            "last_heartbeat": w.last_heartbeat,
            "birth_date": w.birth_date,
            "current_job": describe_job(w.get_current_job()),
            "successful_jobs": w.successful_job_count,
            "failed_jobs": w.failed_job_count,
            "total_working_time": w.total_working_time,
        }
        for w in Worker.all(connection=rq_redis_connection)
    ]


def rq_status():
    return {"queues": rq_queues(), "workers": rq_workers()}


# ---------------------------------------------------------------- overview --
#
# What an admin wants to know while the thing is merely slow: what is running,
# who is asking for the most, and what are we about to run out of. Everything
# below is read at the moment it is asked for -- nothing is accumulated, so
# none of it can be a second source of truth that drifts.

EXECUTE_QUERY = "sqldesk.tasks.queries.execution.execute_query"

#: Above this fraction of a limit, say so.
PRESSURE_WARNING = 0.75


def started_job_ids():
    # A list, not the lazy sequence `flatten` hands back: see `fetch_jobs`,
    # which walks what it is given twice. This is the call site that was
    # getting it wrong, and Running Queries was empty on every install
    # because of it.
    return list(
        flatten([StartedJobRegistry(queue=q).get_job_ids() for q in Queue.all(connection=rq_redis_connection)])
    )


def _elapsed_seconds(started_at):
    """Seconds since an RQ timestamp, which is naive UTC."""
    if started_at is None:
        return None
    if started_at.tzinfo is None:
        started_at = started_at.replace(tzinfo=timezone.utc)
    return max(0.0, (datetime.now(timezone.utc) - started_at).total_seconds())


def _as_id(value):
    """
    A primary key, or None.

    Job metadata is not a database row. An ad-hoc query carries the string
    `"adhoc"` where a saved one carries a number -- `query_results.py` puts it
    there and `execution.py` already knows to step around it -- and handing
    that to an integer primary key raises, which took the whole Running
    Queries page down with it rather than leaving one cell blank.
    """
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _names(model, ids):
    wanted = {one for one in (_as_id(one) for one in ids) if one is not None}
    if not wanted:
        return {}
    return dict(db.session.query(model.id, model.name).filter(model.id.in_(wanted)).all())


def job_ids_for_user(user_id):
    """
    Every job a person started that is running or waiting: what disabling them stops.

    Queries and notebook cells both stamp the person in their meta. Scheduled
    refreshes carry no person and are left alone: they keep the dashboards
    other people read up to date, whoever wrote the query.
    """
    wanted = _as_id(user_id)
    if wanted is None:
        return []
    return [job["id"] for job in fetch_jobs(rq_job_ids()) if _as_id((job.get("meta") or {}).get("user_id")) == wanted]


def get_running_queries():
    """
    The queries executing right now, oldest first.

    From RQ rather than from `events`, and deliberately: a scheduled refresh
    never reaches `events` at all (it goes through `enqueue_query`, not
    `run_query`), and those are exactly the ones that run long unattended.
    `enqueue_query` stamps each job's meta with the query, user and data
    source, so the names cost three lookups however many jobs there are.
    """
    jobs = [job for job in fetch_jobs(started_job_ids()) if job.get("name") == EXECUTE_QUERY]

    metas = [job.get("meta") or {} for job in jobs]
    queries = _names(Query, {m.get("query_id") for m in metas})
    users = _names(User, {m.get("user_id") for m in metas})
    sources = _names(DataSource, {m.get("data_source_id") for m in metas})

    running = []
    for job in jobs:
        meta = job.get("meta") or {}
        running.append(
            {
                "job_id": job["id"],
                "queue": job.get("origin"),
                # Normalised, so an ad-hoc run arrives as nothing rather than
                # as the word "adhoc" -- which the page would otherwise turn
                # into a link to `queries/adhoc`. With no id it says "Ad-hoc",
                # which is what it is.
                "query_id": _as_id(meta.get("query_id")),
                "query_name": queries.get(_as_id(meta.get("query_id"))),
                "user_id": meta.get("user_id"),
                # Scheduled refreshes have no user, which is worth showing as
                # what it is rather than as a blank.
                "user_name": users.get(_as_id(meta.get("user_id"))),
                "data_source": sources.get(_as_id(meta.get("data_source_id"))),
                "scheduled": bool(meta.get("scheduled")),
                "mcp": bool(meta.get("mcp")),
                "started_at": job.get("started_at"),
                "elapsed": _elapsed_seconds(job.get("started_at")),
            }
        )

    return sorted(running, key=lambda r: r["elapsed"] or 0, reverse=True)


def get_postgres_limits():
    row = db.session.execute(
        """
        select (select count(*) from pg_stat_activity) as used,
               (select count(*) from pg_stat_activity where datname = current_database()) as used_here,
               current_setting('max_connections')::int as max
        """
    ).first()
    return {"used": row[0], "used_here": row[1], "max": row[2]}


def _redis_limits(connection):
    memory = connection.info("memory")
    clients = connection.info("clients")
    # maxmemory is 0 when none is configured, which is not a limit of zero.
    maxmemory = memory.get("maxmemory") or None
    return {
        "used_memory": memory.get("used_memory"),
        "max_memory": maxmemory,
        "clients": clients.get("connected_clients"),
    }


def get_redis_limits():
    """
    Both connections, because they can be different servers.

    Reporting one number for "Redis" would be wrong on any split setup, and
    the RQ side is the one that fills up first.
    """
    return {"app": _redis_limits(redis_connection), "rq": _redis_limits(rq_redis_connection)}


def get_storage():
    rows = db.session.execute(
        """
        select pg_database_size(current_database()) as database,
               pg_total_relation_size('query_results') as query_results,
               pg_total_relation_size('events') as events
        """
    ).first()
    return {"database": rows[0], "query_results": rows[1], "events": rows[2]}


def get_activity(org_id, minutes=60, now=None):
    """
    Who has been asking, and how often, over the last `minutes`.

    Read from `events`, so this covers what people ran and not what the
    scheduler ran -- see `get_running_queries`. The two answer different
    questions and the page says so rather than adding them together.

    Two queries: one by person, one by minute. The totals are the minutes
    added up rather than two more counts over the same rows.
    """
    now = now or datetime.now(timezone.utc)
    since = now - timedelta(minutes=minutes)
    in_window = (
        Event.org_id == org_id,
        Event.action == "execute_query",
        Event.created_at >= since,
    )

    counted = func.count().label("executions")
    by_user = (
        db.session.query(User.id, User.name, counted)
        .select_from(Event)
        .join(User, User.id == Event.user_id)
        .filter(*in_window)
        .group_by(User.id, User.name)
        .order_by(desc(counted))
        .all()
    )

    hit = Event.additional_properties["cache"].astext == "hit"
    minute = func.date_trunc("minute", Event.created_at).label("minute")
    per_minute = (
        db.session.query(minute, func.count(), func.count().filter(hit))
        .filter(*in_window)
        .group_by(minute)
        .order_by(minute)
        .all()
    )

    total = sum(n for _, n, _ in per_minute)
    cached = sum(c for _, _, c in per_minute)

    return {
        "window_minutes": minutes,
        "executions": total,
        "from_cache": cached,
        # None rather than 0 when nothing ran: a ratio of no executions is not
        # a cache that is missing everything.
        "cache_hit_ratio": (cached / total) if total else None,
        "people": len(by_user),
        "top_users": [{"id": uid, "name": name, "executions": n} for uid, name, n in by_user[:10]],
        # The hour as `minutes` buckets, oldest first, by this server's clock:
        # [ran on the warehouse, served from cache] each.
        "hour": _by_minute(per_minute, now, minutes),
    }


def _by_minute(rows, now, minutes):
    current = now.replace(second=0, microsecond=0)
    start = current - timedelta(minutes=minutes - 1)
    hour = [[0, 0] for _ in range(minutes)]
    for at, n, c in rows:
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        i = int((at - start).total_seconds() // 60)
        if 0 <= i < minutes:
            hour[i] = [n - c, c]
    return hour


def get_audit(org_id, days=30, limit=10):
    """
    Who has been expensive this month, rather than this hour.

    `get_activity` answers "what is happening now" and is read while something
    is wrong. This answers "where did the month go", which is a different
    question asked at a different time -- and until now nothing read `events`
    as a history at all, though every execution has been written there since
    the fork.

    Counted from the same rows and the same index as the hourly view, so the
    two cannot disagree about what an execution is. A run through the
    scheduler is not in here: `events` records what a person asked for, which
    is what an audit is about.
    """
    since = datetime.now(timezone.utc) - timedelta(days=days)
    where = (
        Event.org_id == org_id,
        Event.action == "execute_query",
        Event.created_at >= since,
    )
    executions = Event.query.filter(*where)
    counted = func.count().label("executions")

    by_user = (
        db.session.query(User.id, User.name, counted)
        .select_from(Event)
        .join(User, User.id == Event.user_id)
        .filter(*where)
        .group_by(User.id, User.name)
        .order_by(desc(counted))
        .limit(limit)
        .all()
    )

    # By data source, which is the half that says *where* the money went: a
    # thousand runs against a cached Postgres and a thousand against a
    # warehouse that bills per scan are not the same month.
    by_source = (
        db.session.query(Event.object_id, counted)
        .filter(*where, Event.object_type == "data_source")
        .group_by(Event.object_id)
        .order_by(desc(counted))
        .limit(limit)
        .all()
    )
    source_names = _names(DataSource, [int(i) for i, _ in by_source if str(i).isdigit()])

    # And by query, so a dashboard refreshing something expensive every minute
    # is visible as itself rather than as its owner's total.
    by_query = (
        db.session.query(Event.additional_properties["query_id"].astext.label("query_id"), counted)
        .filter(*where, Event.additional_properties["query_id"].astext.isnot(None))
        .group_by("query_id")
        .order_by(desc(counted))
        .limit(limit)
        .all()
    )
    query_names = _names(Query, [int(i) for i, _ in by_query if str(i).isdigit()])

    day = func.date_trunc("day", Event.created_at).label("day")
    per_day = db.session.query(day, func.count()).filter(*where).group_by(day).order_by(day).all()

    total = executions.count()
    cached = executions.filter(Event.additional_properties["cache"].astext == "hit").count()
    return {
        "window_days": days,
        "executions": total,
        # None rather than 0 when nothing ran, as the hourly view does: a ratio
        # of no executions is not a cache missing everything.
        "cache_hit_ratio": (cached / total) if total else None,
        "from_cache": cached,
        "top_users": [{"id": uid, "name": name, "executions": n} for uid, name, n in by_user],
        "top_data_sources": [
            {"id": _as_int(i), "name": source_names.get(_as_int(i), "deleted"), "executions": n} for i, n in by_source
        ],
        "top_queries": [_a_query(i, n, query_names) for i, n in by_query],
        "per_day": [[at.date().isoformat(), n] for at, n in per_day],
    }


def _a_query(value, executions, names):
    """
    One row of the by-query breakdown.

    Four cases, and the first version collapsed two of them: a saved query, a
    saved query that has since been deleted, a notebook cell, and a run that
    never had a query at all. The last arrives as the string "adhoc", which
    `int()` cannot read -- so it became `None`, `None` is in no lookup, and
    five ad-hoc runs were reported on the page as a deleted query.
    """
    if value == NOTEBOOK_CELL:
        # Named rather than counted as the editor: a month spent in notebooks
        # and a month spent in the editor are different months, and an audit
        # that cannot tell them apart says less than it looks like it does.
        return {"id": None, "name": "notebook cell", "executions": executions}
    found = _as_int(value)
    if found is None:
        # Reported as itself: somebody running the editor fifty times is real
        # information about a month, and it is not a missing query.
        return {"id": None, "name": "ad-hoc", "executions": executions}
    return {"id": found, "name": names.get(found, "deleted"), "executions": executions}


def _as_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def queue_counts(workers=None):
    """
    How many jobs wait on each queue and how many have started: one LLEN and
    one ZCARD a queue. The overview's gauges need only the counts, where
    `rq_queues` fetches every started job to describe it.

    Given the workers, also how many of them take each queue -- read from
    the worker list already fetched, so it costs nothing more -- and the
    queues a worker serves that nothing has used yet, which RQ does not list.
    """
    counts = {
        q.name: {
            "queued": q.count,
            "started": rq_redis_connection.zcard(StartedJobRegistry(queue=q).key),
        }
        for q in Queue.all(connection=rq_redis_connection)
    }
    if workers is not None:
        for queue in counts.values():
            queue["workers"] = 0
        for worker in workers:
            for name in worker.queue_names():
                counts.setdefault(name, {"queued": 0, "started": 0, "workers": 0})["workers"] += 1
    return dict(sorted(counts.items()))


def worker_counts(workers=None):
    if workers is None:
        workers = Worker.all(connection=rq_redis_connection)
    return {"total": len(workers), "busy": len([w for w in workers if w.state == "busy"])}


def get_gauges():
    """
    The overview's gauges, read from Redis only, for the refresh every few
    seconds: the queues (waiting, running, and the workers that take each),
    the workers, and both Redis servers' memory.
    """
    workers = Worker.all(connection=rq_redis_connection)
    return {
        "queues": queue_counts(workers),
        "workers": worker_counts(workers),
        "redis": get_redis_limits(),
    }


def get_attention(org_id, workers):
    """
    What an administrator should know about before anything else, from what
    is already configured: no worker, no mail, a source paused, a pool set to
    0. Each is a fact about settings or a row, never a guess about load.
    """
    from sqldesk import pools
    from sqldesk.query_runner import query_runners

    items = []
    if not workers["total"]:
        items.append(
            {"level": "fix", "kind": "workers", "text": "No worker is running: queries wait until one starts."}
        )
    if not settings.email_server_is_configured():
        items.append(
            {"level": "fix", "kind": "mail", "text": "Mail isn’t set up: alerts and invitations can’t be sent."}
        )
    stopped = {}
    for source in DataSource.query.filter(DataSource.org_id == org_id).order_by(DataSource.name):
        if source.paused:
            items.append(
                {
                    "level": "note",
                    "kind": "paused",
                    "text": "{} is paused{}".format(
                        source.name, ": {}".format(source.pause_reason) if source.pause_reason else ""
                    ),
                    "data_source_id": source.id,
                }
            )
        if getattr(query_runners.get(source.type), "streams_only", False):
            continue  # consumed rather than queried: no pool applies
        pool = pools.pool_for(source)
        if pool not in stopped and pools.budget(pool, source) == pools.STOPPED:
            stopped[pool] = source.name if pool.startswith("ds:") else pool
    for name in stopped.values():
        items.append({"level": "note", "kind": "stopped", "text": "{}’s query pool is stopped: 0 slots".format(name)})
    return items


def get_overview(org_id):
    """
    The whole overview, once a minute: the gauges, Postgres, storage, the
    last hour of executions, and what needs attention.
    """
    overview = get_gauges()
    overview["limits"] = {"postgres": get_postgres_limits(), "redis": overview.pop("redis")}
    overview["storage"] = get_storage()
    overview["activity"] = get_activity(org_id)
    overview["attention"] = get_attention(org_id, overview["workers"])
    return overview
