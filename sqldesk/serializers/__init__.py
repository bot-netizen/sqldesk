"""
This will eventually replace all the `to_dict` methods of the different model
classes we have. This will ensure cleaner code and better
separation of concerns.
"""

from flask import g, has_app_context
from flask_login import current_user
from funcy import project
from rq.job import JobStatus
from rq.timeouts import JobTimeoutException

from sqldesk import features, live, models
from sqldesk.models.parameterized_query import ParameterizedQuery
from sqldesk.permissions import has_access, view_only
from sqldesk.serializers.query_result import (
    serialize_query_result,
    serialize_query_result_json,
    serialize_query_result_to_dsv,
    serialize_query_result_to_xlsx,
)


def streaming_data_source_ids():
    """
    The data sources whose tables are windows rather than tables, as a set of
    ids, worked out once per request.

    Asked this way rather than through `query.data_source` because
    `Query.all_queries()` deliberately does not load that relationship --
    reading it while serializing would be a SELECT per row, which is the N+1
    this list already paid to remove. One small SELECT serves a page of
    twenty-five, and `data_sources` has tens of rows, not thousands.

    Cached on `g`, so it is per request and cannot go stale within one: a data
    source whose type changed mid-page would otherwise put the same query in
    both halves of a list that is meant to be a partition.
    """
    if not has_app_context():
        # A serializer reached outside a request or a worker's app context:
        # answer honestly rather than caching onto nothing.
        return set()
    if not hasattr(g, "_sqldesk_streaming_data_source_ids"):
        rows = models.db.session.query(models.DataSource.id).filter(
            models.DataSource.type.in_(models.streaming_source_types())
        )
        g._sqldesk_streaming_data_source_ids = {row[0] for row in rows}
    return g._sqldesk_streaming_data_source_ids


def public_widget(widget):
    res = {
        "id": widget.id,
        "width": widget.width,
        "options": widget.options,
        "text": widget.text,
        "updated_at": widget.updated_at,
        "created_at": widget.created_at,
    }

    v = widget.visualization
    if v and v.id:
        res["visualization"] = {
            "type": v.type,
            "name": v.name,
            "description": v.description,
            "options": v.options,
            "updated_at": v.updated_at,
            "created_at": v.created_at,
            "query": {
                "id": v.query_rel.id,
                "name": v.query_rel.name,
                "description": v.query_rel.description,
                "options": v.query_rel.options,
            },
        }

    return res


def public_dashboard(dashboard):
    dashboard_dict = project(
        serialize_dashboard(dashboard, with_favorite_state=False),
        ("name", "layout", "dashboard_filters_enabled", "updated_at", "created_at", "options"),
    )

    dashboard_dict["widgets"] = [public_widget(w) for w in dashboard.loaded_widgets()]
    # A public viewer of a live dashboard watches it the same way.
    dashboard_dict["live"] = live.describe(dashboard)
    return dashboard_dict


def serialize_dashboard_subscription(subscription):
    """
    A subscription as the dashboard page shows it.

    Recipients are named rather than listed as ids: the page shows who gets
    this, and it has to be readable. Resolved now, so somebody who has left
    is simply not in the list.
    """
    return {
        "id": subscription.id,
        "dashboard_id": subscription.dashboard_id,
        "user": subscription.user.to_dict() if subscription.user else None,
        "schedule": subscription.schedule,
        "format": subscription.format,
        "recipients": [{"id": u.id, "name": u.name, "email": u.visible_email} for u in subscription.recipients()],
        "slack_channel": subscription.slack_channel,
        "slack_channel_name": subscription.slack_channel_name,
        "active": subscription.active,
        "last_sent_at": subscription.last_sent_at,
        "last_error": subscription.last_error,
        "created_at": subscription.created_at,
    }


class Serializer:
    pass


class QuerySerializer(Serializer):
    def __init__(self, object_or_list, **kwargs):
        self.object_or_list = object_or_list
        self.options = kwargs

    def serialize(self):
        if isinstance(self.object_or_list, models.Query):
            result = serialize_query(self.object_or_list, **self.options)
            if self.options.get("with_favorite_state", True) and not current_user.is_api_user():
                result["is_favorite"] = models.Favorite.is_favorite(current_user.id, self.object_or_list)
        else:
            result = [serialize_query(query, **self.options) for query in self.object_or_list]
            if self.options.get("with_favorite_state", True):
                queries = list(self.object_or_list)
                favorites = models.Favorite.query.filter(
                    models.Favorite.object_id.in_([o.id for o in queries]),
                    models.Favorite.object_type == "Query",
                    models.Favorite.user_id == current_user.id,
                )
                favorites_dict = {fav.object_id: fav for fav in favorites}

                for query in result:
                    favorite = favorites_dict.get(query["id"])
                    query["is_favorite"] = favorite is not None
                    if favorite:
                        query["starred_at"] = favorite.created_at

        return result


def serialize_query(
    query,
    with_stats=False,
    with_visualizations=False,
    with_user=True,
    with_last_modified_by=True,
    with_api_key=False,
):
    d = {
        "id": query.id,
        "latest_query_data_id": query.latest_query_data_id,
        "name": query.name,
        "description": query.description,
        "query": query.query_text,
        "query_hash": query.query_hash,
        "schedule": query.schedule,
        "is_archived": query.is_archived,
        "is_draft": query.is_draft,
        "updated_at": query.updated_at,
        "created_at": query.created_at,
        "data_source_id": query.data_source_id,
        "options": query.options,
        "version": query.version,
        "tags": query.tags or [],
        "is_safe": query.parameterized.is_safe,
        # Whether this query reads a stream. The client needs it for two
        # things: which editor a link should point at -- a streaming query has
        # no stored result and so no view page -- and the badge that tells the
        # two apart in search results, which is the one list where both kinds
        # still appear together.
        "is_streaming": query.data_source_id in streaming_data_source_ids(),
    }

    if with_api_key:
        d["api_key"] = query.api_key

    if with_user:
        d["user"] = query.user.to_dict()
    else:
        d["user_id"] = query.user_id

    if with_last_modified_by:
        d["last_modified_by"] = query.last_modified_by.to_dict() if query.last_modified_by is not None else None
    else:
        d["last_modified_by_id"] = query.last_modified_by_id

    if with_stats:
        if query.latest_query_data is not None:
            d["retrieved_at"] = query.retrieved_at
            d["runtime"] = query.runtime
            # None for results stored before row_count existed; the UI shows
            # those as unknown rather than claiming zero rows.
            d["row_count"] = query.latest_query_data.row_count
        else:
            d["retrieved_at"] = None
            d["runtime"] = None
            d["row_count"] = None

        # Execution health, so a list view can show query status without
        # fetching a result. This is a plain column on Query, already loaded
        # by Query.all_queries(), so it costs no extra round trip.
        #
        # Deliberately additive: further list-safe stats (a denormalized
        # row count, say) belong here too. Anything that would require
        # touching QueryResult.data must NOT go in — all_queries() narrows
        # that join to runtime/retrieved_at precisely to keep the result
        # payload out of list queries, and widening it would be a severe
        # regression on large result sets.
        d["schedule_failures"] = query.schedule_failures

    if with_visualizations:
        d["visualizations"] = [serialize_visualization(vis, with_query=False) for vis in query.visualizations]

    return d


def serialize_visualization(object, with_query=True):
    d = {
        "id": object.id,
        "type": object.type,
        "name": object.name,
        "description": object.description,
        "options": object.options,
        "updated_at": object.updated_at,
        "created_at": object.created_at,
    }

    if with_query:
        d["query"] = serialize_query(object.query_rel)

    return d


def serialize_widget(object):
    d = {
        "id": object.id,
        "width": object.width,
        "options": object.options,
        "dashboard_id": object.dashboard_id,
        "text": object.text,
        "updated_at": object.updated_at,
        "created_at": object.created_at,
    }

    if object.visualization and object.visualization.id:
        d["visualization"] = serialize_visualization(object.visualization)
        d["tab_visualizations"] = _serialize_widget_tabs(object)

    return d


def _serialize_widget_tabs(widget):
    """
    The other visualizations this widget offers as tabs, in the saved order.

    Without their query: every tab is a visualization of the widget's own
    query, which is already on `visualization`, and repeating a serialized
    query per tab would put several copies of the same SQL, schedule and data
    source into a dashboard payload that is already the heaviest thing the
    application sends.

    Unknown ids are skipped rather than left as holes. A visualization can be
    deleted while a widget still names it, and a dashboard is not the place to
    discover that.
    """
    # Charts and tables, both ends -- see TABBABLE in handlers/widgets.py.
    # The tabs are filtered by type below; this is the widget's own, and
    # without it a counter saved before that rule existed still sends its
    # tabs and shows a strip nobody can remove.
    if widget.visualization.type not in models.Visualization.TABBABLE:
        return []

    ids = (widget.options or {}).get("tabs")
    if not isinstance(ids, list) or not ids:
        return []

    found = {
        row.id: row
        for row in models.Visualization.query.filter(
            models.Visualization.id.in_([one for one in ids if isinstance(one, int)]),
            models.Visualization.query_id == widget.visualization.query_id,
            # The same rule the handler stores by. Asserted here as well so
            # a row written before that rule existed does not come back as a
            # tab nobody can remove.
            models.Visualization.type.in_(models.Visualization.TABBABLE),
        )
    }
    return [serialize_visualization(found[one], with_query=False) for one in ids if one in found]


def serialize_alert_fire(fire):
    return {
        "state": fire.state,
        "value": fire.value,
        "notified": fire.notified,
        "deliveries": fire.deliveries,
        "created_at": fire.created_at,
    }


def serialize_alert(alert, full=True, fires_24h=None, with_history=False):
    d = {
        "id": alert.id,
        "name": alert.name,
        "options": alert.options,
        "state": alert.state,
        "last_triggered_at": alert.last_triggered_at,
        "updated_at": alert.updated_at,
        "created_at": alert.created_at,
        "rearm": alert.rearm,
    }

    # Counted for the whole list in one query and handed in, rather than each
    # alert asking for its own: the list already costs a query and a user per
    # row without adding a third.
    if fires_24h is not None:
        d["fires_24h"] = fires_24h

    # Only where somebody opened the alert. On the list it would be a query
    # per row for something nobody is reading yet.
    if with_history:
        # The last ten: enough to read a flap, short enough to read.
        d["history"] = [serialize_alert_fire(fire) for fire in alert.recent_fires(limit=10)]

    if full:
        d["query"] = serialize_query(alert.query_rel)
        d["user"] = alert.user.to_dict()
    else:
        d["query_id"] = alert.query_id
        d["user_id"] = alert.user_id

    return d


def serialize_dashboard_verification(dashboard, check_for_changes=True, widgets=None):
    """
    Who verified a dashboard, when, what they checked -- and whether it has
    changed since, which is the part that keeps a badge honest. `None` when
    nobody has.

    `check_for_changes` reads every widget and its query, so a list of
    dashboards skips it; the dashboard's own page always asks.
    """
    if dashboard.verified_at is None:
        return None
    changed = None
    if check_for_changes:
        changed = dashboard.content_fingerprint(widgets) != dashboard.verified_fingerprint
    return {
        "by": dashboard.verified_by.name if dashboard.verified_by else None,
        "by_id": dashboard.verified_by_id,
        "at": dashboard.verified_at,
        "note": dashboard.verified_note,
        "changed_since": changed,
    }


def serialize_dashboard(obj, with_widgets=False, user=None, with_favorite_state=True):
    layout = obj.layout

    widgets = []
    # Loaded once, here, and handed to the verification check as well: it
    # needs exactly these rows, and loading them twice is a statement per
    # widget for nothing.
    loaded = obj.loaded_widgets() if with_widgets else None

    if with_widgets:
        for w in loaded:
            if w.visualization_id is None:
                widgets.append(serialize_widget(w))
            elif user and has_access(w.visualization.query_rel, user, view_only):
                widgets.append(serialize_widget(w))
            else:
                widget = project(
                    serialize_widget(w),
                    (
                        "id",
                        "width",
                        "dashboard_id",
                        "options",
                        "created_at",
                        "updated_at",
                    ),
                )
                widget["restricted"] = True
                widgets.append(widget)
    else:
        widgets = None

    d = {
        "id": obj.id,
        "slug": obj.name_as_slug,
        "name": obj.name,
        "user_id": obj.user_id,
        "user": {
            "id": obj.user.id,
            "name": obj.user.name,
            "email": obj.user.visible_email,
            "profile_image_url": obj.user.profile_image_url,
        },
        "layout": layout,
        "dashboard_filters_enabled": obj.dashboard_filters_enabled,
        "widgets": widgets,
        "options": obj.options,
        "is_archived": obj.is_archived,
        "is_draft": obj.is_draft,
        "tags": obj.tags or [],
        "updated_at": obj.updated_at,
        "created_at": obj.created_at,
        "version": obj.version,
        "live": live.describe(obj),
        # Which folder it is filed under, and whether that folder is one only
        # administrators may change. The page reads `can_edit` for what it may
        # offer; this is for saying *why* it cannot.
        "folder_id": obj.folder_id,
        "folder": obj.folder.to_dict() if obj.folder else None,
        # Declared, not inferred, so it is answerable for a dashboard with no
        # widgets yet -- which is every dashboard for its first minute, and
        # exactly when somebody goes looking for it in a list. The page reads
        # it for which refresh intervals to offer and what to say when nothing
        # is watching; a list reads it for the badge.
        "is_streaming": obj.is_streaming,
        # Checked for changes only on the dashboard's own page, where the
        # widgets are loaded anyway; a list would pay for every one of them.
        "verification": serialize_dashboard_verification(obj, check_for_changes=with_widgets, widgets=loaded),
        "can_verify": bool(user) and features.can(user, features.MANAGE_CATALOG),
    }

    return d


class DashboardSerializer(Serializer):
    def __init__(self, object_or_list, **kwargs):
        self.object_or_list = object_or_list
        self.options = kwargs

    def serialize(self):
        if isinstance(self.object_or_list, models.Dashboard):
            result = serialize_dashboard(self.object_or_list, **self.options)
            if self.options.get("with_favorite_state", True) and not current_user.is_api_user():
                result["is_favorite"] = models.Favorite.is_favorite(current_user.id, self.object_or_list)
        else:
            result = [serialize_dashboard(obj, **self.options) for obj in self.object_or_list]

            # Panel and distinct-query counts for the whole page in one
            # grouped query. Serializing these per dashboard would mean a
            # lazy load per row plus one per widget.
            dashboard_list = list(self.object_or_list)
            counts = models.Dashboard.content_counts([o.id for o in dashboard_list])
            for item in result:
                item_counts = counts.get(item["id"], {})
                item["widget_count"] = item_counts.get("widget_count", 0)
                item["query_count"] = item_counts.get("query_count", 0)

            if self.options.get("with_favorite_state", True):
                dashboards = list(self.object_or_list)
                favorites = models.Favorite.query.filter(
                    models.Favorite.object_id.in_([o.id for o in dashboards]),
                    models.Favorite.object_type == "Dashboard",
                    models.Favorite.user_id == current_user.id,
                )
                favorites_dict = {fav.object_id: fav for fav in favorites}

                for query in result:
                    favorite = favorites_dict.get(query["id"])
                    query["is_favorite"] = favorite is not None
                    if favorite:
                        query["starred_at"] = favorite.created_at

        return result


#: What a failed query says when the worker running it died rather than
#: returning: the job has no result and no error of its own, and it used to
#: reach the page as status "failed" with an empty message -- which reads as
#: "the query finished and returned nothing". Measured on a 2 GiB worker: a
#: 400,000-row result of wide rows took the whole container down (Kubernetes
#: kills every process in a container that runs out of memory), and the
#: warehouse kept the query open with nobody left to read it.
WORKER_DIED = (
    "The worker running this query stopped before it finished. The usual cause is a result too large "
    "for the worker's memory: add a LIMIT or aggregate, or ask an administrator to give the workers more "
    "memory or a smaller SQLDESK_QUERY_RESULT_MAX_MB."
)
NO_REASON = "The query stopped without saying why. The worker's log has the details."
WORKER_GONE = (
    "The worker running this query stopped before it finished -- restarted, upgraded, or out of memory. "
    "Run it again; if this query keeps doing it, add a LIMIT or an aggregate."
)
LOST = (
    "This query was never run: the worker that took it stopped first -- a restart or an upgrade, usually. "
    "Run it again."
)


def failure_reason(job):
    """
    Why a failed job failed, in words for whoever ran it -- never empty.

    RQ keeps it in one of two places: the job's latest result, for a work horse
    that was killed (`Work-horse terminated unexpectedly; waitpid returned 9`),
    and `_exc_info`, for a job whose worker vanished altogether and was swept
    up later as abandoned. Neither is a sentence anybody should be shown.
    """
    raw = ""
    try:
        latest = job.latest_result()
        if latest is not None and latest.type == latest.Type.FAILED:
            raw = latest.exc_string or ""
    except Exception:
        raw = ""
    raw = raw or getattr(job, "_exc_info", None) or ""

    if "AbandonedJobError" in raw or "Work-horse terminated unexpectedly" in raw:
        return WORKER_DIED
    if "JobTimeoutException" in raw:
        return "Query exceeded SQLDesk query execution time limit."
    if "stopped by user" in raw.lower():
        return "Query cancelled by user."
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    return lines[-1] if lines else NO_REASON


def serialize_job(job):
    # TODO: this is mapping to the old Job class statuses. Need to update the client side and remove this
    STATUSES = {
        JobStatus.QUEUED: 1,
        JobStatus.STARTED: 2,
        JobStatus.FINISHED: 3,
        JobStatus.FAILED: 4,
        JobStatus.CANCELED: 5,
        JobStatus.DEFERRED: 6,
        JobStatus.SCHEDULED: 7,
    }

    job_status = job.get_status()
    if job.is_started:
        updated_at = job.started_at or 0
    else:
        updated_at = 0

    status = STATUSES[job_status]
    result = query_result_id = None

    if job.is_cancelled:
        error = "Query cancelled by user."
        status = 4
    elif job_status == JobStatus.QUEUED and getattr(job, "is_lost", False):
        # Queued by RQ's account and on no queue: polling it would wait for ever.
        error = LOST
        status = 4
    elif job_status == JobStatus.STARTED and getattr(job, "is_orphaned", False):
        # Its worker is gone; RQ would say so only once the time limit passed.
        error = WORKER_GONE
        status = 4
    elif isinstance(job.result, Exception):
        error = str(job.result)
        status = 4
    elif isinstance(job.result, dict) and "error" in job.result:
        error = job.result["error"]
        status = 4
    elif job_status == JobStatus.FAILED:
        error = failure_reason(job)
    else:
        error = ""
        result = query_result_id = job.result

    return {
        "job": {
            "id": job.id,
            "updated_at": updated_at,
            "status": status,
            "error": error,
            "result": result,
            "query_result_id": query_result_id,
        }
    }
