from flask import make_response
from flask_restful import Api
from sqlalchemy.orm.exc import NoResultFound
from werkzeug.exceptions import NotFound
from werkzeug.wrappers import Response

from sqldesk.handlers.alerts import (
    AlertEvaluateResource,
    AlertListResource,
    AlertMuteResource,
    AlertResource,
    AlertSubscriptionListResource,
    AlertSubscriptionResource,
)
from sqldesk.handlers.base import org_scoped_rule
from sqldesk.handlers.dashboard_folders import (
    DashboardFolderAssignmentResource,
    DashboardFolderListResource,
    DashboardFolderResource,
)
from sqldesk.handlers.dashboards import (
    DashboardArchiveResource,
    DashboardFavoriteListResource,
    DashboardForkResource,
    DashboardListResource,
    DashboardLiveResource,
    DashboardLiveWatchResource,
    DashboardPermanentDeleteResource,
    DashboardResource,
    DashboardShareResource,
    DashboardTagsResource,
    DashboardVerificationResource,
    MyDashboardsResource,
    PublicDashboardLiveWatchResource,
    PublicDashboardResource,
)
from sqldesk.handlers.data_sources import (
    DataSourceListResource,
    DataSourcePauseResource,
    DataSourceResource,
    DataSourceSchemaResource,
    DataSourceTestResource,
    DataSourceTypeListResource,
)
from sqldesk.handlers.databricks import (
    DatabricksDatabaseListResource,
    DatabricksSchemaResource,
    DatabricksTableColumnListResource,
)
from sqldesk.handlers.destinations import (
    DestinationListResource,
    DestinationResource,
    DestinationTypeListResource,
)
from sqldesk.handlers.events import EventsResource
from sqldesk.handlers.favorites import (
    DashboardFavoriteResource,
    QueryFavoriteResource,
)
from sqldesk.handlers.groups import (
    GroupDataSourceListResource,
    GroupDataSourceResource,
    GroupListResource,
    GroupMemberListResource,
    GroupMemberResource,
    GroupPermissionsResource,
    GroupResource,
)
from sqldesk.handlers.mcp import McpAuditResource, MyMcpResource
from sqldesk.handlers.notebooks import (
    CellDownloadResource,
    CellListResource,
    CellResource,
    CellResultResource,
    CellRunResource,
    NotebookHandoffResource,
    NotebookListResource,
    NotebookResource,
    NotebookRunResource,
    NotebookSessionResource,
    NotebookShareResource,
    NotebookStopResource,
    PublicCellResultResource,
    PublicNotebookResource,
)
from sqldesk.handlers.permissions import (
    CheckPermissionResource,
    ObjectPermissionsListResource,
)
from sqldesk.handlers.queries import (
    MyQueriesResource,
    QueryArchiveResource,
    QueryFavoriteListResource,
    QueryForkResource,
    QueryListResource,
    QueryPermanentDeleteResource,
    QueryRecentResource,
    QueryRefreshResource,
    QueryRegenerateApiKeyResource,
    QueryResource,
    QuerySearchResource,
    QueryTagsResource,
    QueryVersionListResource,
    QueryVersionRestoreResource,
)
from sqldesk.handlers.query_results import (
    JobResource,
    QueryCostResource,
    QueryDropdownsResource,
    QueryResultDropdownResource,
    QueryResultListResource,
    QueryResultResource,
)
from sqldesk.handlers.query_snippets import (
    QuerySnippetListResource,
    QuerySnippetResource,
)
from sqldesk.handlers.settings import OrganizationSettings
from sqldesk.handlers.slack import (
    DashboardSlackShareResource,
    SlackAlertDestinationResource,
    SlackChannelsResource,
    SlackSettingsResource,
)
from sqldesk.handlers.streams import (
    ClusterTopicsResource,
    EnabledTopicResource,
    RunningStreamsResource,
    StreamListResource,
    StreamQueryResource,
    StreamResource,
    StreamRollupResource,
    StreamSchemaResource,
    StreamWatchResource,
    TopicAnalysisResource,
)
from sqldesk.handlers.subscriptions import (
    DashboardSendableResource,
    DashboardSubscriptionListResource,
    DashboardSubscriptionResource,
)
from sqldesk.handlers.uploads import (
    DataSourceUploadKeepResource,
    DataSourceUploadListResource,
    DataSourceUploadResource,
)
from sqldesk.handlers.users import (
    UserAccessResource,
    UserDisableResource,
    UserInviteResource,
    UserListResource,
    UserRegenerateApiKeyResource,
    UserResetPasswordResource,
    UserResource,
    UserScreenResource,
)
from sqldesk.handlers.visualizations import (
    VisualizationListResource,
    VisualizationResource,
)
from sqldesk.handlers.widgets import WidgetListResource, WidgetResource
from sqldesk.utils import json_dumps


class ApiExt(Api):
    def add_org_resource(self, resource, *urls, **kwargs):
        urls = [org_scoped_rule(url) for url in urls]
        return self.add_resource(resource, *urls, **kwargs)

    def handle_error(self, e):
        # An id that matches nothing is a 404, wherever the lookup happens.
        # About fifteen endpoints looked one up with `get_by_id_and_org`
        # without `get_object_or_404` around it, and a mistyped or deleted id
        # came back as a 500 -- which reads as the server broken, and pages
        # somebody.
        if isinstance(e, NoResultFound):
            e = NotFound()
        return super().handle_error(e)


api = ApiExt()


@api.representation("application/json")
def json_representation(data, code, headers=None):
    # Flask-Restful checks only for flask.Response but flask-login uses werkzeug.wrappers.Response
    if isinstance(data, Response):
        return data
    resp = make_response(json_dumps(data), code)
    resp.headers.extend(headers or {})
    return resp


api.add_org_resource(McpAuditResource, "/api/mcp/audit", endpoint="mcp_audit")
api.add_org_resource(MyMcpResource, "/api/mcp/mine", endpoint="mcp_mine")

api.add_org_resource(AlertResource, "/api/alerts/<alert_id>", endpoint="alert")
api.add_org_resource(AlertMuteResource, "/api/alerts/<alert_id>/mute", endpoint="alert_mute")
api.add_org_resource(AlertEvaluateResource, "/api/alerts/<alert_id>/eval", endpoint="alert_eval")
api.add_org_resource(
    AlertSubscriptionListResource,
    "/api/alerts/<alert_id>/subscriptions",
    endpoint="alert_subscriptions",
)
api.add_org_resource(
    AlertSubscriptionResource,
    "/api/alerts/<alert_id>/subscriptions/<subscriber_id>",
    endpoint="alert_subscription",
)
api.add_org_resource(AlertListResource, "/api/alerts", endpoint="alerts")

api.add_org_resource(DashboardListResource, "/api/dashboards", endpoint="dashboards")
# Before `/api/dashboards/<dashboard_id>`, or "archive" is read as a slug.
api.add_org_resource(DashboardArchiveResource, "/api/dashboards/archive", endpoint="dashboard_archive")
api.add_org_resource(DashboardResource, "/api/dashboards/<dashboard_id>", endpoint="dashboard")
api.add_org_resource(
    PublicDashboardResource,
    "/api/dashboards/public/<token>",
    endpoint="public_dashboard",
)
api.add_org_resource(
    DashboardShareResource,
    "/api/dashboards/<dashboard_id>/share",
    endpoint="dashboard_share",
)

api.add_org_resource(DataSourceTypeListResource, "/api/data_sources/types", endpoint="data_source_types")
api.add_org_resource(DataSourceListResource, "/api/data_sources", endpoint="data_sources")
api.add_org_resource(DataSourceSchemaResource, "/api/data_sources/<data_source_id>/schema")
api.add_org_resource(DatabricksDatabaseListResource, "/api/databricks/databases/<data_source_id>")
api.add_org_resource(
    DatabricksSchemaResource,
    "/api/databricks/databases/<data_source_id>/<database_name>/tables",
)
api.add_org_resource(
    DatabricksTableColumnListResource,
    "/api/databricks/databases/<data_source_id>/<database_name>/columns/<table_name>",
)
api.add_org_resource(DataSourcePauseResource, "/api/data_sources/<data_source_id>/pause")
api.add_org_resource(DataSourceTestResource, "/api/data_sources/<data_source_id>/test")
api.add_org_resource(DataSourceResource, "/api/data_sources/<data_source_id>", endpoint="data_source")
api.add_org_resource(
    DataSourceUploadListResource,
    "/api/data_sources/<data_source_id>/uploads",
    endpoint="data_source_uploads",
)
api.add_org_resource(
    DataSourceUploadResource,
    "/api/data_sources/<data_source_id>/uploads/<upload_id>",
    endpoint="data_source_upload",
)
api.add_org_resource(
    DataSourceUploadKeepResource,
    "/api/data_sources/<data_source_id>/uploads/<upload_id>/keep",
    endpoint="data_source_upload_keep",
)

api.add_org_resource(
    QueryPermanentDeleteResource, "/api/queries/<query_id>/permanent", endpoint="query_permanent_delete"
)
api.add_org_resource(
    DashboardPermanentDeleteResource,
    "/api/dashboards/<dashboard_id>/permanent",
    endpoint="dashboard_permanent_delete",
)

api.add_org_resource(NotebookListResource, "/api/notebooks", endpoint="notebooks")
api.add_org_resource(NotebookResource, "/api/notebooks/<notebook_id>", endpoint="notebook")
api.add_org_resource(CellListResource, "/api/notebooks/<notebook_id>/cells", endpoint="notebook_cells")
api.add_org_resource(CellResource, "/api/notebooks/<notebook_id>/cells/<cell_id>", endpoint="notebook_cell")
api.add_org_resource(CellRunResource, "/api/notebooks/<notebook_id>/cells/<cell_id>/run", endpoint="notebook_cell_run")
api.add_org_resource(
    CellDownloadResource,
    "/api/notebooks/<notebook_id>/cells/<cell_id>/download",
    endpoint="notebook_cell_download",
)
api.add_org_resource(
    CellResultResource, "/api/notebooks/<notebook_id>/cells/<cell_id>/result", endpoint="notebook_cell_result"
)
api.add_org_resource(PublicNotebookResource, "/api/notebooks/public/<token>", endpoint="public_notebook_api")
api.add_org_resource(
    PublicCellResultResource,
    "/api/notebooks/public/<token>/cells/<cell_id>/result",
    endpoint="public_notebook_cell_result",
)
api.add_org_resource(NotebookHandoffResource, "/api/notebooks/<notebook_id>/handoffs", endpoint="notebook_handoffs")
api.add_org_resource(NotebookShareResource, "/api/notebooks/<notebook_id>/share", endpoint="notebook_share")
api.add_org_resource(NotebookRunResource, "/api/notebooks/<notebook_id>/run", endpoint="notebook_run")
api.add_org_resource(NotebookStopResource, "/api/notebooks/<notebook_id>/stop", endpoint="notebook_stop")
api.add_org_resource(NotebookSessionResource, "/api/notebooks/<notebook_id>/session", endpoint="notebook_session")

api.add_org_resource(StreamListResource, "/api/streams", endpoint="streams")
api.add_org_resource(
    StreamResource,
    "/api/data_sources/<data_source_id>/stream",
    "/api/data_sources/<data_source_id>/stream/<int:stream_id>",
    endpoint="data_source_stream",
)
api.add_org_resource(ClusterTopicsResource, "/api/data_sources/<data_source_id>/topics", endpoint="cluster_topics")
api.add_org_resource(
    TopicAnalysisResource,
    "/api/data_sources/<data_source_id>/topics/<topic>/analyse",
    endpoint="topic_analysis",
)
api.add_org_resource(
    EnabledTopicResource, "/api/data_sources/<data_source_id>/topics/<topic>", endpoint="enabled_topic"
)
api.add_org_resource(StreamQueryResource, "/api/data_sources/<data_source_id>/stream_query", endpoint="stream_query")
api.add_org_resource(
    StreamSchemaResource, "/api/data_sources/<data_source_id>/stream_schema", endpoint="stream_schema"
)
api.add_org_resource(RunningStreamsResource, "/api/streams/running", endpoint="streams_running")
api.add_org_resource(StreamWatchResource, "/api/streams/<stream_id>/watch", endpoint="stream_watch")
api.add_org_resource(
    StreamRollupResource,
    "/api/data_sources/<data_source_id>/stream/rollup",
    "/api/data_sources/<data_source_id>/stream/<int:stream_id>/rollup",
    endpoint="data_source_stream_rollup",
)

api.add_org_resource(SlackSettingsResource, "/api/settings/slack", endpoint="slack_settings")
api.add_org_resource(SlackChannelsResource, "/api/slack/channels", endpoint="slack_channels")
api.add_org_resource(SlackAlertDestinationResource, "/api/slack/destinations", endpoint="slack_destinations")
api.add_org_resource(
    DashboardSlackShareResource,
    "/api/dashboards/<dashboard_id>/share/slack",
    endpoint="dashboard_share_slack",
)

api.add_org_resource(GroupListResource, "/api/groups", endpoint="groups")
api.add_org_resource(GroupResource, "/api/groups/<group_id>", endpoint="group")
api.add_org_resource(GroupMemberListResource, "/api/groups/<group_id>/members", endpoint="group_members")
api.add_org_resource(GroupPermissionsResource, "/api/groups/<group_id>/permissions", endpoint="group_permissions")
api.add_org_resource(
    GroupMemberResource,
    "/api/groups/<group_id>/members/<user_id>",
    endpoint="group_member",
)
api.add_org_resource(
    GroupDataSourceListResource,
    "/api/groups/<group_id>/data_sources",
    endpoint="group_data_sources",
)
api.add_org_resource(
    GroupDataSourceResource,
    "/api/groups/<group_id>/data_sources/<data_source_id>",
    endpoint="group_data_source",
)

api.add_org_resource(EventsResource, "/api/events", endpoint="events")

api.add_org_resource(QueryFavoriteListResource, "/api/queries/favorites", endpoint="query_favorites")
api.add_org_resource(QueryFavoriteResource, "/api/queries/<query_id>/favorite", endpoint="query_favorite")
api.add_org_resource(
    DashboardFavoriteListResource,
    "/api/dashboards/favorites",
    endpoint="dashboard_favorites",
)
api.add_org_resource(
    DashboardFavoriteResource,
    "/api/dashboards/<object_id>/favorite",
    endpoint="dashboard_favorite",
)
api.add_org_resource(DashboardForkResource, "/api/dashboards/<dashboard_id>/fork", endpoint="dashboard_fork")
api.add_org_resource(DashboardLiveResource, "/api/dashboards/<dashboard_id>/live", endpoint="dashboard_live")
api.add_org_resource(
    DashboardLiveWatchResource, "/api/dashboards/<dashboard_id>/live/watch", endpoint="dashboard_live_watch"
)
api.add_org_resource(
    PublicDashboardLiveWatchResource,
    "/api/dashboards/public/<token>/live/watch",
    endpoint="public_dashboard_live_watch",
)

api.add_org_resource(MyDashboardsResource, "/api/dashboards/my", endpoint="my_dashboards")

api.add_org_resource(QueryTagsResource, "/api/queries/tags", endpoint="query_tags")
api.add_org_resource(DashboardTagsResource, "/api/dashboards/tags", endpoint="dashboard_tags")
api.add_org_resource(
    DashboardVerificationResource,
    "/api/dashboards/<dashboard_id>/verification",
    endpoint="dashboard_verification",
)
api.add_org_resource(DashboardFolderListResource, "/api/dashboard_folders", endpoint="dashboard_folders")
api.add_org_resource(DashboardFolderResource, "/api/dashboard_folders/<folder_id>", endpoint="dashboard_folder")
api.add_org_resource(
    DashboardFolderAssignmentResource,
    "/api/dashboards/<dashboard_id>/folder",
    endpoint="dashboard_folder_assignment",
)

api.add_org_resource(QuerySearchResource, "/api/queries/search", endpoint="queries_search")
api.add_org_resource(QueryRecentResource, "/api/queries/recent", endpoint="recent_queries")
api.add_org_resource(QueryArchiveResource, "/api/queries/archive", endpoint="queries_archive")
api.add_org_resource(QueryListResource, "/api/queries", endpoint="queries")
api.add_org_resource(MyQueriesResource, "/api/queries/my", endpoint="my_queries")
api.add_org_resource(QueryRefreshResource, "/api/queries/<query_id>/refresh", endpoint="query_refresh")
api.add_org_resource(QueryResource, "/api/queries/<query_id>", endpoint="query")
api.add_org_resource(QueryForkResource, "/api/queries/<query_id>/fork", endpoint="query_fork")
api.add_org_resource(QueryVersionListResource, "/api/queries/<query_id>/versions", endpoint="query_versions")
api.add_org_resource(
    QueryVersionRestoreResource,
    "/api/queries/<query_id>/versions/<change_id>/restore",
    endpoint="query_version_restore",
)
api.add_org_resource(
    QueryRegenerateApiKeyResource,
    "/api/queries/<query_id>/regenerate_api_key",
    endpoint="query_regenerate_api_key",
)

api.add_org_resource(
    ObjectPermissionsListResource,
    "/api/<object_type>/<object_id>/acl",
    endpoint="object_permissions",
)
api.add_org_resource(
    CheckPermissionResource,
    "/api/<object_type>/<object_id>/acl/<access_type>",
    endpoint="check_permissions",
)

api.add_org_resource(QueryCostResource, "/api/query_results/estimate", endpoint="query_cost")
api.add_org_resource(QueryResultListResource, "/api/query_results", endpoint="query_results")
api.add_org_resource(
    QueryResultDropdownResource,
    "/api/queries/<query_id>/dropdown",
    endpoint="query_result_dropdown",
)
api.add_org_resource(
    QueryDropdownsResource,
    "/api/queries/<query_id>/dropdowns/<dropdown_query_id>",
    endpoint="query_result_dropdowns",
)
api.add_org_resource(
    DashboardSubscriptionListResource,
    "/api/dashboards/<dashboard_id>/subscriptions",
    endpoint="dashboard_subscriptions",
)
api.add_org_resource(
    DashboardSubscriptionResource,
    "/api/subscriptions/<subscription_id>",
    endpoint="dashboard_subscription",
)
api.add_org_resource(
    DashboardSendableResource,
    "/api/dashboards/<dashboard_id>/sendable",
    endpoint="dashboard_sendable",
)
api.add_org_resource(
    QueryResultResource,
    "/api/query_results/<query_result_id>.<filetype>",
    "/api/query_results/<query_result_id>",
    "/api/queries/<query_id>/results",
    "/api/queries/<query_id>/results.<filetype>",
    "/api/queries/<query_id>/results/<query_result_id>.<filetype>",
    endpoint="query_result",
)
api.add_org_resource(
    JobResource,
    "/api/jobs/<job_id>",
    "/api/queries/<query_id>/jobs/<job_id>",
    endpoint="job",
)

api.add_org_resource(UserListResource, "/api/users", endpoint="users")
api.add_org_resource(UserResource, "/api/users/<user_id>", endpoint="user")
api.add_org_resource(UserInviteResource, "/api/users/<user_id>/invite", endpoint="user_invite")
api.add_org_resource(
    UserResetPasswordResource,
    "/api/users/<user_id>/reset_password",
    endpoint="user_reset_password",
)
api.add_org_resource(
    UserRegenerateApiKeyResource,
    "/api/users/<user_id>/regenerate_api_key",
    endpoint="user_regenerate_api_key",
)
api.add_org_resource(UserDisableResource, "/api/users/<user_id>/disable", endpoint="user_disable")
api.add_org_resource(UserAccessResource, "/api/users/<user_id>/access", endpoint="user_access")
api.add_org_resource(UserScreenResource, "/api/users/<user_id>/screen", endpoint="user_screen")

api.add_org_resource(VisualizationListResource, "/api/visualizations", endpoint="visualizations")
api.add_org_resource(
    VisualizationResource,
    "/api/visualizations/<visualization_id>",
    endpoint="visualization",
)

api.add_org_resource(WidgetListResource, "/api/widgets", endpoint="widgets")
api.add_org_resource(WidgetResource, "/api/widgets/<int:widget_id>", endpoint="widget")

api.add_org_resource(DestinationTypeListResource, "/api/destinations/types", endpoint="destination_types")
api.add_org_resource(DestinationResource, "/api/destinations/<destination_id>", endpoint="destination")
api.add_org_resource(DestinationListResource, "/api/destinations", endpoint="destinations")

api.add_org_resource(QuerySnippetResource, "/api/query_snippets/<snippet_id>", endpoint="query_snippet")
api.add_org_resource(QuerySnippetListResource, "/api/query_snippets", endpoint="query_snippets")

api.add_org_resource(OrganizationSettings, "/api/settings/organization", endpoint="organization_settings")
