"""
Where a notebook's code runs: Local Python, or one Spark Connect data source.

Chosen per notebook and kept in `notebook.options["compute"]` -- a data source
id, or nothing for Local Python. SQL cells are not part of it: they run on
their own data source either way.

What is remembered about a cluster -- the Spark version it last reported -- is
kept in Redis rather than on the data source, because it is an observation
and not a setting: the cluster can be upgraded under us, and the next Test
connection or session start says so.
"""

import logging

from sqldesk import redis_connection

logger = logging.getLogger(__name__)

#: The Spark version a cluster last reported, from Test connection or a
#: session start. Kept a month: long enough that the compute menu has it, short
#: enough that a cluster nobody uses stops claiming a version.
VERSION_KEY = "notebook:compute:{}:spark-version"
VERSION_TTL = 30 * 24 * 3600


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
    if not found:
        return None
    return found.decode() if isinstance(found, bytes) else found


def release_line(version):
    """ "4.0.1" as "4.0": what the compute menu shows beside a cluster's name."""
    if not version:
        return None
    return ".".join(str(version).split(".")[:2])
