"""
Where a Scala cell runs: the executor's Scala interpreter, on the Spark
Connect data source that is the notebook's compute.

One path. Livy went with the notebook redesign: a cluster is attached as a
Spark Connect data source, chosen per notebook, and a Spark 3 cluster without
Connect has no Scala cells.
"""

from sqldesk.notebooks import scala_connect
from sqldesk.notebooks.scala_code import NoCluster

NO_SCALA = (
    "Scala cells need the executor's Scala image (Dockerfile.executor-scala), and this install's executor "
    "has none. An administrator can switch to it."
)


def available():
    """
    Whether this install can run Scala cells at all: its executor is the Scala
    image. Whether a notebook can is also its compute (`sessions.runs_scala`).
    Cheap: a remembered ping.
    """
    return scala_connect.configured()


def talker():
    """What runs this install's Scala cells. Raises NoCluster when nothing does."""
    if not scala_connect.configured():
        raise NoCluster(NO_SCALA)
    return scala_connect.Connect()


def _connect():
    try:
        return scala_connect.Connect()
    except NoCluster:
        return None


def stop(notebook):
    """Cancel what is running in this notebook's Scala session. True if anything was."""
    talker = _connect()
    if talker is None:
        return False
    try:
        return talker.stop(notebook)
    except NoCluster:
        return False


def detach(notebook, reason=None):
    """End this notebook's Scala session. True if it had one."""
    talker = _connect()
    if talker is None:
        return False
    try:
        return talker.detach(notebook, reason=reason)
    except NoCluster:
        return False
