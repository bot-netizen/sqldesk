"""
Where a Scala cell runs: the executor's Scala interpreter on Spark Connect,
or a cluster's Livy.

Connect first. It is the cluster Python cells already reach, it needs nothing
on the cluster but the Connect server Spark 4 ships, and its sessions live
beside the Python ones -- one executor, one ceiling. Livy is for the clusters
that have it and not Connect.

An install with both configured runs its Scala on Connect, and Livy is only
asked to stop or forget a session a notebook opened there earlier.
"""

from sqldesk.notebooks import livy, scala_connect
from sqldesk.notebooks.scala_code import NoCluster

NO_CLUSTER = (
    "Scala cells need a Spark cluster: the executor's Scala image with a Spark Connect server, or Livy. "
    "This install has neither configured."
)


def available():
    """Whether Scala cells can run here at all. Cheap: settings, and a remembered ping."""
    return livy.configured() or scala_connect.configured()


def talker():
    """What runs this install's Scala cells. Raises NoCluster when nothing does."""
    if scala_connect.configured():
        return scala_connect.Connect()
    if livy.configured():
        return livy.Livy()
    raise NoCluster(NO_CLUSTER)


def _everywhere():
    """Every talker that might hold a session for a notebook, for stop and detach."""
    found = []
    if scala_connect.configured():
        found.append(scala_connect.Connect)
    if livy.configured():
        found.append(livy.Livy)
    for make in found:
        try:
            yield make()
        except NoCluster:
            continue


def stop(notebook):
    """Cancel what is running in this notebook's Scala session. True if anything was."""
    stopped = False
    for each in _everywhere():
        try:
            stopped = each.stop(notebook) or stopped
        except NoCluster:
            pass
    return stopped


def detach(notebook):
    """End this notebook's Scala sessions, wherever they are."""
    for each in _everywhere():
        try:
            each.detach(notebook)
        except NoCluster:
            pass
