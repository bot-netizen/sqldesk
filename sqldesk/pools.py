"""
How much work a resource may be given at once, whatever the workers are doing.

Concurrency here has always been an accident of deployment: `WORKERS_COUNT`
processes times however many replicas happen to be running is how many queries
execute at once, and the only way to change what a warehouse is subjected to
is to change the deployment. An autoscaler moving replicas while a query runs
changes it again without anybody asking.

A pool is a ceiling that does not move when the workers do. It lives in Redis,
which every worker already shares, and is checked at the moment work begins.

**A pool is named, and a data source points at one.** The first draft of this
keyed the budget to the data source, which cannot express the case it most
needs to: `prod-readonly` and `prod-analytics` are two rows here and one
machine. Cap each at eight and the machine is handed sixteen. Every data
source gets a pool of its own by default, so nothing needs configuring; two
sources share a budget by naming the same pool.

A pool need not be a database. A rate-limited HTTP connector is the same kind
of scarce, and so is anything else somebody decides to protect.

**One query is one slot.** Weighing queries by the engine's estimate was
tried and taken out before release: it applied only to queries somebody had
estimated, which made the number on the page hard to explain for little
gain. A slot is a query running.

**Where a pool's size comes from**, in order: a shared pool set by the
deployment (`SQLDESK_QUERY_POOLS`, read-only in the app); a shared pool made
on Admin -> Query Pools (kept in the organization's settings and cached in
Redis, so a query reads its size with one GET); a data source's own slots;
and, for a source whose pool is on with no size of its own, the default on
Settings -> General.

This is `streams/slots.py` generalised, and it keeps that module's two good
properties:

**A holder expires on its own**, and is renewed while the work runs. Nothing
depends on a worker surviving long enough to give its slot back -- a killed
process, a drained node, an OOM all end the same way, with the slot free
shortly after.

**The count is taken under a short lock**, because "is there room" is asked by
several processes at once and a count that two of them pass simultaneously is
a ceiling that does not cap.
"""

import json
import logging
import re
import threading
import time

from sqldesk import redis_connection, settings

logger = logging.getLogger(__name__)

#: One Redis hash per pool. Kept separate rather than one hash for everything
#: so that reading a busy pool does not read every other pool with it.
KEY_PREFIX = "pool:"
LOCK_PREFIX = "pool:lock:"

#: The lock spans one read and one write. A second is generous; what it is
#: really for is making sure a process that dies holding it does not stop
#: everybody else acquiring for ever.
LOCK_SECONDS = 1

#: How long to wait for the lock before giving up. A refusal says "try again";
#: blocking longer than this is worse than refusing.
LOCK_WAIT_SECONDS = 2

#: The last hour, as the pages show it: one sample a minute of what each pool
#: in use holds, and a count of refusals a minute. Redis only, written by the
#: minute's `sample_pools` and by `take`, so seeing it costs the database
#: nothing. Pools somebody used this hour are kept in KNOWN_KEY, scored by
#: when, so the sample never has to ask the database which pools exist.
HISTORY_MINUTES = 60
KNOWN_KEY = "pool:known"
SAMPLES_PREFIX = "pool:samples:"
REFUSED_PREFIX = "pool:refused:"

#: A data source's switch: on, its own pool caps it; off, it has no limit
#: whatever else is configured. Unset is an install from before the switch,
#: read as it always was -- its own `query_slots` if it has them, else the
#: install's default.
ENABLED_OPTION = "pool_enabled"

#: What a pool switched on with no slots of its own starts with.
DEFAULT_SLOTS = 8

#: Unlimited. The default, so that upgrading does not suddenly cap an install
#: that has been running a nightly batch of thirty refreshes for a year.
NO_LIMIT = 0

#: A pool an administrator set to 0: it takes no new work. The kill switch
#: for a warehouse in trouble -- the data source keeps its queries,
#: dashboards, schema and permissions, and is simply given nothing new to do.
#:
#: Not NO_LIMIT, though both are written "0". `SQLDESK_QUERY_SLOTS_DEFAULT=0`
#: means nobody configured anything, which must stay unlimited; a 0 typed on a
#: named pool or on a data source's own Query slots is somebody deciding. Until
#: this existed both meant unlimited, and an administrator who typed 0 to stop
#: a warehouse removed its limit instead.
STOPPED = -1

#: What each kind of work may take of a pool, as `(floor, ceiling)` percentages.
#:
#: The floor is reserved: other work may borrow it while it is idle and must
#: give it back the moment it is wanted. The ceiling is the most this kind may
#: hold even when the pool is otherwise empty.
#:
#: Both halves are load-bearing. Floors without borrowing waste the warehouse
#: -- a reserved slot nobody is using is money burning. Borrowing without
#: floors lets whatever is busiest take everything, and the dashboard somebody
#: is presenting from stalls behind a refresh storm.
#:
#: **`mcp`'s floor of zero is the point of the whole table.** An agent may use
#: capacity that is idle and may never take the last slot. There is no way to
#: say that with queues and worker counts, and it is the rule that matters
#: more every month.
#:
#: The design named `alerts` as a kind of its own. It is not one here, and
#: deliberately: an alert does not run a query, it evaluates after one has
#: run, and the query behind it is a scheduled refresh like any other. A share
#: that never matches anything is worse than no share.
#:
#: **Order is priority**, most important first, and it decides whose floor is
#: held back from whom. A floor can only be kept by refusing somebody, because
#: nothing here preempts a query that is already running -- so holding
#: capacity back from *every* kind would idle a pool to protect work that may
#: never arrive. Instead a kind must leave room for the floors above it and
#: may borrow freely from the ones below: interactive work can fill the pool,
#: and an agent must leave everyone else's floor alone. That is the asymmetry
#: the feature exists for -- the floors protect people from agents, not agents
#: from people.
#: What each kind of work is guaranteed of every pool, in percent, in
#: priority order. Set on Admin -> Query Pools (kept in the organization's
#: settings, cached with the pool sizes); these are the defaults. A free slot
#: goes to whoever asks, except one still guaranteed to a kind above: that is
#: the only way a guarantee holds without stopping running queries, and it is
#: why an agent (0%, last) only ever uses capacity nobody above it needs.
GUARANTEES = {
    "interactive": 50,
    "scheduled": 25,
    "notebook": 10,
    "mcp": 0,
}
GUARANTEES_SETTING = "query_pool_guarantees"
#: A pool's own guarantees, `{pool name: {kind: percent}}`, for a pool that
#: should not be shared the default way -- one that serves mostly agents,
#: say. Keyed by name, so it works the same for a source's own pool, a
#: shared one, or one the deployment set.
POOL_GUARANTEES_SETTING = "query_pool_guarantees_by_pool"

#: The table as `{kind: (floor, ceiling)}`. A deployment can still set both
#: halves (`SQLDESK_QUERY_POOL_SHARES`); made in the app, the ceiling is the
#: whole pool -- what a kind may reach is decided by the guarantees above it.
SHARES = {kind: (floor, 100) for kind, floor in GUARANTEES.items()}

#: What work that named no kind counts as. Interactive, because a person is
#: the thing most likely to be waiting for it.
DEFAULT_FEATURE = "interactive"

#: A notebook's SQL cell. A query against a warehouse like any other, drawing
#: on the notebooks' share rather than on the one people at a dashboard need.
NOTEBOOK = "notebook"


def guarantees(pool=None):
    """
    `({kind: percent}, where set)` for `pool`, or the default with no pool:
    "pool" for one set for that pool, then the default's "deployment",
    "app" or "default".
    """
    if pool is not None:
        own = (config().get("by_pool") or {}).get(pool)
        if own:
            return {kind: int(own.get(kind, 0)) for kind in GUARANTEES}, "pool"
    if settings.QUERY_POOL_SHARES:
        return {kind: floor for kind, (floor, _) in settings.QUERY_POOL_SHARES.items()}, "deployment"
    made = config().get("guarantees")
    if made:
        return {kind: int(made.get(kind, 0)) for kind in GUARANTEES}, "app"
    return dict(GUARANTEES), "default"


def share_table(pool=None):
    """`{kind: (floor, ceiling)}` in priority order, for `pool`: one GET per decision."""
    made, set_in = guarantees(pool)
    if set_in == "deployment":
        return settings.QUERY_POOL_SHARES
    return {kind: (made[kind], 100) for kind in GUARANTEES}


def shares(feature, table=None):
    """This kind's `(floor, ceiling)` percentages, or the default's."""
    table = table or share_table()
    return table.get(feature) or table.get(DEFAULT_FEATURE) or (0, 100)


def set_guarantees(org, made, pool=None):
    """
    Keep the guarantees an administrator set: the default with no pool, or
    `pool`'s own. `made` None drops a pool's own, so it follows the default.
    """
    from sqlalchemy.orm.attributes import flag_modified

    if pool is None:
        org.settings[GUARANTEES_SETTING] = {kind: int(made[kind]) for kind in GUARANTEES}
    else:
        by_pool = dict((org.settings or {}).get(POOL_GUARANTEES_SETTING) or {})
        if made is None:
            by_pool.pop(pool, None)
        else:
            by_pool[pool] = {kind: int(made[kind]) for kind in GUARANTEES}
        org.settings[POOL_GUARANTEES_SETTING] = by_pool
    flag_modified(org, "settings")
    forget_config()


def _slots(percent, limit):
    """A percentage of a pool, rounded down -- a floor must not over-promise."""
    return (percent * limit) // 100


def _key(pool):
    return "{}{}".format(KEY_PREFIX, pool)


class _Lock:
    def __init__(self, pool):
        self.key = "{}{}".format(LOCK_PREFIX, pool)
        self.held = False

    def __enter__(self):
        deadline = time.monotonic() + LOCK_WAIT_SECONDS
        while time.monotonic() < deadline:
            try:
                if redis_connection.set(self.key, "1", ex=LOCK_SECONDS, nx=True):
                    self.held = True
                    return self
            except Exception:
                logger.warning("could not reach Redis for the pool lock", exc_info=True)
                return self
            time.sleep(0.02)
        return self

    def __exit__(self, *_):
        if self.held:
            try:
                redis_connection.delete(self.key)
            except Exception:
                logger.warning("could not release the pool lock", exc_info=True)
        return False


def _text(value):
    return value.decode("utf-8") if isinstance(value, bytes) else value


def pool_for(data_source):
    """
    The pool this data source draws from.

    Its own by default, which makes the out-of-the-box behaviour a per-source
    ceiling. Naming a pool explicitly is how two sources on one warehouse come
    to share a budget.
    """
    named = (data_source.options or {}).get("query_pool")
    if isinstance(named, str) and named.strip():
        return named.strip()
    return "ds:{}".format(data_source.id)


#: The shared pools made in the app and each organization's default size,
#: cached together: one GET per lookup, rebuilt from Postgres on a miss, and
#: dropped whenever an administrator changes either.
CONFIG_KEY = "pool:config"
CONFIG_TTL = 300
#: Where an organization keeps the shared pools made in the app,
#: `{name: slots}` -- at the top of its settings rather than among the
#: general ones, so saving Settings -> General never writes over them.
SHARED_SETTING = "query_pools"
#: A shared pool's name: what Redis keys it by and what a data source names.
NAME_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")


def _config_from_db():
    from sqldesk.models import Organization

    shared, defaults, made, by_pool = {}, {}, None, {}
    for org in Organization.query.order_by(Organization.id).all():
        if made is None and (org.settings or {}).get(GUARANTEES_SETTING):
            made = dict(org.settings[GUARANTEES_SETTING])
        for name, own in ((org.settings or {}).get(POOL_GUARANTEES_SETTING) or {}).items():
            by_pool.setdefault(name, dict(own))
        for name, slots in ((org.settings or {}).get(SHARED_SETTING) or {}).items():
            try:
                shared[name] = int(slots)
            except (TypeError, ValueError):
                logger.warning("shared pool %s has an unreadable size", name)
        try:
            defaults[str(org.id)] = max(1, int(org.get_setting("query_pool_default_slots") or DEFAULT_SLOTS))
        except (TypeError, ValueError):
            defaults[str(org.id)] = DEFAULT_SLOTS
    return {"shared": shared, "defaults": defaults, "guarantees": made, "by_pool": by_pool}


def config():
    """`{"shared": {name: slots}, "defaults": {org id: slots}}`, from Redis or rebuilt."""
    try:
        raw = redis_connection.get(CONFIG_KEY)
        if raw:
            return json.loads(raw)
    except Exception:
        logger.warning("could not read the pool configuration from Redis", exc_info=True)
    value = _config_from_db()
    try:
        redis_connection.set(CONFIG_KEY, json.dumps(value), ex=CONFIG_TTL)
    except Exception:
        logger.warning("could not cache the pool configuration", exc_info=True)
    return value


def forget_config():
    """After an administrator changes a shared pool or the default size."""
    try:
        redis_connection.delete(CONFIG_KEY)
    except Exception:
        logger.warning("could not drop the cached pool configuration", exc_info=True)


def default_slots(org_id):
    """The size of a pool that is on with no size of its own (Settings -> General)."""
    return config()["defaults"].get(str(org_id)) or DEFAULT_SLOTS


def shared_size(name):
    """`(size, "deployment" | "app")` for a shared pool, or None for a name nobody defined."""
    if name in settings.QUERY_POOLS:
        return settings.QUERY_POOLS[name], "deployment"
    if name.startswith("ds:"):
        return None
    size = config()["shared"].get(name)
    return (size, "app") if size is not None else None


def budget(pool, data_source=None):
    """
    How many slots this pool has, `STOPPED`, or `NO_LIMIT`.

    A shared pool's size is set in one place -- the deployment or Admin ->
    Query Pools -- so no data source can quietly resize a budget another is
    relying on. A source's own slots apply only to the pool it made for
    itself.
    """
    if data_source is not None and switched_off(data_source):
        # The administrator's switch on the source wins over any pool it
        # would otherwise draw from: off is "no limit here".
        return NO_LIMIT

    shared = shared_size(pool)
    if shared is not None:
        return STOPPED if shared[0] == 0 else max(NO_LIMIT, shared[0])

    if data_source is not None and pool == "ds:{}".format(data_source.id):
        own = (data_source.options or {}).get("query_slots")
        if own is None:
            # On with no size of its own: the default from Settings. Never
            # switched (an install from before the switch): as it was.
            return default_slots(data_source.org_id) if switched_on(data_source) else settings.QUERY_SLOTS_DEFAULT
        try:
            own = int(own)
            # 0 is somebody stopping this source; below it is a value the
            # form never sends, read as no limit rather than a block.
            return STOPPED if own == 0 else max(NO_LIMIT, own)
        except (TypeError, ValueError):
            logger.warning("data source %s has an unreadable query_slots", data_source.id)

    # A shared pool nobody defined: the default for a source that is on.
    if data_source is not None and switched_on(data_source):
        return default_slots(data_source.org_id)
    return settings.QUERY_SLOTS_DEFAULT


def pool_kind(name):
    """Where a pool's size is set: `own` (its data source), `app`, `deployment`, or `undefined`."""
    if name.startswith("ds:"):
        return "own"
    shared = shared_size(name)
    return shared[1] if shared else "undefined"


def set_shared(org, name, slots):
    """Make or resize a shared pool kept in `org`'s settings."""
    from sqlalchemy.orm.attributes import flag_modified

    kept = dict((org.settings or {}).get(SHARED_SETTING) or {})
    kept[name] = int(slots)
    org.settings[SHARED_SETTING] = kept
    flag_modified(org, "settings")
    forget_config()


def remove_shared(org, name):
    from sqlalchemy.orm.attributes import flag_modified

    kept = dict((org.settings or {}).get(SHARED_SETTING) or {})
    kept.pop(name, None)
    org.settings[SHARED_SETTING] = kept
    by_pool = dict((org.settings or {}).get(POOL_GUARANTEES_SETTING) or {})
    by_pool.pop(name, None)
    org.settings[POOL_GUARANTEES_SETTING] = by_pool
    flag_modified(org, "settings")
    forget_config()


def _switch(data_source):
    value = (data_source.options or {}).get(ENABLED_OPTION)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return value if isinstance(value, bool) else None


def switched_on(data_source):
    return _switch(data_source) is True


def switched_off(data_source):
    """Off only when somebody turned it off: unset is an install from before the switch."""
    return (data_source.options or {}).get(ENABLED_OPTION) is not None and _switch(data_source) is False


def held(pool, now=None):
    """
    `{holder: (weight, feature, owner)}` for everything occupying this pool.

    Expired entries are dropped as they are read rather than by a sweeper: the
    only moment the answer has to be right is when somebody is asking, and
    that is the moment this runs.
    """
    now = now or time.time()
    try:
        raw = redis_connection.hgetall(_key(pool)) or {}
    except Exception:
        logger.warning("could not read pool %s", pool, exc_info=True)
        return {}

    live, stale = {}, []
    for key, value in raw.items():
        holder = _text(key)
        parts = _text(value).split(":", 3)
        try:
            expires, weight = float(parts[0]), int(parts[1])
            if expires > now:
                feature = (parts[2] if len(parts) > 2 else "") or DEFAULT_FEATURE
                live[holder] = (weight, feature, (parts[3] if len(parts) > 3 else "") or None)
            else:
                stale.append(holder)
        except (IndexError, TypeError, ValueError):
            stale.append(holder)

    if stale:
        try:
            redis_connection.hdel(_key(pool), *stale)
        except Exception:
            logger.warning("could not drop expired holders from pool %s", pool, exc_info=True)
    return live


def in_use(pool, now=None):
    """Total weight held, which is what a budget is measured against."""
    return sum(entry[0] for entry in held(pool, now).values())


def in_use_by(pool, now=None):
    """`{feature: weight}` -- what each kind of work is holding."""
    counted = {}
    for weight, feature, _ in held(pool, now).values():
        counted[feature] = counted.get(feature, 0) + weight
    return counted


def room_for(feature, taken, limit, table=None):
    """
    How much of this pool this kind of work may take right now.

    Everything other kinds are *entitled to* is subtracted first -- what they
    hold, or their floor, whichever is larger. That is what makes a floor a
    promise rather than a suggestion: capacity reserved for interactive work
    stays reserved while an agent is borrowing the rest of the pool, so the
    moment somebody opens a dashboard there is room for it.

    Then the kind's own ceiling applies, which is what stops the pool being
    emptied by whatever happens to be busiest.
    """
    table = table or share_table()
    order = list(table)
    mine = taken.get(feature, 0)
    above = order.index(feature) if feature in order else len(order)

    # What is held by everything, plus the unused floor of anything that
    # outranks this kind. Work below it in the order is not reserved against:
    # its floor is borrowable, because nothing here can take a slot back from
    # a query already running and a floor held for work that never arrives is
    # a pool idling for nothing.
    held_by_others = sum(w for f, w in taken.items() if f != feature)
    reserved_above = 0
    for other in order[:above]:
        floor, _ = shares(other, table)
        reserved_above += max(0, _slots(floor, limit) - taken.get(other, 0))

    _, ceiling = shares(feature, table)
    by_ceiling = _slots(ceiling, limit) - mine
    by_pool = limit - held_by_others - mine - reserved_above
    return max(0, min(by_ceiling, by_pool))


def acquire(pool, holder, weight=1, owner=None, limit=None, ttl=None, now=None, feature=None):
    """
    Take room in this pool, or say why there is none.

    Returns None on success and a sentence on refusal -- a sentence because
    somebody reads it. "All 8 slots on warehouse are in use" tells a person
    what to do next; `False` does not.

    Re-acquiring under a holder already present is free and refreshes it. That
    makes the call idempotent, so a retried job does not consume a second slot
    while its first is still counted.
    """
    now = now or time.time()
    weight = max(1, int(weight))
    limit = budget(pool) if limit is None else limit
    ttl = ttl or settings.QUERY_SLOT_TTL_SECONDS
    feature = feature or DEFAULT_FEATURE

    if limit == STOPPED:
        return stopped(pool)

    if limit == NO_LIMIT:
        _write(pool, holder, weight, feature, owner, ttl, now)
        return None

    with _Lock(pool) as lock:
        if not lock.held:
            return "Could not check the limit on {} just now. Try again.".format(pool)

        entries = held(pool, now)
        if holder in entries:
            _write(pool, holder, weight, feature, owner, ttl, now)
            return None

        taken = {}
        for w, f, _ in entries.values():
            taken[f] = taken.get(f, 0) + w
        used = sum(taken.values())

        if weight > room_for(feature, taken, limit, share_table(pool)):
            # Named numbers, because "it is busy" is not something anybody can
            # act on and this message reaches a person. The kind is named too,
            # because being refused at 3 of 8 only makes sense once you know
            # the rest is reserved for something else.
            return "{} of {} slots on {} are in use, and {} work may take no more. Try again shortly.".format(
                used, limit, pool, feature
            )

        _write(pool, holder, weight, feature, owner, ttl, now)
        return None


def stopped(pool):
    """What a refusal on a stopped pool says."""
    return (
        "Nothing new runs on {}: an administrator set its query slots to 0. "
        "It runs again when they raise it.".format(pool)
    )


def take(pool, holder, weight=1, owner=None, limit=None, feature=None, wait=None):
    """
    Wait briefly for room, then give up and say so. None once there is room,
    or the sentence to show.

    What a worker calls when work is about to start -- a query, a notebook
    cell -- so both take a slot on the same terms. The wait is short on
    purpose (`SQLDESK_QUERY_SLOT_WAIT_SECONDS`): a worker blocked here is a
    worker doing nothing, and telling somebody the warehouse is busy in a few
    seconds beats holding a process for a minute to discover it.

    An unlimited pool records nothing, and a stopped one refuses at once:
    waiting would not change either answer.
    """
    limit = budget(pool) if limit is None else limit
    if limit == NO_LIMIT:
        return None
    if limit == STOPPED:
        note_refused(pool)
        return stopped(pool)

    deadline = time.time() + (settings.QUERY_SLOT_WAIT_SECONDS if wait is None else wait)
    while True:
        refusal = acquire(pool, holder, weight=weight, owner=owner, limit=limit, feature=feature)
        if refusal is None:
            return None
        if time.time() >= deadline:
            # Counted once per query refused, not once per try while it waited.
            note_refused(pool)
            return refusal
        time.sleep(0.25)


def keep(pool, holder, limit):
    """
    Hold a slot for as long as its work runs: renew it from a daemon thread,
    a third of the way through each lifetime, so two renewals have to be
    missed before a running query loses it.

    Returns the event that stops the renewing. Daemon, so it is never the
    reason a worker will not exit: if the process is going down, the slot
    expiring on its own is exactly the right outcome.
    """
    stop = threading.Event()
    if limit in (NO_LIMIT, STOPPED):
        stop.set()
        return stop

    every = max(1, settings.QUERY_SLOT_TTL_SECONDS // 3)

    def renewing():
        while not stop.wait(every):
            try:
                renew(pool, holder)
            except Exception:
                logger.warning("could not renew the slot for %s", holder, exc_info=True)

    threading.Thread(target=renewing, name="pool-renew", daemon=True).start()
    return stop


def renew(pool, holder, now=None):
    """Keep a holder alive while its work is still running."""
    current = held(pool, now).get(holder)
    if current is None:
        return
    weight, feature, owner = current
    _write(pool, holder, weight, feature, owner, settings.QUERY_SLOT_TTL_SECONDS, now or time.time())


def _write(pool, holder, weight, feature, owner, ttl, now):
    try:
        pipe = redis_connection.pipeline()
        pipe.hset(
            _key(pool),
            str(holder),
            "{}:{}:{}:{}".format(now + ttl, weight, feature or DEFAULT_FEATURE, owner or ""),
        )
        # In use this hour, so the minute's sample looks at it.
        pipe.zadd(KNOWN_KEY, {pool: now})
        pipe.execute()
    except Exception:
        logger.warning("could not record %s in pool %s", holder, pool, exc_info=True)


def _minute(now):
    return int(now // 60)


def note_refused(pool, now=None):
    """One more query refused on this pool, this minute. Kept an hour."""
    now = now or time.time()
    key = "{}{}:{}".format(REFUSED_PREFIX, pool, _minute(now))
    try:
        pipe = redis_connection.pipeline()
        pipe.incr(key)
        pipe.expire(key, (HISTORY_MINUTES + 2) * 60)
        pipe.zadd(KNOWN_KEY, {pool: now})
        pipe.execute()
    except Exception:
        logger.warning("could not count a refusal on pool %s", pool, exc_info=True)


def sample_pools(now=None):
    """
    Once a minute: what each pool used this hour holds, by kind of work.

    Redis only -- the pools come from KNOWN_KEY, not the database -- so it
    costs one read of each busy pool's hash a minute. A pool nobody has used
    for an hour drops out, and its history with it.
    """
    now = now or time.time()
    cutoff = now - HISTORY_MINUTES * 60
    try:
        redis_connection.zremrangebyscore(KNOWN_KEY, 0, cutoff)
        pools = [_text(p) for p in redis_connection.zrangebyscore(KNOWN_KEY, cutoff, "+inf")]
    except Exception:
        logger.warning("could not list the pools to sample", exc_info=True)
        return 0
    for pool in pools:
        sample = json.dumps({"m": _minute(now), "by": in_use_by(pool, now)})
        key = SAMPLES_PREFIX + pool
        try:
            pipe = redis_connection.pipeline()
            pipe.rpush(key, sample)
            pipe.ltrim(key, -HISTORY_MINUTES, -1)
            pipe.expire(key, (HISTORY_MINUTES + 2) * 60)
            pipe.execute()
        except Exception:
            logger.warning("could not sample pool %s", pool, exc_info=True)
    return len(pools)


def history(pool, now=None):
    """
    The last hour, oldest first: one `{kind: weight}` a minute, and refusals a
    minute. A minute nobody sampled is empty -- nothing was held.
    """
    now = now or time.time()
    current = _minute(now)
    minutes = range(current - HISTORY_MINUTES + 1, current + 1)
    by_minute = {}
    try:
        for raw in redis_connection.lrange(SAMPLES_PREFIX + pool, 0, -1):
            entry = json.loads(_text(raw))
            by_minute[entry["m"]] = entry.get("by") or {}
        counts = redis_connection.mget(["{}{}:{}".format(REFUSED_PREFIX, pool, m) for m in minutes])
    except Exception:
        logger.warning("could not read the history of pool %s", pool, exc_info=True)
        return [{} for _ in minutes], [0 for _ in minutes]
    return [by_minute.get(m, {}) for m in minutes], [int(_text(c) or 0) if c else 0 for c in counts]


def release(pool, holder):
    try:
        redis_connection.hdel(_key(pool), str(holder))
    except Exception:
        logger.warning("could not release %s from pool %s", holder, pool, exc_info=True)


def _holder(holder, weight, feature, owner):
    """One entry in a pool, as the admin page shows it."""
    return {"holder": holder, "weight": weight, "feature": feature, "owner": owner}


def overview(data_sources, now=None, unused=()):
    """
    Every pool these data sources draw from, and what is holding it right now
    -- and the shared pools in `unused`, which no data source has joined yet,
    so a pool somebody has just made is on the page before anything uses it.

    "3 of 8 slots on Warehouse" -- the question a person asks when a query is
    waiting, which until now had an answer only in Redis. Read from Redis and
    the data sources' own settings; never the warehouse, so the page can be
    refreshed every few seconds while somebody waits.
    """
    now = now or time.time()
    by_pool = {}
    for source in data_sources:
        name = pool_for(source)
        entry = by_pool.setdefault(name, {"name": name, "data_sources": [], "_source": source})
        entry["data_sources"].append({"id": source.id, "name": source.name, "paused": bool(source.paused)})
    for name in unused:
        by_pool.setdefault(name, {"name": name, "data_sources": [], "_source": None})

    pools = []
    for name, entry in sorted(by_pool.items()):
        table = share_table(name)
        limit = budget(name, entry.pop("_source"))
        is_stopped = limit == STOPPED
        sized = limit if limit and limit > 0 else None
        holders = held(name, now)
        in_use_now = sum(weight for weight, _, _ in holders.values())
        features = {}
        for kind in table:
            floor, _ = shares(kind, table)
            features[kind] = {
                "in_use": 0,
                "floor": _slots(floor, sized) if sized else None,
                # What it may reach in an empty pool: its ceiling, less what
                # is guaranteed to the kinds above it.
                "ceiling": room_for(kind, {}, sized, table) if sized else None,
            }
        for weight, feature, _ in holders.values():
            features.setdefault(feature, {"in_use": 0, "floor": None, "ceiling": None})
            features[feature]["in_use"] += weight
        # The last hour, only where something is counted: a pool with a limit,
        # or a stopped one (refusals). An unlimited pool records nothing.
        usage, refused = history(name, now) if (sized or is_stopped) else (None, None)
        entry.update(
            {
                "set_in": pool_kind(name),
                # How this pool is shared: its own, or the default.
                "guarantees": [{"kind": kind, "percent": percent} for kind, percent in guarantees(name)[0].items()],
                "guarantees_own": guarantees(name)[1] == "pool",
                # 0 for a stopped pool, None for an unlimited one: the page
                # must not show a stopped warehouse as having no limit.
                "limit": 0 if is_stopped else sized,
                "stopped": is_stopped,
                "history": usage if sized else None,
                "refused": refused,
                "refused_last_hour": sum(refused) if refused else None,
                "in_use": in_use_now,
                "features": features,
                "holders": sorted(
                    (_holder(holder, weight, feature, owner) for holder, (weight, feature, owner) in holders.items()),
                    key=lambda h: (-h["weight"], h["holder"]),
                ),
            }
        )
        pools.append(entry)
    return pools
