import logging
import re
import time

from flask import make_response, request
from flask_restful import abort
from funcy import project
from rq.exceptions import NoSuchJobError
from sqlalchemy.exc import IntegrityError

from sqldesk import models
from sqldesk.handlers.base import (
    BaseResource,
    get_object_or_404,
    require_fields,
)
from sqldesk.permissions import (
    require_access,
    require_admin,
    require_permission,
    view_only,
)
from sqldesk.query_runner import (
    get_configuration_schema_for_query_runner_type,
    query_runners,
)
from sqldesk.serializers import serialize_job
from sqldesk.tasks.general import get_schema, test_connection
from sqldesk.utils import filter_none
from sqldesk.utils.configuration import ConfigurationContainer, ValidationError


class DataSourceTypeListResource(BaseResource):
    @require_admin
    def get(self):
        return [q.to_dict() for q in sorted(query_runners.values(), key=lambda q: q.name().lower())]


#: A queue name is used to build Redis keys and is read by a worker from an
#: environment variable, so it has to survive both. Letters, digits, dash and
#: underscore -- the same set every queue in SQLDesk already uses.
QUEUE_NAME = re.compile(r"^[A-Za-z0-9_-]+$")
MAX_QUEUE_NAME = 64


def _queue_problem(name):
    """
    Why this queue name cannot be used, or None.

    Said rather than silently corrected, because the consequence of a name
    nothing serves is a data source whose queries sit in a queue forever with
    nothing in any log to explain it -- and the person typing it is the one who
    also has to configure a worker for it.
    """
    if not name:
        return None
    if len(name) > MAX_QUEUE_NAME:
        return "A queue name is at most {} characters.".format(MAX_QUEUE_NAME)
    if not QUEUE_NAME.match(name):
        return "A queue name may use letters, digits, dashes and underscores only."
    return None


def _start_with_the_installs_pool(data_source, org):
    """
    A new data source gets a query pool, switched on, when the install says
    new sources should (Settings -> General). Only new ones: an existing
    source keeps whatever somebody chose for it.
    """
    from sqldesk import pools
    from sqldesk.query_runner import query_runners

    runner = query_runners.get(data_source.type)
    # A stream answers from its own window and a Spark cluster runs a
    # notebook's code: neither queues queries, so neither has a pool to size.
    if getattr(runner, "streams_only", False) or getattr(runner, "compute_only", False):
        return
    if not org.get_setting("query_pools_for_new_sources"):
        return
    # On, with no size of its own: it follows the default on Settings ->
    # General, so changing that later changes every pool that follows it.
    data_source.set_limits({pools.ENABLED_OPTION: True})


def _options_problem(type_name, options):
    """
    The data source's own sentence about its settings, for the kinds that have
    one -- a 400 the form can show, where the schema check alone gives a bare
    400 that says nothing.
    """
    check = getattr(query_runners.get(type_name), "options_problem", None)
    problem = check(options) if check else None
    if problem:
        abort(400, message=problem)


def _used_by_notebooks(data_source):
    """How many notebooks run their code on this cluster, for its page."""
    return (
        models.db.session.query(models.db.func.count(models.Notebook.id))
        .filter(
            models.Notebook.org_id == data_source.org_id,
            models.Notebook.is_archived.is_(False),
            models.Notebook.options["compute"].astext == str(data_source.id),
        )
        .scalar()
        or 0
    )


def _switch(key, value):
    if not isinstance(value, bool):
        abort(400, message="{} is true or false.".format(key))
    return value


def _name(key, value):
    return str(value).strip() or None


def _currency(key, value):
    symbol = str(value).strip()
    if len(symbol) > 8:
        abort(400, message="price_currency is a symbol or a code, like $ or CAD.")
    return symbol or None


def _number(key, value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        abort(400, message="{} is a number.".format(key))
    if number < 0:
        abort(400, message="{} cannot be negative.".format(key))
    return int(number) if key == "query_slots" else number


#: How each setting is checked, and what is stored. A switch that is off by
#: default is kept as nothing when off, and one that is on by default as
#: nothing when on; the pool switch is kept either way, because unset means an
#: install from before it existed.
_LIMIT_CHECKS = {
    "query_pool": _name,
    "estimate_cost": lambda key, value: True if _switch(key, value) else None,
    "show_usage": lambda key, value: None if _switch(key, value) else False,
    "pool_enabled": _switch,
    "price_currency": _currency,
}


def _known_pool(name, data_source):
    """
    A shared pool must exist -- made on Admin -> Query Pools or set by the
    deployment -- or a typo becomes a pool of its own that nobody sized. The
    name a source already had is let through, so saving an older source does
    not fail over a pool it was given before this check.
    """
    from sqldesk import pools

    if name is None or name == (data_source.options or {}).get("query_pool"):
        return name
    if pools.shared_size(name) is None:
        abort(400, message="There is no shared pool named {}. Make it on Admin > Query Pools first.".format(name))
    return name


def _checked_limits(limits, data_source):
    """
    The pool and cost settings a request may set, each a number, a name, a
    switch or nothing. A value that is none of those is a 400 rather than a
    pool nobody can read -- `pools.budget` would fall back to the default
    without a word.
    """
    if not isinstance(limits, dict):
        abort(400, message="`limits` is an object.")
    checked = {}
    for key in models.DataSource.LIMIT_OPTIONS:
        if key not in limits:
            continue
        value = limits[key]
        if value is None or value == "":
            checked[key] = None
        else:
            checked[key] = _LIMIT_CHECKS.get(key, _number)(key, value)
    if "query_pool" in checked:
        checked["query_pool"] = _known_pool(checked["query_pool"], data_source)
    return checked


class DataSourceResource(BaseResource):
    def get(self, data_source_id):
        data_source = get_object_or_404(models.DataSource.get_by_id_and_org, data_source_id, self.current_org)
        require_access(data_source, self.current_user, view_only)

        ds = {}
        if self.current_user.has_permission("list_data_sources"):
            # if it's a non-admin, limit the information
            ds = data_source.to_dict(all=self.current_user.has_permission("admin"))

        # add view_only info, required for frontend permissions
        ds["view_only"] = all(project(data_source.groups, self.current_user.group_ids).values())
        if data_source.compute_only:
            ds["used_by_notebooks"] = _used_by_notebooks(data_source)
        self.record_event({"action": "view", "object_id": data_source_id, "object_type": "datasource"})
        return ds

    @require_admin
    def post(self, data_source_id):
        data_source = models.DataSource.get_by_id_and_org(data_source_id, self.current_org)
        req = request.get_json(True)

        schema = get_configuration_schema_for_query_runner_type(req["type"])
        if schema is None:
            abort(400)
        # The pool and cost settings live in `options` beside the connection's,
        # and `update` replaces `options` wholesale: kept aside, put back, and
        # changed only through `limits`.
        kept = data_source.limits
        try:
            data_source.options.set_schema(schema)
            data_source.options.update(filter_none(req["options"]))
        except ValidationError:
            abort(400)
        _options_problem(req["type"], data_source.options.to_dict())
        data_source.set_limits({key: value for key, value in kept.items() if value is not None})
        if "limits" in req:
            data_source.set_limits(_checked_limits(req["limits"], data_source))

        data_source.type = req["type"]
        data_source.name = req["name"]
        # Optional, and absent means "leave it alone" rather than "clear it":
        # the data source form is saved for all sorts of reasons and none of
        # them should silently discard somebody's notes.
        if "description" in req:
            data_source.description = req["description"] or None

        # Which queues this source's queries go on. Until now the only way to
        # set these was an UPDATE against the `data_sources` table, which the
        # Administration page actually told people to run -- and giving a slow
        # warehouse a queue of its own is the single most useful thing an
        # administrator can do to stop it starving everything else.
        #
        # Absent means "leave it alone", like the description. Blank means
        # "back to the default", because a queue name somebody has emptied is
        # a queue name they have withdrawn.
        for field, default in (("queue_name", "queries"), ("scheduled_queue_name", "scheduled_queries")):
            if field in req:
                name = (req[field] or "").strip()
                problem = _queue_problem(name)
                if problem:
                    abort(400, message=problem)
                setattr(data_source, field, name or default)

        models.db.session.add(data_source)

        try:
            models.db.session.commit()
        except IntegrityError as e:
            if req["name"] in str(e):
                abort(
                    400,
                    message="Data source with the name {} already exists.".format(req["name"]),
                )

            abort(400)

        self.record_event({"action": "edit", "object_id": data_source.id, "object_type": "datasource"})

        return data_source.to_dict(all=True)

    @require_admin
    def delete(self, data_source_id):
        data_source = models.DataSource.get_by_id_and_org(data_source_id, self.current_org)
        data_source.delete()

        self.record_event(
            {
                "action": "delete",
                "object_id": data_source_id,
                "object_type": "datasource",
            }
        )

        return make_response("", 204)


class DataSourceListResource(BaseResource):
    @require_permission("list_data_sources")
    def get(self):
        if self.current_user.has_permission("admin"):
            data_sources = models.DataSource.all(self.current_org)
        else:
            data_sources = models.DataSource.all(self.current_org, group_ids=self.current_user.group_ids)

        response = {}
        for ds in data_sources:
            if ds.id in response:
                continue

            try:
                d = ds.to_dict()
                d["view_only"] = all(project(ds.groups, self.current_user.group_ids).values())
                # The editor leaves these out of its picker; Streams uses them.
                d["streams_only"] = ds.streams_only
                # And these: a Spark cluster is a notebook's compute, so the
                # editor and SQL cells leave it out and the compute menu lists it.
                d["compute_only"] = ds.compute_only
                response[ds.id] = d
            except AttributeError:
                logging.exception("Error with DataSource#to_dict (data source id: %d)", ds.id)

        self.record_event(
            {
                "action": "list",
                "object_id": "admin/data_sources",
                "object_type": "datasource",
            }
        )

        return sorted(list(response.values()), key=lambda d: d["name"].lower())

    @require_admin
    def post(self):
        req = request.get_json(True)
        require_fields(req, ("options", "name", "type"))

        schema = get_configuration_schema_for_query_runner_type(req["type"])
        if schema is None:
            abort(400)

        config = ConfigurationContainer(filter_none(req["options"]), schema)
        if not config.is_valid():
            abort(400)
        _options_problem(req["type"], config.to_dict())

        try:
            datasource = models.DataSource.create_with_group(
                org=self.current_org,
                name=req["name"],
                type=req["type"],
                options=config,
                description=req.get("description") or None,
            )
            _start_with_the_installs_pool(datasource, self.current_org)

            models.db.session.commit()
        except IntegrityError as e:
            if req["name"] in str(e):
                abort(
                    400,
                    message="Data source with the name {} already exists.".format(req["name"]),
                )

            abort(400)

        self.record_event(
            {
                "action": "create",
                "object_id": datasource.id,
                "object_type": "datasource",
            }
        )

        return datasource.to_dict(all=True)


class DataSourceSchemaResource(BaseResource):
    def get(self, data_source_id):
        data_source = get_object_or_404(models.DataSource.get_by_id_and_org, data_source_id, self.current_org)
        require_access(data_source, self.current_user, view_only)
        refresh = request.args.get("refresh") is not None

        if not refresh:
            cached_schema = data_source.get_cached_schema()

            if cached_schema is not None:
                return {"schema": cached_schema}

        job = get_schema.delay(data_source.id, refresh, meta=self.job_meta())

        return serialize_job(job)


class DataSourcePauseResource(BaseResource):
    @require_admin
    def post(self, data_source_id):
        data_source = get_object_or_404(models.DataSource.get_by_id_and_org, data_source_id, self.current_org)
        data = request.get_json(force=True, silent=True)
        if data:
            reason = data.get("reason")
        else:
            reason = request.args.get("reason")

        data_source.pause(reason)
        models.db.session.commit()

        self.record_event(
            {
                "action": "pause",
                "object_id": data_source.id,
                "object_type": "datasource",
            }
        )
        return data_source.to_dict()

    @require_admin
    def delete(self, data_source_id):
        data_source = get_object_or_404(models.DataSource.get_by_id_and_org, data_source_id, self.current_org)
        data_source.resume()
        models.db.session.commit()

        self.record_event(
            {
                "action": "resume",
                "object_id": data_source.id,
                "object_type": "datasource",
            }
        )
        return data_source.to_dict()


# How long Test connection waits for its job: the job's 90 s in the queue,
# its 90 s run and the worker's 15 s grace, with room to spare.
TEST_WAIT_SECONDS = 210


def _waited_for(job):
    """
    None once the job has an answer; otherwise what to say instead. A job that
    died has no result, and one that never ran expires from Redis -- neither
    is a success, and neither should make the request fail.
    """
    deadline = time.monotonic() + TEST_WAIT_SECONDS
    try:
        while not (job.is_finished or job.is_failed):
            if time.monotonic() > deadline:
                return "The test did not finish within {} seconds. Try again.".format(TEST_WAIT_SECONDS)
            time.sleep(1)
            job.refresh()
    except NoSuchJobError:
        return "The test never ran: no worker picked it up in time. Try again."
    if job.is_failed:
        return "The test did not finish: the worker running it stopped it. Try again."
    return None


class DataSourceTestResource(BaseResource):
    @require_admin
    def post(self, data_source_id):
        data_source = get_object_or_404(models.DataSource.get_by_id_and_org, data_source_id, self.current_org)

        response = {}

        job = test_connection.delay(data_source.id)
        unanswered = _waited_for(job)

        if unanswered:
            response = {"message": unanswered, "ok": False}
        elif isinstance(job.result, Exception):
            response = {"message": str(job.result), "ok": False}
        elif isinstance(job.result, dict):
            # A test that reports what it checked, one line each -- a Spark
            # cluster, where "connected" and "usable" are different answers.
            response = {
                "ok": bool(job.result.get("ok")),
                "message": job.result.get("message") or "",
                "checks": list(job.result.get("checks") or []),
            }
            if job.result.get("spark_version"):
                from sqldesk.notebooks import compute

                compute.remember_spark_version(data_source.id, job.result["spark_version"])
        else:
            response = {"message": "success", "ok": True}

        self.record_event(
            {
                "action": "test",
                "object_id": data_source_id,
                "object_type": "datasource",
                "result": response,
            }
        )
        return response
