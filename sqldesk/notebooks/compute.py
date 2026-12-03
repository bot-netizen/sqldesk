"""
Where a notebook's code runs: Local Python, or one Spark Connect data source.

Chosen per notebook and kept in `notebook.options["compute"]` -- a data source
id, or nothing for Local Python. SQL cells are not part of it: they run on
their own data source either way.

**Who may use a cluster is its data source's groups.** Not a new permission:
a cluster is a data source so that the permission it needs is the one every
admin already knows how to set. Running code on it is like running a query,
so it takes a group that is not view-only.

What is remembered about a cluster -- the Spark version it last reported, how
long its last session took to start -- is kept in Redis rather than on the
data source, because it is an observation and not a setting: the cluster can
be upgraded under us, and the next Test connection or session start says so.
"""

import logging

from sqldesk import models, redis_connection

logger = logging.getLogger(__name__)

LOCAL = "local"
SPARK = "spark"
LOCAL_NAME = "Local Python"

#: Why a notebook cannot use the compute it has, said to the person who
#: chose it or who opened it later.
NOT_YOURS = "Your groups can't use this one. An admin can add you on its data source page."
GONE = (
    "This notebook's compute was a Spark cluster that has since been deleted. "
    "Choose its compute again, at the top of the page."
)
#: What the compute chip says for it.
GONE_NAME = "A deleted cluster"

#: The Spark version a cluster last reported, from Test connection or a
#: session start. Kept a month: long enough that the compute menu has it, short
#: enough that a cluster nobody uses stops claiming a version.
VERSION_KEY = "notebook:compute:{}:spark-version"
VERSION_TTL = 30 * 24 * 3600

#: How long the last session on this compute took to start, in seconds --
#: "usually 40 s" on the page while one starts. Per compute and not per
#: notebook: it is the cluster that is slow or quick, whichever notebook asks.
START_KEY = "notebook:compute:{}:start-seconds"
START_TTL = 30 * 24 * 3600


class Unusable(Exception):
    """This notebook's compute cannot be used, by this person or at all. Carries the sentence."""


def _key_part(data_source_id):
    return LOCAL if data_source_id is None else str(data_source_id)


def chosen_id(notebook):
    """The data source id this notebook's code runs on, or None for Local Python."""
    found = (notebook.options or {}).get("compute")
    if found in (None, "", LOCAL):
        return None
    try:
        return int(found)
    except (TypeError, ValueError):
        return None


def source_of(notebook):
    """
    The Spark Connect data source this notebook runs on, or None for Local
    Python. Raises `Unusable` when the one chosen is not there any more.
    """
    wanted = chosen_id(notebook)
    if wanted is None:
        return None
    # By primary key, so the session's identity map answers the second time:
    # this is asked once per cell when a notebook is drawn. The organisation
    # is checked here instead of in the WHERE.
    found = models.DataSource.query.get(wanted)
    if found is None or found.org_id != notebook.org_id or not found.compute_only:
        raise Unusable(GONE)
    return found


def is_spark(notebook):
    """Whether this notebook's code runs on a cluster -- including one since deleted."""
    return chosen_id(notebook) is not None


def usable(source, user):
    """Whether this person's groups may run code on this cluster."""
    from sqldesk.permissions import has_access, not_view_only

    return has_access(source, user, not_view_only)


def require_usable(notebook, user):
    """
    The cluster, if this person may run code on it; None for Local Python.
    Raises `Unusable` with the sentence to show otherwise.
    """
    source = source_of(notebook)
    if source is not None and not usable(source, user):
        raise Unusable(NOT_YOURS)
    return source


def describe(notebook):
    """What the page's compute chip shows. Cheap: the data source row and one Redis read."""
    try:
        source = source_of(notebook)
    except Unusable:
        return {"data_source_id": chosen_id(notebook), "kind": SPARK, "name": GONE_NAME, "spark_version": None}
    if source is None:
        return {"data_source_id": None, "kind": LOCAL, "name": LOCAL_NAME, "spark_version": None}
    return {
        "data_source_id": source.id,
        "kind": SPARK,
        "name": source.name,
        "spark_version": release_line(spark_version(source.id)),
    }


def clusters(org):
    """Every Spark Connect data source in this organisation, by name."""
    from sqldesk.query_runner import query_runners

    types = [name for name, runner in query_runners.items() if getattr(runner, "compute_only", False)]
    if not types:
        return []
    return (
        models.DataSource.query.filter(models.DataSource.org == org, models.DataSource.type.in_(types))
        .order_by(models.DataSource.name)
        .all()
    )


def choices(org, user, local_usable=True):
    """
    The compute menu: Local Python, then every cluster -- the ones this person
    cannot use as well, disabled, so they learn it exists and who to ask.

    One query for the clusters, one for which of them this person's groups
    reach, and one Redis round trip for what is remembered about all of them.
    """
    found = clusters(org)
    ids = [one.id for one in found]
    reachable = _reachable(ids, user)
    remembered = _remembered([None] + ids)
    offered = [
        {
            "data_source_id": None,
            "kind": LOCAL,
            "name": LOCAL_NAME,
            "usable": bool(local_usable),
            "usual_start_seconds": remembered[None]["start"],
        }
    ]
    for one in found:
        offered.append(
            {
                "data_source_id": one.id,
                "kind": SPARK,
                "name": one.name,
                "spark_version": release_line(remembered[one.id]["version"]),
                "usable": one.id in reachable,
                "usual_start_seconds": remembered[one.id]["start"],
            }
        )
    return offered


def _reachable(ids, user):
    """Which of these data sources this person may run code on, in one query."""
    if not ids or user is None:
        return set()
    if "admin" in (user.permissions or []):
        return set(ids)
    group_ids = list(getattr(user, "group_ids", None) or [])
    if not group_ids:
        return set()
    rows = (
        models.db.session.query(models.DataSourceGroup.data_source_id)
        .filter(
            models.DataSourceGroup.data_source_id.in_(ids),
            models.DataSourceGroup.group_id.in_(group_ids),
            models.DataSourceGroup.view_only.is_(False),
        )
        .all()
    )
    return {row[0] for row in rows}


def _remembered(ids):
    """`{id: {"version", "start"}}` for each compute, from one Redis round trip."""
    keys = []
    for one in ids:
        keys.append(VERSION_KEY.format(_key_part(one)))
        keys.append(START_KEY.format(_key_part(one)))
    try:
        values = redis_connection.mget(keys) if keys else []
    except Exception:
        values = [None] * len(keys)
    found = {}
    for index, one in enumerate(ids):
        version, start = values[2 * index], values[2 * index + 1]
        found[one] = {"version": _text(version) if one is not None else None, "start": _seconds(start)}
    return found


def _text(value):
    if value is None:
        return None
    return value.decode() if isinstance(value, bytes) else str(value)


def _seconds(value):
    try:
        return round(float(_text(value)), 1) if value is not None else None
    except ValueError:
        return None


def session_spec(notebook):
    """
    What the executor is given to start this notebook's session: the cluster
    and its idle time, or nothing for Local Python (the executor's own idle
    time applies). Raises `Unusable` for a cluster since deleted.
    """
    from sqldesk.query_runner import spark_connect

    source = source_of(notebook)
    if source is None:
        return {}
    options = source.options.to_dict() if hasattr(source.options, "to_dict") else dict(source.options or {})
    return {
        "spark": spark_connect.executor_settings(options),
        "idle_seconds": spark_connect.idle_minutes(options) * 60,
    }


def idle_minutes(source):
    """A cluster's "stop an idle session after", in minutes."""
    from sqldesk.query_runner import spark_connect

    options = source.options.to_dict() if hasattr(source.options, "to_dict") else dict(source.options or {})
    return spark_connect.idle_minutes(options)


def remember_spark_version(data_source_id, version):
    try:
        redis_connection.setex(VERSION_KEY.format(data_source_id), VERSION_TTL, str(version))
    except Exception:
        logger.warning("could not remember the Spark version of data source %s", data_source_id, exc_info=True)


def spark_version(data_source_id):
    """The full version the cluster last reported ("4.0.1"), or None."""
    try:
        found = redis_connection.get(VERSION_KEY.format(data_source_id))
    except Exception:
        return None
    return _text(found) if found else None


def remember_start(data_source_id, seconds):
    """How long a session on this compute (None: Local Python) just took to start."""
    try:
        redis_connection.setex(START_KEY.format(_key_part(data_source_id)), START_TTL, "{:.1f}".format(seconds))
    except Exception:
        logger.warning("could not remember a start time for compute %s", data_source_id, exc_info=True)


def usual_start(data_source_id):
    """The last start time seen on this compute, in seconds, or None until one has started."""
    try:
        return _seconds(redis_connection.get(START_KEY.format(_key_part(data_source_id))))
    except Exception:
        return None


def release_line(version):
    """ "4.0.1" as "4.0": what the compute menu shows beside a cluster's name."""
    if not version:
        return None
    return ".".join(str(version).split(".")[:2])


def major(version):
    """ "4.0.1" as 4, or None."""
    try:
        return int(str(version).split(".")[0])
    except (TypeError, ValueError):
        return None
