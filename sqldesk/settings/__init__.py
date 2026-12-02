import importlib
import logging
import os
import ssl

from flask_talisman import talisman
from funcy import distinct, remove

from sqldesk.settings.helpers import (
    add_decode_responses_to_redis_url,
    array_from_string,
    cast_int_or_default,
    fix_assets_path,
    int_or_none,
    parse_boolean,
    set_from_string,
)
from sqldesk.settings.organization import DATE_FORMAT, TIME_FORMAT  # noqa

# _REDIS_URL is the unchanged REDIS_URL we get from env vars, to be used later with RQ
_REDIS_URL = os.environ.get("SQLDESK_REDIS_URL", os.environ.get("REDIS_URL", "redis://localhost:6379/0"))
# This is the one to use for SQLDesk' own connection:
REDIS_URL = add_decode_responses_to_redis_url(_REDIS_URL)
PROXIES_COUNT = int(os.environ.get("SQLDESK_PROXIES_COUNT", "1"))

STATSD_HOST = os.environ.get("SQLDESK_STATSD_HOST", "127.0.0.1")
STATSD_PORT = int(os.environ.get("SQLDESK_STATSD_PORT", "8125"))
STATSD_PREFIX = os.environ.get("SQLDESK_STATSD_PREFIX", "sqldesk")

# Connection settings for SQLDesk's own database (where we store the queries, results, etc)
SQLALCHEMY_DATABASE_URI = os.environ.get(
    "SQLDESK_DATABASE_URL", os.environ.get("DATABASE_URL", "postgresql:///postgres")
)
SQLALCHEMY_MAX_OVERFLOW = int_or_none(os.environ.get("SQLALCHEMY_MAX_OVERFLOW"))
SQLALCHEMY_POOL_SIZE = int_or_none(os.environ.get("SQLALCHEMY_POOL_SIZE"))
SQLALCHEMY_DISABLE_POOL = parse_boolean(os.environ.get("SQLALCHEMY_DISABLE_POOL", "false"))

# Check a pooled connection is alive before handing it out.
#
# On by default. A connection pooled across a Postgres restart, a failover or
# an idle-connection timeout on a proxy is dead in a way nothing notices until
# a request uses it, and then that request is a 500 for no reason anybody can
# see. The check is one round trip on a connection that has been sitting idle,
# which is cheaper than the first thing any handler does with it.
SQLALCHEMY_ENABLE_POOL_PRE_PING = parse_boolean(os.environ.get("SQLALCHEMY_ENABLE_POOL_PRE_PING", "true"))

# Which process this is: "server", "worker", "scheduler", or empty for a
# manage command or a test. Set by bin/docker-entrypoint, and read only to
# decide the statement timeout below -- the web tier can afford a short one
# and a worker cannot.
PROCESS_ROLE = os.environ.get("SQLDESK_PROCESS_ROLE", "")

# How long a statement from the *web* tier may run, in milliseconds.
#
# Nothing a request does should take thirty seconds: a query against a data
# source runs on a worker, not here. Without this, one lock or one bad plan
# holds a gunicorn worker until gunicorn's own timeout kills the worker
# outright -- taking the other requests it was serving with it. Postgres
# cancelling one statement costs one request.
#
# Deliberately not applied to workers: storing a very large result is a single
# long INSERT, and killing it would fail a query that had already run.
SQLALCHEMY_STATEMENT_TIMEOUT_MS = int(os.environ.get("SQLALCHEMY_STATEMENT_TIMEOUT_MS", "30000"))

# And how long a transaction may sit open having done nothing, in
# milliseconds. A handler that opens a transaction and then waits on something
# slow -- a data source's test connection, an HTTP call -- holds its row locks
# the whole time, and a VACUUM cannot clean up behind it.
SQLALCHEMY_IDLE_IN_TRANSACTION_TIMEOUT_MS = int(os.environ.get("SQLALCHEMY_IDLE_IN_TRANSACTION_TIMEOUT_MS", "60000"))
SQLALCHEMY_TRACK_MODIFICATIONS = False
SQLALCHEMY_ECHO = False

RQ_REDIS_URL = os.environ.get("RQ_REDIS_URL", _REDIS_URL)

# The following enables periodic job (every 5 minutes) of removing unused query results.
QUERY_RESULTS_CLEANUP_ENABLED = parse_boolean(os.environ.get("SQLDESK_QUERY_RESULTS_CLEANUP_ENABLED", "true"))
# Raised from 100. The cleanup job runs every 5 minutes, so the old default
# capped eviction at 288 x 100 = 28,800 rows a day -- about 20 results a minute.
# A few hundred queries on short schedules exceeds that, and once it does,
# query_results grows without bound forever with nothing saying so. 1,000 gives
# ten times the headroom and is still a trivial DELETE; raise it further if
# cleanup_query_results starts logging that it hit the cap.
QUERY_RESULTS_CLEANUP_COUNT = int(os.environ.get("SQLDESK_QUERY_RESULTS_CLEANUP_COUNT", "1000"))
QUERY_RESULTS_CLEANUP_MAX_AGE = int(os.environ.get("SQLDESK_QUERY_RESULTS_CLEANUP_MAX_AGE", "7"))

# `events` gets a row every time anyone runs a query, each carrying the full
# query text, so it is the fastest-growing table in the schema and the one
# nobody thinks to look at. Kept for a quarter by default, which is long
# enough for "who ran that, and when" and short enough not to become the
# largest thing in the database.
EVENTS_CLEANUP_MAX_AGE = int(os.environ.get("SQLDESK_EVENTS_CLEANUP_MAX_AGE", "90"))
EVENTS_CLEANUP_COUNT = int(os.environ.get("SQLDESK_EVENTS_CLEANUP_COUNT", "10000"))

QUERY_RESULTS_EXPIRED_TTL_ENABLED = parse_boolean(os.environ.get("SQLDESK_QUERY_RESULTS_EXPIRED_TTL_ENABLED", "false"))
# default set query results expired ttl 86400 seconds
QUERY_RESULTS_EXPIRED_TTL = int(os.environ.get("SQLDESK_QUERY_RESULTS_EXPIRED_TTL", "86400"))
# The most of one query's result a worker keeps, as JSON, in megabytes; 0 for
# no limit. Past it the runner stops fetching, cancels the rest on the
# warehouse, and stores what it has, marked truncated. A worker process holds
# about eight times the limit at its peak -- measured on a real worker, the
# rows as Python objects plus the JSON -- and the chart runs two at once beside
# ~600 MB of its own, so 50 MB keeps its 2 GiB workers clear of the kernel's
# OOM killer, which takes the whole container and every query on it. 100 MB
# did not: one million-row Trino result killed a worker at that limit. Raise
# it with the workers' memory: 600 MB + processes x limit x 8.
QUERY_RESULT_MAX_MB = int(os.environ.get("SQLDESK_QUERY_RESULT_MAX_MB", "50"))

# Minutes between background schema refreshes. Every data source is read on
# every pass, and on a warehouse with thousands of tables one pass is minutes
# of work -- so at the old default of 30 an install with a few large sources
# spent much of its time rebuilding schemas nobody had asked about.
#
# Three hours instead. What that costs is bounded and recoverable rather than
# nothing at all, so it is worth being plain about:
#
# * Autocomplete and the schema browser can be up to three hours behind. The
#   browser's refresh button forces a live read of the one source in front of
#   you, which is the cure for the case anybody actually notices.
# * The catalog MCP answers from is harvested off this same cached copy (see
#   tasks/catalog.py), so a table added since the last pass is invisible to an
#   agent too, for up to this interval plus CATALOG_HARVEST_SCHEDULE.
# * Running a query is unaffected. The cache is only ever a cache -- a miss
#   reads the warehouse -- so nothing here decides whether SQL succeeds.
#
# Lower it where people add tables all day. Leaving one heavy source out
# entirely is cheaper than shortening the interval for everything: see
# `data_sources:schema:blacklist` in tasks/queries/maintenance.py.
SCHEMAS_REFRESH_SCHEDULE = int(os.environ.get("SQLDESK_SCHEMAS_REFRESH_SCHEDULE", 180))
SCHEMAS_REFRESH_TIMEOUT = int(os.environ.get("SQLDESK_SCHEMAS_REFRESH_TIMEOUT", 300))

AUTH_TYPE = os.environ.get("SQLDESK_AUTH_TYPE", "api_key")
INVITATION_TOKEN_MAX_AGE = int(os.environ.get("SQLDESK_INVITATION_TOKEN_MAX_AGE", 60 * 60 * 24 * 7))

# The secret key to use in the Flask app for various cryptographic features
SECRET_KEY = os.environ.get("SQLDESK_COOKIE_SECRET")

if SECRET_KEY is None:
    raise Exception(
        "You must set the SQLDESK_COOKIE_SECRET environment variable. See https://sqldesk.org/guide/deploying.html#settings for more information."
    )

# The secret key to use when encrypting data source options
DATASOURCE_SECRET_KEY = os.environ.get("SQLDESK_SECRET_KEY", SECRET_KEY)

# Whether and how to redirect non-HTTP requests to HTTPS. Disabled by default.
ENFORCE_HTTPS = parse_boolean(os.environ.get("SQLDESK_ENFORCE_HTTPS", "false"))
ENFORCE_HTTPS_PERMANENT = parse_boolean(os.environ.get("SQLDESK_ENFORCE_HTTPS_PERMANENT", "false"))
# Whether file downloads are enforced or not.
ENFORCE_FILE_SAVE = parse_boolean(os.environ.get("SQLDESK_ENFORCE_FILE_SAVE", "true"))

# Whether api calls using the json query runner will block private addresses
ENFORCE_PRIVATE_ADDRESS_BLOCK = parse_boolean(os.environ.get("SQLDESK_ENFORCE_PRIVATE_IP_BLOCK", "true"))

# Whether to use secure cookies by default.
# Secure whenever the address people use is https, which includes TLS
# terminated at a proxy: the session cookie must not travel over a plain
# http:// link to the same host. `SQLDESK_ENFORCE_HTTPS` is only for when
# SQLDesk itself does the redirect.
_HOST_IS_HTTPS = os.environ.get("SQLDESK_HOST", "").strip().lower().startswith("https://")
COOKIES_SECURE = parse_boolean(os.environ.get("SQLDESK_COOKIES_SECURE", str(ENFORCE_HTTPS or _HOST_IS_HTTPS)))
# Whether the session cookie is set to secure.
SESSION_COOKIE_SECURE = parse_boolean(os.environ.get("SQLDESK_SESSION_COOKIE_SECURE") or str(COOKIES_SECURE))
# Whether the session cookie is set HttpOnly.
SESSION_COOKIE_HTTPONLY = parse_boolean(os.environ.get("SQLDESK_SESSION_COOKIE_HTTPONLY", "true"))
SESSION_EXPIRY_TIME = int(os.environ.get("SQLDESK_SESSION_EXPIRY_TIME", 60 * 60 * 6))
SESSION_COOKIE_NAME = os.environ.get("SQLDESK_SESSION_COOKIE_NAME", "session")

# Whether the session cookie is set to secure.
REMEMBER_COOKIE_SECURE = parse_boolean(os.environ.get("SQLDESK_REMEMBER_COOKIE_SECURE") or str(COOKIES_SECURE))
# Whether the remember cookie is set HttpOnly.
REMEMBER_COOKIE_HTTPONLY = parse_boolean(os.environ.get("SQLDESK_REMEMBER_COOKIE_HTTPONLY", "true"))
# The amount of time before the remember cookie expires.
REMEMBER_COOKIE_DURATION = int(os.environ.get("SQLDESK_REMEMBER_COOKIE_DURATION", 60 * 60 * 24 * 31))

# Doesn't set X-Frame-Options by default since it's highly dependent
# on the specific deployment.
# See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Frame-Options
# for more information.
FRAME_OPTIONS = os.environ.get("SQLDESK_FRAME_OPTIONS", "deny")
FRAME_OPTIONS_ALLOW_FROM = os.environ.get("SQLDESK_FRAME_OPTIONS_ALLOW_FROM", "")

# Whether and how to send Strict-Transport-Security response headers.
# See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Strict-Transport-Security
# for more information.
HSTS_ENABLED = parse_boolean(os.environ.get("SQLDESK_HSTS_ENABLED") or str(ENFORCE_HTTPS))
HSTS_PRELOAD = parse_boolean(os.environ.get("SQLDESK_HSTS_PRELOAD", "false"))
HSTS_MAX_AGE = int(os.environ.get("SQLDESK_HSTS_MAX_AGE", talisman.ONE_YEAR_IN_SECS))
HSTS_INCLUDE_SUBDOMAINS = parse_boolean(os.environ.get("SQLDESK_HSTS_INCLUDE_SUBDOMAINS", "false"))

# Whether and how to send Content-Security-Policy response headers.
# See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Security-Policy
# for more information.
# Overriding this value via an environment variables requires setting it
# as a string in the general CSP format of a semicolon separated list of
# individual CSP directives, see https://github.com/GoogleCloudPlatform/flask-talisman#example-7
# for more information.
#
# No frame-src beyond the default: the help "?" opens the docs in a new tab
# rather than framing them, so nothing outside SQLDesk is ever framed.
CONTENT_SECURITY_POLICY = os.environ.get(
    "SQLDESK_CONTENT_SECURITY_POLICY",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-eval'; font-src 'self' data:; img-src 'self' http: https: data: blob:; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'self';",
)
CONTENT_SECURITY_POLICY_REPORT_URI = os.environ.get("SQLDESK_CONTENT_SECURITY_POLICY_REPORT_URI", "")
CONTENT_SECURITY_POLICY_REPORT_ONLY = parse_boolean(
    os.environ.get("SQLDESK_CONTENT_SECURITY_POLICY_REPORT_ONLY", "false")
)
CONTENT_SECURITY_POLICY_NONCE_IN = array_from_string(os.environ.get("SQLDESK_CONTENT_SECURITY_POLICY_NONCE_IN", ""))

# Whether and how to send Referrer-Policy response headers. Defaults to
# 'strict-origin-when-cross-origin'.
# See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Referrer-Policy
# for more information.
REFERRER_POLICY = os.environ.get("SQLDESK_REFERRER_POLICY", "strict-origin-when-cross-origin")
# Whether and how to send Feature-Policy response headers. Defaults to
# an empty value.
# See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Feature-Policy
# for more information.
FEATURE_POLICY = os.environ.get("SQLDESK_FEATURE_POLICY", "")

MULTI_ORG = parse_boolean(os.environ.get("SQLDESK_MULTI_ORG", "false"))

# If SQLDesk is behind a proxy it might sometimes receive a X-Forwarded-Proto of HTTP
# even if your actual SQLDesk URL scheme is HTTPS. This will cause Flask to build
# the OAuth redirect URL incorrectly thus failing auth. This is especially common if
# you're behind a SSL/TCP configured AWS ELB or similar.
# This setting will force the URL scheme.
GOOGLE_OAUTH_SCHEME_OVERRIDE = os.environ.get("SQLDESK_GOOGLE_OAUTH_SCHEME_OVERRIDE", "")

GOOGLE_CLIENT_ID = os.environ.get("SQLDESK_GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET = os.environ.get("SQLDESK_GOOGLE_CLIENT_SECRET", "")
GOOGLE_OAUTH_ENABLED = bool(GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)

# If SQLDesk is behind a proxy it might sometimes receive a X-Forwarded-Proto of HTTP
# even if your actual SQLDesk URL scheme is HTTPS. This will cause Flask to build
# the SAML redirect URL incorrect thus failing auth. This is especially common if
# you're behind a SSL/TCP configured AWS ELB or similar.
# This setting will force the URL scheme.
SAML_SCHEME_OVERRIDE = os.environ.get("SQLDESK_SAML_SCHEME_OVERRIDE", "")

SAML_ENCRYPTION_PEM_PATH = os.environ.get("SQLDESK_SAML_ENCRYPTION_PEM_PATH", "")
SAML_ENCRYPTION_CERT_PATH = os.environ.get("SQLDESK_SAML_ENCRYPTION_CERT_PATH", "")
SAML_ENCRYPTION_ENABLED = SAML_ENCRYPTION_PEM_PATH != "" and SAML_ENCRYPTION_CERT_PATH != ""

# Enables the use of an externally-provided and trusted remote user via an HTTP
# header.  The "user" must be an email address.
#
# By default the trusted header is X-Forwarded-Remote-User.  You can change
# this by setting SQLDESK_REMOTE_USER_HEADER.
#
# Enabling this authentication method is *potentially dangerous*, and it is
# your responsibility to ensure that only a trusted frontend (usually on the
# same server) can talk to the backend server, otherwise people will be
# able to login as anyone they want by directly talking to the backend.
# You must *also* ensure that any special header in the original request is
# removed or always overwritten by your frontend, otherwise your frontend may
# pass it through to the backend unchanged.
#
# Note that the remote user is only checked once, upon the first need
# for a login, and then set a cookie which keeps the user logged in.  Dropping
# the remote user header after subsequent requests won't automatically log the
# user out.  Doing so could be done with further work, but usually it's
# unnecessary.
#
# If you also set the organization setting auth_password_login_enabled to false,
# then your authentication will be seamless.  Otherwise a link will be presented
# on the login page to trigger remote user auth.
REMOTE_USER_LOGIN_ENABLED = parse_boolean(os.environ.get("SQLDESK_REMOTE_USER_LOGIN_ENABLED", "false"))
REMOTE_USER_HEADER = os.environ.get("SQLDESK_REMOTE_USER_HEADER", "X-Forwarded-Remote-User")

# If the organization setting auth_password_login_enabled is not false, then users will still be
# able to login through SQLDesk instead of the LDAP server
LDAP_LOGIN_ENABLED = parse_boolean(os.environ.get("SQLDESK_LDAP_LOGIN_ENABLED", "false"))
# Bind LDAP using SSL. Default is False
LDAP_SSL = parse_boolean(os.environ.get("SQLDESK_LDAP_USE_SSL", "false"))
# Choose authentication method(SIMPLE, ANONYMOUS or NTLM). Default is SIMPLE
LDAP_AUTH_METHOD = os.environ.get("SQLDESK_LDAP_AUTH_METHOD", "SIMPLE")
# The LDAP directory address (ex. ldap://10.0.10.1:389)
LDAP_HOST_URL = os.environ.get("SQLDESK_LDAP_URL", None)
# The DN & password used to connect to LDAP to determine the identity of the user being authenticated.
# For AD this should be "org\\user".
LDAP_BIND_DN = os.environ.get("SQLDESK_LDAP_BIND_DN", None)
LDAP_BIND_DN_PASSWORD = os.environ.get("SQLDESK_LDAP_BIND_DN_PASSWORD", "")
# AD/LDAP email and display name keys
LDAP_DISPLAY_NAME_KEY = os.environ.get("SQLDESK_LDAP_DISPLAY_NAME_KEY", "displayName")
LDAP_EMAIL_KEY = os.environ.get("SQLDESK_LDAP_EMAIL_KEY", "mail")
# Prompt that should be shown above username/email field.
LDAP_CUSTOM_USERNAME_PROMPT = os.environ.get("SQLDESK_LDAP_CUSTOM_USERNAME_PROMPT", "LDAP/AD/SSO username:")
# LDAP Search DN TEMPLATE (for AD this should be "(sAMAccountName=%(username)s)"")
LDAP_SEARCH_TEMPLATE = os.environ.get("SQLDESK_LDAP_SEARCH_TEMPLATE", "(cn=%(username)s)")
# The schema to bind to (ex. cn=users,dc=ORG,dc=local)
LDAP_SEARCH_DN = os.environ.get("SQLDESK_LDAP_SEARCH_DN", os.environ.get("SQLDESK_SEARCH_DN"))

STATIC_ASSETS_PATH = fix_assets_path(os.environ.get("SQLDESK_STATIC_ASSETS_PATH", "../client/dist/"))
FLASK_TEMPLATE_PATH = fix_assets_path(os.environ.get("SQLDESK_FLASK_TEMPLATE_PATH", STATIC_ASSETS_PATH))

# Root directory for server-side storage of user-uploaded files (e.g. files queried via the DuckDB data source).
UPLOAD_ROOT = fix_assets_path(os.environ.get("SQLDESK_UPLOAD_ROOT", "../uploads/"))
UPLOAD_MAX_SIZE_MB = int(os.environ.get("SQLDESK_UPLOAD_MAX_SIZE_MB", "200"))
UPLOAD_ALLOWED_EXTENSIONS = set_from_string(os.environ.get("SQLDESK_UPLOAD_ALLOWED_EXTENSIONS", "csv,parquet"))

#: How long an uploaded file is kept before it expires, in days. 0 keeps
#: everything forever, which is what SQLDesk did until now -- and on
#: 2026-09-28 the development disk reached 100% and took Postgres with it,
#: because nothing bounded what was being stored.
#:
#: Seven, because most uploads are somebody checking a CSV once and those
#: should not be on a disk in a year. Nothing is ever deleted without a
#: warning somebody could act on: the uploader is mailed the day before with a
#: button that keeps it.
UPLOAD_LIFETIME_DAYS = int(os.environ.get("SQLDESK_UPLOAD_LIFETIME_DAYS", "7"))

#: How many days unqueried before a file stops being registered with DuckDB.
#: 0 never unloads. This is the cheap, reversible half of the lifecycle: the
#: file keeps its disk space and comes back on the next query that names it.
#: What it stops costing is the schema inference every worker pays, for every
#: query, for every file nobody is using.
UPLOAD_UNLOAD_AFTER_DAYS = int(os.environ.get("SQLDESK_UPLOAD_UNLOAD_AFTER_DAYS", "3"))

#: A ceiling on everything uploaded, in megabytes. 0 is no ceiling. Checked at
#: upload time with the numbers in the message, because "quota exceeded" with
#: no figures is a message nobody can act on.
UPLOAD_QUOTA_MB = int(os.environ.get("SQLDESK_UPLOAD_QUOTA_MB", "5120"))

#: The storage format DuckDB writes, for every file we create.
#:
#: DuckDB 2.0 writes storage version 69; 1.5.6, which 0.7.x shipped, reads
#: only 64 to 68. So a stream window or an uploaded database that 0.8 has
#: written is one 0.7.10 cannot open, and an operator who upgraded and wanted
#: to go back would find every stream store unreadable. Kafka is the source of
#: truth for those, so nothing is *lost* -- but "delete these files before you
#: roll back" is a sentence no release should need.
#:
#: Writing the older format costs nothing measurable and keeps the upgrade
#: reversible, so it is the default. An install that will never go back can
#: set this to `latest` and have whatever 2.0 improved about the format; it is
#: a one-way door the moment they do.
#:
#: Only applies to files DuckDB *writes*. Opening one read-write does not
#: rewrite it, which is what keeps somebody's own uploaded database intact.
DUCKDB_STORAGE_COMPATIBILITY = os.environ.get("SQLDESK_DUCKDB_STORAGE_COMPATIBILITY", "v1.5.0")
# Time limit (in seconds) for scheduled queries. Set this to -1 to execute without a time limit.
# Time limit (in seconds) for adhoc queries. Set this to -1 to execute without
# a time limit.
#
# Fifteen minutes rather than no limit at all. A query with no limit holds a
# worker for as long as the warehouse will keep the connection open -- hours,
# in the cases that matter -- while passing every health probe, so an install
# loses its capacity to something nobody is waiting for any more.
#
# Fifteen rather than five because a real warehouse has real slow queries: an
# unindexed join over a year of events, a first run against cold storage. The
# number is high enough that an honest query finishes and low enough that a
# runaway one is not still holding a worker after lunch. Raise it per install
# with SQLDESK_ADHOC_QUERY_TIME_LIMIT, or set -1 for no limit at all.
ADHOC_QUERY_TIME_LIMIT = int(os.environ.get("SQLDESK_ADHOC_QUERY_TIME_LIMIT", 900))

#: And for a scheduled one, which nobody is sitting in front of: half an hour.
#: Same reasoning, longer rope -- an overnight roll-up is allowed to be slow,
#: but not allowed to hold a worker until somebody notices next week.
SCHEDULED_QUERY_TIME_LIMIT = int(os.environ.get("SQLDESK_SCHEDULED_QUERY_TIME_LIMIT", 1800))

JOB_EXPIRY_TIME = int(os.environ.get("SQLDESK_JOB_EXPIRY_TIME", 3600 * 12))

#: How long a finished job's record stays in Redis.
#:
#: Ten minutes, not the twelve hours the lock uses. The record exists so the
#: browser that asked can be told the query is done; it then reads the result
#: from Postgres and never asks again. Twelve hours of them is a Redis full of
#: answers to questions nobody is going to ask -- and on an install that runs
#: a few thousand queries a day, most of what is in there.
JOB_RESULT_TTL = int(os.environ.get("SQLDESK_JOB_RESULT_TTL", 600))
JOB_DEFAULT_FAILURE_TTL = int(os.environ.get("SQLDESK_JOB_DEFAULT_FAILURE_TTL", 7 * 24 * 60 * 60))

LOG_LEVEL = os.environ.get("SQLDESK_LOG_LEVEL", "INFO")
LOG_STDOUT = parse_boolean(os.environ.get("SQLDESK_LOG_STDOUT", "false"))
LOG_PREFIX = os.environ.get("SQLDESK_LOG_PREFIX", "")
LOG_FORMAT = os.environ.get(
    "SQLDESK_LOG_FORMAT",
    LOG_PREFIX + "[%(asctime)s][PID:%(process)d][%(levelname)s][%(name)s] %(message)s",
)
RQ_WORKER_JOB_LOG_FORMAT = os.environ.get(
    "SQLDESK_RQ_WORKER_JOB_LOG_FORMAT",
    (
        LOG_PREFIX + "[%(asctime)s][PID:%(process)d][%(levelname)s][%(name)s] "
        "job.func_name=%(job_func_name)s "
        "job.id=%(job_id)s %(message)s"
    ),
)

# Mail settings:
MAIL_SERVER = os.environ.get("SQLDESK_MAIL_SERVER", "localhost")
MAIL_PORT = int(os.environ.get("SQLDESK_MAIL_PORT", 25))
MAIL_USE_TLS = parse_boolean(os.environ.get("SQLDESK_MAIL_USE_TLS", "false"))
MAIL_USE_SSL = parse_boolean(os.environ.get("SQLDESK_MAIL_USE_SSL", "false"))
MAIL_USERNAME = os.environ.get("SQLDESK_MAIL_USERNAME", None)
MAIL_PASSWORD = os.environ.get("SQLDESK_MAIL_PASSWORD", None)
MAIL_DEFAULT_SENDER = os.environ.get("SQLDESK_MAIL_DEFAULT_SENDER", None)
MAIL_MAX_EMAILS = os.environ.get("SQLDESK_MAIL_MAX_EMAILS", None)
MAIL_ASCII_ATTACHMENTS = parse_boolean(os.environ.get("SQLDESK_MAIL_ASCII_ATTACHMENTS", "false"))


def email_server_is_configured():
    return MAIL_DEFAULT_SENDER is not None


HOST = os.environ.get("SQLDESK_HOST", "")

SEND_FAILURE_EMAIL_INTERVAL = int(os.environ.get("SQLDESK_SEND_FAILURE_EMAIL_INTERVAL", 60))
MAX_FAILURE_REPORTS_PER_QUERY = int(os.environ.get("SQLDESK_MAX_FAILURE_REPORTS_PER_QUERY", 100))

ALERTS_DEFAULT_MAIL_SUBJECT_TEMPLATE = os.environ.get(
    "SQLDESK_ALERTS_DEFAULT_MAIL_SUBJECT_TEMPLATE", "Alert: {alert_name} changed status to {state}"
)

SQLDESK_ALERTS_DEFAULT_MAIL_BODY_TEMPLATE_FILE = os.environ.get(
    "SQLDESK_ALERTS_DEFAULT_MAIL_BODY_TEMPLATE_FILE", fix_assets_path("templates/emails/alert.html")
)

# How many requests are allowed per IP to the login page before
# being throttled?
# See https://flask-limiter.readthedocs.io/en/stable/#rate-limit-string-notation

RATELIMIT_ENABLED = parse_boolean(os.environ.get("SQLDESK_RATELIMIT_ENABLED", "true"))
THROTTLE_LOGIN_PATTERN = os.environ.get("SQLDESK_THROTTLE_LOGIN_PATTERN", "50/hour")
LIMITER_STORAGE = os.environ.get("SQLDESK_LIMITER_STORAGE", REDIS_URL)
THROTTLE_PASS_RESET_PATTERN = os.environ.get("SQLDESK_THROTTLE_PASS_RESET_PATTERN", "10/hour")

# CORS settings for the Query Result API (and possibly future external APIs).
# In most cases all you need to do is set SQLDESK_CORS_ACCESS_CONTROL_ALLOW_ORIGIN
# to the calling domain (or domains in a comma separated list).
ACCESS_CONTROL_ALLOW_ORIGIN = set_from_string(os.environ.get("SQLDESK_CORS_ACCESS_CONTROL_ALLOW_ORIGIN", ""))
ACCESS_CONTROL_ALLOW_CREDENTIALS = parse_boolean(
    os.environ.get("SQLDESK_CORS_ACCESS_CONTROL_ALLOW_CREDENTIALS", "false")
)
ACCESS_CONTROL_REQUEST_METHOD = os.environ.get("SQLDESK_CORS_ACCESS_CONTROL_REQUEST_METHOD", "GET, POST, PUT")
ACCESS_CONTROL_ALLOW_HEADERS = os.environ.get("SQLDESK_CORS_ACCESS_CONTROL_ALLOW_HEADERS", "Content-Type")

# Query Runners
default_query_runners = [
    "sqldesk.query_runner.athena",
    "sqldesk.query_runner.big_query",
    "sqldesk.query_runner.google_spreadsheets",
    "sqldesk.query_runner.graphite",
    "sqldesk.query_runner.mongodb",
    "sqldesk.query_runner.couchbase",
    "sqldesk.query_runner.mysql",
    "sqldesk.query_runner.pg",
    "sqldesk.query_runner.url",
    "sqldesk.query_runner.influx_db",
    "sqldesk.query_runner.influx_db_v2",
    "sqldesk.query_runner.elasticsearch",
    "sqldesk.query_runner.elasticsearch2",
    "sqldesk.query_runner.amazon_elasticsearch",
    "sqldesk.query_runner.trino",
    "sqldesk.query_runner.presto",
    "sqldesk.query_runner.pinot",
    "sqldesk.query_runner.databricks",
    "sqldesk.query_runner.hive_ds",
    "sqldesk.query_runner.impala_ds",
    "sqldesk.query_runner.vertica",
    "sqldesk.query_runner.clickhouse",
    "sqldesk.query_runner.tinybird",
    "sqldesk.query_runner.yandex_metrica",
    "sqldesk.query_runner.yandex_disk",
    "sqldesk.query_runner.rockset",
    "sqldesk.query_runner.treasuredata",
    "sqldesk.query_runner.sqlite",
    "sqldesk.query_runner.mssql",
    "sqldesk.query_runner.mssql_odbc",
    "sqldesk.query_runner.memsql_ds",
    "sqldesk.query_runner.jql",
    "sqldesk.query_runner.google_analytics",
    "sqldesk.query_runner.axibase_tsd",
    "sqldesk.query_runner.salesforce",
    "sqldesk.query_runner.query_results",
    "sqldesk.query_runner.prometheus",
    "sqldesk.query_runner.db2",
    "sqldesk.query_runner.druid",
    "sqldesk.query_runner.kylin",
    "sqldesk.query_runner.drill",
    "sqldesk.query_runner.uptycs",
    "sqldesk.query_runner.snowflake",
    "sqldesk.query_runner.phoenix",
    "sqldesk.query_runner.json_ds",
    "sqldesk.query_runner.cass",
    "sqldesk.query_runner.dgraph",
    "sqldesk.query_runner.azure_kusto",
    "sqldesk.query_runner.exasol",
    "sqldesk.query_runner.cloudwatch",
    "sqldesk.query_runner.cloudwatch_insights",
    "sqldesk.query_runner.corporate_memory",
    "sqldesk.query_runner.sparql_endpoint",
    "sqldesk.query_runner.excel",
    "sqldesk.query_runner.csv",
    "sqldesk.query_runner.databend",
    "sqldesk.query_runner.nz",
    "sqldesk.query_runner.arango",
    "sqldesk.query_runner.google_analytics4",
    "sqldesk.query_runner.google_search_console",
    "sqldesk.query_runner.ignite",
    "sqldesk.query_runner.oracle",
    "sqldesk.query_runner.e6data",
    "sqldesk.query_runner.risingwave",
    "sqldesk.query_runner.d1",
    "sqldesk.query_runner.duckdb",
    "sqldesk.query_runner.kafka_stream",
    "sqldesk.query_runner.spark_connect",
]

enabled_query_runners = array_from_string(
    os.environ.get("SQLDESK_ENABLED_QUERY_RUNNERS", ",".join(default_query_runners))
)
additional_query_runners = array_from_string(os.environ.get("SQLDESK_ADDITIONAL_QUERY_RUNNERS", ""))
disabled_query_runners = array_from_string(os.environ.get("SQLDESK_DISABLED_QUERY_RUNNERS", ""))

QUERY_RUNNERS = remove(
    set(disabled_query_runners),
    distinct(enabled_query_runners + additional_query_runners),
)

dynamic_settings = importlib.import_module(
    os.environ.get("SQLDESK_DYNAMIC_SETTINGS_MODULE", "sqldesk.settings.dynamic_settings")
)

# Destinations
default_destinations = [
    "sqldesk.destinations.email",
    "sqldesk.destinations.slack",
    # Both Slacks on purpose. The webhook one needs nothing but a URL; this one
    # needs the app installed under Settings -> Slack and can carry the
    # picture, which a webhook cannot.
    "sqldesk.destinations.slack_app",
    "sqldesk.destinations.webhook",
    "sqldesk.destinations.discord",
    "sqldesk.destinations.mattermost",
    "sqldesk.destinations.chatwork",
    "sqldesk.destinations.pagerduty",
    "sqldesk.destinations.hangoutschat",
    "sqldesk.destinations.microsoft_teams_webhook",
    "sqldesk.destinations.asana",
    "sqldesk.destinations.webex",
    "sqldesk.destinations.datadog",
]

enabled_destinations = array_from_string(
    os.environ.get("SQLDESK_ENABLED_DESTINATIONS", ",".join(default_destinations))
)
additional_destinations = array_from_string(os.environ.get("SQLDESK_ADDITIONAL_DESTINATIONS", ""))

DESTINATIONS = distinct(enabled_destinations + additional_destinations)

EVENT_REPORTING_WEBHOOKS = array_from_string(os.environ.get("SQLDESK_EVENT_REPORTING_WEBHOOKS", ""))

# Nothing compressed a response before 0.7.2 -- not the app, not the chart, not
# the ingress. A 20k-row result sent 3.7 MB and the 6.7 MB of JS and CSS behind
# a cold page load went out byte for byte. The levels are the measured ones; see
# sqldesk/compression.py for the figures and why level 9 is not among them.
COMPRESS_RESPONSES = parse_boolean(os.environ.get("SQLDESK_COMPRESS_RESPONSES", "true"))
COMPRESS_GZIP_LEVEL = int(os.environ.get("SQLDESK_COMPRESS_GZIP_LEVEL", 6))
COMPRESS_BROTLI_LEVEL = int(os.environ.get("SQLDESK_COMPRESS_BROTLI_LEVEL", 4))

# Support for Sentry (https://getsentry.com/). Just set your Sentry DSN to enable it:
SENTRY_DSN = os.environ.get("SQLDESK_SENTRY_DSN", "")
SENTRY_ENVIRONMENT = os.environ.get("SQLDESK_SENTRY_ENVIRONMENT")

# Client side toggles:
# An ordinary dashboard's auto-refresh is a timer in every open tab, so it
# starts at ten minutes; anything faster is what live dashboards are for,
# which run the queries once on the server however many people watch. Values
# under the minimum are dropped even when set explicitly.
DASHBOARD_REFRESH_MINIMUM = 600
DASHBOARD_REFRESH_INTERVALS = [
    interval
    for interval in map(
        int,
        array_from_string(os.environ.get("SQLDESK_DASHBOARD_REFRESH_INTERVALS", "600,1800,3600,43200,86400")),
    )
    if interval >= DASHBOARD_REFRESH_MINIMUM
]
QUERY_REFRESH_INTERVALS = list(
    map(
        int,
        array_from_string(
            os.environ.get(
                "SQLDESK_QUERY_REFRESH_INTERVALS",
                "60, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 18000, 21600, 25200, 28800, 32400, 36000, 39600, 43200, 86400, 604800, 1209600, 2592000",
            )
        ),
    )
)
PAGE_SIZE = int(os.environ.get("SQLDESK_PAGE_SIZE", 20))
PAGE_SIZE_OPTIONS = list(
    map(
        int,
        array_from_string(os.environ.get("SQLDESK_PAGE_SIZE_OPTIONS", "5,10,20,50,100")),
    )
)
TABLE_CELL_MAX_JSON_SIZE = int(os.environ.get("SQLDESK_TABLE_CELL_MAX_JSON_SIZE", 50000))

# Features:
VERSION_CHECK = parse_boolean(os.environ.get("SQLDESK_VERSION_CHECK", "true"))
# Empty by default and therefore off. Upstream shipped a hard-coded endpoint on
# its own infrastructure; SQLDesk will not send anything anywhere unless an
# operator names the destination, because the payload includes usage data.
VERSION_CHECK_URL = os.environ.get("SQLDESK_VERSION_CHECK_URL", "")
# MCP and the catalog behind it: the /mcp endpoint, the scheduled harvest and
# the admin catalog page. Off by default, because an endpoint that answers
# questions about your warehouse is a decision somebody should make rather
# than inherit. SQLDesk calls no model itself either way.
FEATURE_AI = parse_boolean(os.environ.get("SQLDESK_FEATURE_AI", "false"))
# How often the catalog is rebuilt, in hours, and how long one data source
# gets. Daily is plenty: it reads table definitions and saved SQL, neither of
# which changes by the minute. Set the schedule to 0 to turn it off and run
# `manage ai harvest` yourself.
CATALOG_HARVEST_SCHEDULE = int(os.environ.get("SQLDESK_CATALOG_HARVEST_SCHEDULE", "24"))
CATALOG_HARVEST_TIMEOUT = int(os.environ.get("SQLDESK_CATALOG_HARVEST_TIMEOUT", "600"))
# How far back to look for the queries the catalog learns from, in hours.
# Usage, joins and proposed measures are all mined from queries that have
# actually *run* inside this window, so a dashboard nobody opens any more
# stops voting on what matters. A week by default. 0 means every saved query,
# however old.
CATALOG_USAGE_WINDOW_HOURS = int(os.environ.get("SQLDESK_CATALOG_USAGE_WINDOW_HOURS", "168"))

#: A YAML file of questions the catalog has to keep answering. Unset, nothing
#: is scheduled -- the command still works for anyone running it in CI, which
#: is where most of its value is.
CATALOG_EVAL_FILE = os.environ.get("SQLDESK_CATALOG_EVAL_FILE", "")

#: OAuth for MCP clients. On by default where MCP itself is on: a client that
#: can discover the endpoints uses them, and the alternative is a personal API
#: key living in a config file outside SSO. Turn it off to keep API keys as the
#: only way in -- the endpoints then answer 404 rather than refusing, so a
#: client falls back instead of looping on an error it cannot act on.
MCP_OAUTH_ENABLED = parse_boolean(os.environ.get("SQLDESK_MCP_OAUTH_ENABLED", "true"))

#: Whether the OAuth endpoints may be used over plain http.
#:
#: Off, because an authorization code and a bearer token crossing a network in
#: the clear is the thing the whole flow exists to avoid. On for a local
#: install reached through a port-forward with no TLS anywhere, which is a real
#: way people try this out -- and the only honest way to allow it is a setting
#: somebody has to turn on, rather than code that quietly decides http is fine
#: when it recognises the hostname.
MCP_OAUTH_ALLOW_HTTP = parse_boolean(os.environ.get("SQLDESK_MCP_OAUTH_ALLOW_HTTP", "false"))

#: A ceiling on what an AI client's `run_query` may cost, in the engine's own
#: units. 0 is no ceiling, which is the default: both of these are numbers an
#: administrator arrives at by looking at their own queries, and a figure we
#: picked would refuse reasonable work on somebody's warehouse and allow
#: ruinous work on somebody else's.
#:
#: Plan cost, for Postgres and its family. Arbitrary units -- a sequential page
#: fetch is 1.0 -- comparable between queries on one database, which is all it
#: has to be.
MCP_MAX_QUERY_COST = float(os.environ.get("SQLDESK_MCP_MAX_QUERY_COST", "0"))

#: Bytes, for BigQuery, from a dry run. This is what BigQuery bills on, so it
#: is the one estimate here that is money rather than a proxy for it.
MCP_MAX_QUERY_BYTES = int(os.environ.get("SQLDESK_MCP_MAX_QUERY_BYTES", "0"))

#: How long the editor's "Estimate cost first" waits for the engine's estimate
#: before giving up and saying so. Planning, not running: seconds, usually.
QUERY_ESTIMATE_WAIT_SECONDS = int(os.environ.get("SQLDESK_QUERY_ESTIMATE_WAIT_SECONDS", "20"))

#: A bearer token a Prometheus scraper shows at `/metrics`. Empty means the
#: endpoint is not mounted at all -- off rather than refusing, because an
#: endpoint that exists and says no is one more thing to explain.
#:
#: What it exposes is queue depth, worker saturation, pool use and database
#: connections, read at the moment of the scrape. The labels carry pool and
#: queue names, which carry data source names, which is the other reason it is
#: behind a token.
METRICS_TOKEN = os.environ.get("SQLDESK_METRICS_TOKEN", "")


# --- Notebooks -------------------------------------------------------------
#
# A notebook is a chain of cells where everything else in SQLDesk ends in one
# SELECT. Its intermediates are large and disposable, so they live in a DuckDB
# file per notebook rather than in Postgres. See sqldesk/notebooks.

#: Where the Python interpreter lives, if this install has one. Empty means
#: no Python cells: they say so on the cell rather than failing when run, and
#: the picker says what the kind needs. Off by default because it is another
#: container to run and most installs want SQL cells only.
NOTEBOOK_EXECUTOR_URL = os.environ.get("SQLDESK_NOTEBOOK_EXECUTOR_URL", "")

#: Scala cells: a Spark cluster's Livy, e.g. `http://livy:8998`. Empty means
#: Scala cells are offered as "needs a Spark cluster" and do not run. Scala
#: only ever runs on the cluster -- there is no JVM in SQLDesk's image.
NOTEBOOK_LIVY_URL = os.environ.get("SQLDESK_NOTEBOOK_LIVY_URL", "")
#: `user:password`, for a Livy behind basic authentication.
NOTEBOOK_LIVY_AUTH = os.environ.get("SQLDESK_NOTEBOOK_LIVY_AUTH", "")
#: Seconds a Scala cell may run before it is cancelled on the cluster.
NOTEBOOK_LIVY_TIMEOUT = int(os.environ.get("SQLDESK_NOTEBOOK_LIVY_TIMEOUT", "600"))
#: Seconds to wait for a Spark session to start -- tens of seconds, usually.
NOTEBOOK_LIVY_START_TIMEOUT = int(os.environ.get("SQLDESK_NOTEBOOK_LIVY_START_TIMEOUT", "180"))
#: Rows of an earlier cell sent to the cluster, and of a result brought back.
#: Both travel as Scala source and printed text, so this is not a warehouse
#: transfer -- aggregate on the cluster for anything bigger.
NOTEBOOK_LIVY_ROWS = int(os.environ.get("SQLDESK_NOTEBOOK_LIVY_ROWS", "10000"))

#: What the executor checks requests against. Not a credential of anybody's --
#: it only says "this is the SQLDesk that interpreter serves", so that a
#: process which happens to reach it cannot run code on it. Nothing a cell can
#: read: the interpreter throws its environment away before any cell runs.
NOTEBOOK_EXECUTOR_TOKEN = os.environ.get("SQLDESK_NOTEBOOK_EXECUTOR_TOKEN", "")

#: Rows one cell may hand to the next. The handoff is a file, so this is not
#: about Postgres -- it is the number that sizes everything downstream: the
#: Parquet shipped to an interpreter and the dataframe it builds from it. Past
#: this the honest answer is a SQL cell that aggregates.
NOTEBOOK_ROW_BUDGET = int(os.environ.get("SQLDESK_NOTEBOOK_ROW_BUDGET", "5000000"))

#: Rows of a cell's result kept for display, in `query_results`, as JSON in
#: one Postgres column. Small on purpose: this is the half somebody reads on
#: the page, and the whole result is a table away in the notebook's own store.
NOTEBOOK_DISPLAY_ROWS = int(os.environ.get("SQLDESK_NOTEBOOK_DISPLAY_ROWS", "1000"))


# --- Streams ---------------------------------------------------------------
#
# A stream is a window, not a pipeline: SQLDesk keeps minutes of raw events and
# rolls the rest up. For history, land the topic in a warehouse and point
# SQLDesk at that. See sqldesk/streams.

#: Whether this install consumes Kafka at all.
#:
#: Separate from whether the client library is installed. A deployment that
#: runs no stream worker can still import librdkafka, and offering the Streams
#: permissions there buys somebody a menu whose pages never fill, because
#: nothing is taking from the `streams` queue. Off, the permissions are not
#: offered, the menu is not drawn and the endpoints refuse.
STREAMS_ENABLED = parse_boolean(os.environ.get("SQLDESK_STREAMS_ENABLED", "true"))

#: Rows of raw events to keep per stream. The *window* follows from this and
#: the rate observed, which is the only honest way round: a fixed window is
#: gigabytes for a busy topic and an empty chart for a quiet one.
STREAM_ROW_BUDGET = int(os.environ.get("SQLDESK_STREAM_ROW_BUDGET", "5000000"))

#: Events a second SQLDesk will store from one stream. Past it, events are
#: sampled and every chart says so. 0 removes the ceiling, which is how a
#: worker ends up the slowest part of somebody's cluster.
STREAM_EVENTS_PER_SECOND = int(os.environ.get("SQLDESK_STREAM_EVENTS_PER_SECOND", "5000"))

#: And across every stream together, so five busy topics cannot do between them
#: what one was not allowed to do alone.
STREAM_GLOBAL_EVENTS_PER_SECOND = int(os.environ.get("SQLDESK_STREAM_GLOBAL_EVENTS_PER_SECOND", "20000"))

#: How long the per-minute rollups are kept, in hours. These are what a
#: question about this morning reads; they are small, so a day is cheap.
STREAM_ROLLUP_HOURS = int(os.environ.get("SQLDESK_STREAM_ROLLUP_HOURS", "24"))

#: A stream is consumed while something using it has been looked at this
#: recently, or while an administrator has pinned it. Always-on burns a worker
#: and a disk for a dashboard nobody has open; consuming only while a dashboard
#: is literally open means arriving to an empty chart every time.
STREAM_ACTIVE_MINUTES = int(os.environ.get("SQLDESK_STREAM_ACTIVE_MINUTES", "15"))

#: How often the consumer hands its buffer to DuckDB. One second is the bound
#: that makes "never buffer the overflow" true: whatever arrives in a second is
#: either written or sampled away within it.
STREAM_FLUSH_SECONDS = float(os.environ.get("SQLDESK_STREAM_FLUSH_SECONDS", "1"))

#: A viewer checks in while their tab is open and visible; a stream with
#: nobody checking in for this long pauses. The same number live dashboards
#: use, and for the same reason: it allows two missed check-ins.
STREAM_WATCH_SECONDS = int(os.environ.get("SQLDESK_STREAM_WATCH_SECONDS", "45"))

#: How long a paused stream keeps its slot. Long enough that locking a screen
#: does not cost somebody their place, short enough that people who wandered
#: off do not hold slots nobody is using.
STREAM_SLOT_GRACE_SECONDS = int(os.environ.get("SQLDESK_STREAM_SLOT_GRACE_SECONDS", "120"))

#: After this long with nobody watching, a paused stream goes cold: its window
#: is dropped and starting it again is a deliberate act.
STREAM_COLD_MINUTES = int(os.environ.get("SQLDESK_STREAM_COLD_MINUTES", "10"))

#: How many topics may be consumed at once across the install. A slot is a
#: *topic*, not a viewer: five people watching one topic share one consumer and
#: one window, which is what makes this limit mean something.
STREAM_MAX_CONCURRENT = int(os.environ.get("SQLDESK_STREAM_MAX_CONCURRENT", "5"))

#: And how many one person may start, so that one person cannot take them all.
STREAM_MAX_PER_USER = int(os.environ.get("SQLDESK_STREAM_MAX_PER_USER", "2"))

#: How long one stream may run before somebody has to say they still want it.
#: A forgotten tab would otherwise hold a slot all day.
STREAM_MAX_MINUTES = int(os.environ.get("SQLDESK_STREAM_MAX_MINUTES", "30"))


#: Whether a subscription with no destination emails the subscriber.
#:
#: It used to, unconditionally: subscribing to an alert meant being emailed
#: whether or not anybody asked for mail, on an install that may have no mail
#: server at all. Removed on 2026-10-29 -- email is a destination somebody
#: picks, like every other.
#:
#: Off by default, because a default nobody chose is the thing being removed.
#: Set it for an install that was relying on the old behaviour and has not yet
#: given its alerts destinations.
ALERT_EMAIL_FALLBACK = parse_boolean(os.environ.get("SQLDESK_ALERT_EMAIL_FALLBACK", "false"))


#: Query pools: how much work a resource may be given at once, whatever the
#: workers are doing. Written as `name=slots`, comma separated:
#:
#:     SQLDESK_QUERY_POOLS="warehouse=8,reporting=4,vendor-api=2"
#:
#: A data source draws from a pool of its own unless its `query_pool` option
#: names another, so two sources on one machine can be made to share a budget.
#: A size of 0 stops a pool -- no new work -- unlike QUERY_SLOTS_DEFAULT below,
#: where 0 means nothing was configured and so no limit.
def _parse_pools(raw):
    pools = {}
    for pair in (raw or "").split(","):
        name, _, slots = pair.partition("=")
        name = name.strip()
        if not name:
            continue
        try:
            pools[name] = max(0, int(slots.strip()))
        except (TypeError, ValueError):
            # A typo should not take the whole setting with it, and a pool
            # that failed to parse falls back to the default like any other.
            continue
    return pools


def _parse_shares(raw):
    """`interactive=50:100,mcp=0:25` into `{name: (floor, ceiling)}`."""
    shares = {}
    for pair in (raw or "").split(","):
        name, _, span = pair.partition("=")
        floor, _, ceiling = span.partition(":")
        name = name.strip()
        if not name:
            continue
        try:
            shares[name] = (max(0, min(100, int(floor))), max(0, min(100, int(ceiling))))
        except (TypeError, ValueError):
            continue
    return shares


#: Override the built-in table in `sqldesk/pools.py`. Empty means use it.
QUERY_POOL_SHARES = _parse_shares(os.environ.get("SQLDESK_QUERY_POOL_SHARES", ""))

QUERY_POOLS = _parse_pools(os.environ.get("SQLDESK_QUERY_POOLS", ""))

#: What a pool nobody has configured is worth. Zero is unlimited, and it is
#: the default on purpose: an upgrade must not suddenly cap an install that
#: has been running a nightly batch of thirty refreshes for a year. Set it to
#: put a ceiling under everything at once.
QUERY_SLOTS_DEFAULT = int(os.environ.get("SQLDESK_QUERY_SLOTS_DEFAULT", "0"))

#: How long a slot survives without being renewed. Longer than the gap between
#: renewals by a wide margin, so a slow query does not drop its own slot; short
#: enough that a worker killed mid-query frees it while somebody is still
#: waiting.
QUERY_SLOT_TTL_SECONDS = int(os.environ.get("SQLDESK_QUERY_SLOT_TTL_SECONDS", "120"))

#: How long a query waits for room before giving up and saying so. A worker
#: waiting is a worker doing nothing, so this is deliberately short: contention
#: means the resource is busy, and telling somebody that quickly is better than
#: holding a process to find out.
QUERY_SLOT_WAIT_SECONDS = int(os.environ.get("SQLDESK_QUERY_SLOT_WAIT_SECONDS", "10"))

# How long a running job is given to finish when its worker is told to stop --
# a deploy, a scale-down, a node drain. Under the pod's 300 s grace period and
# supervisord's 290 s, so the job finishes or fails on its own terms before
# anything is killed.
WORKER_SHUTDOWN_SECONDS = int(os.environ.get("SQLDESK_WORKER_SHUTDOWN_SECONDS", "280"))

# A stream query runs in the web process, so it is held to a fraction of
# gunicorn's 60-second timeout and of the pod's memory: past these it is
# stopped with a sentence rather than taking a web worker down with it.
STREAM_QUERY_SECONDS = float(os.environ.get("SQLDESK_STREAM_QUERY_SECONDS", "20"))
STREAM_QUERY_THREADS = int(os.environ.get("SQLDESK_STREAM_QUERY_THREADS", "2"))
STREAM_QUERY_MEMORY_MB = int(os.environ.get("SQLDESK_STREAM_QUERY_MEMORY_MB", "512"))
# Which queue an MCP-issued query goes on. Empty means the data source's own,
# which is also where dashboards go -- so a model exploring competes with the
# people waiting for a dashboard to load. Name a queue here and give it
# workers of its own and it cannot.
MCP_QUEUE = os.environ.get("SQLDESK_MCP_QUEUE", "")
# How long one MCP request may spend waiting on workers, all its tool calls
# together. Ten minutes, because the queries people point a model at are the
# slow ones -- it was fifty seconds, derived from gunicorn's default timeout,
# and a model asking a real question hit it constantly.
#
# It cannot simply be raised on its own: MCP answers inside a web request, so
# a budget longer than gunicorn's timeout means the worker is killed
# mid-reply and the client sees a dropped connection rather than an answer.
# `bin/docker-entrypoint` sizes gunicorn's timeout from this, and the clamp
# below is for the install that sets the timeout by hand and forgets.
MCP_TIME_BUDGET = int(os.environ.get("SQLDESK_MCP_TIME_BUDGET", "600"))
# How long `run_query` waits for its query, inside that budget. Five minutes:
# it was 45 seconds, and the queries worth asking a model about -- a day of
# hourly rollups, a join across two big tables -- routinely take longer, so
# the model was told "still running" and left to guess. Past this the query
# keeps running and the tool says so; it is the waiting that stops.
MCP_RUN_TIMEOUT = int(os.environ.get("SQLDESK_MCP_RUN_TIMEOUT", "300"))
_GUNICORN_TIMEOUT = int(os.environ.get("SQLDESK_GUNICORN_TIMEOUT", str(MCP_TIME_BUDGET + 60)))
if MCP_TIME_BUDGET > _GUNICORN_TIMEOUT - 10:
    logging.getLogger(__name__).warning(
        "SQLDESK_MCP_TIME_BUDGET is %ss but gunicorn's timeout is %ss, which would kill the worker "
        "mid-reply; using %ss. Raise SQLDESK_GUNICORN_TIMEOUT to give MCP the time.",
        MCP_TIME_BUDGET,
        _GUNICORN_TIMEOUT,
        max(10, _GUNICORN_TIMEOUT - 10),
    )
    MCP_TIME_BUDGET = max(10, _GUNICORN_TIMEOUT - 10)
# How long the MCP audit keeps a row, in days; 0 keeps them all. Every call
# writes one, refused ones included, so without a limit it is the table that
# grows fastest on an instance a model talks to all day.
MCP_AUDIT_RETENTION_DAYS = int(os.environ.get("SQLDESK_MCP_AUDIT_RETENTION_DAYS", "90"))
# Refused MCP calls recorded per address per minute. Past it they are still
# refused, just not each written down.
MCP_AUDIT_REFUSALS_PER_MINUTE = int(os.environ.get("SQLDESK_MCP_AUDIT_REFUSALS_PER_MINUTE", "60"))

# How many things one person's key may write through MCP in a day.
#
# An agent told to describe a warehouse will describe the whole warehouse, and
# a loop that is getting it wrong will do it just as fast. Fifty is enough for
# somebody working through their catalog with help, and small enough that a
# mistake is a morning's review rather than a restore. 0 means no limit.
MCP_WRITES_PER_DAY = int(os.environ.get("SQLDESK_MCP_WRITES_PER_DAY", "50"))

FEATURE_DISABLE_REFRESH_QUERIES = parse_boolean(os.environ.get("SQLDESK_FEATURE_DISABLE_REFRESH_QUERIES", "false"))
FEATURE_SHOW_QUERY_RESULTS_COUNT = parse_boolean(os.environ.get("SQLDESK_FEATURE_SHOW_QUERY_RESULTS_COUNT", "true"))
FEATURE_AUTO_PUBLISH_NAMED_QUERIES = parse_boolean(
    os.environ.get("SQLDESK_FEATURE_AUTO_PUBLISH_NAMED_QUERIES", "true")
)

# Attaching a picture of a dashboard or a query to an alert needs something
# that can draw one, and nothing in this image can: see SCREENSHOT_URL. Off
# unless that is pointed at a renderer, so an install that never wants this
# pulls nothing extra and behaves exactly as it did.
FEATURE_ALERT_SCREENSHOTS = parse_boolean(os.environ.get("SQLDESK_FEATURE_ALERT_SCREENSHOTS", "false"))
# Where that renderer is, e.g. http://screenshots:3000. Empty means there is
# none, which turns the feature off however the flag above is set.
SCREENSHOT_URL = os.environ.get("SQLDESK_SCREENSHOT_URL", "")
SCREENSHOT_TIMEOUT = int(os.environ.get("SQLDESK_SCREENSHOT_TIMEOUT", "60"))
# Shown to the renderer with every request; the renderer refuses anyone else.
SCREENSHOT_TOKEN = os.environ.get("SQLDESK_SCREENSHOT_TOKEN", "")
# How the renderer reaches this application. The worker and the renderer are
# other containers, so "localhost" is not it.
INTERNAL_BASE_URL = os.environ.get("SQLDESK_INTERNAL_BASE_URL", "http://server:5000")
#: Most images one alert may carry.
MAX_ALERT_ATTACHMENTS = 5

# BigQuery
BIGQUERY_HTTP_TIMEOUT = int(os.environ.get("SQLDESK_BIGQUERY_HTTP_TIMEOUT", "600"))

# Allow Parameters in Embeds
# WARNING: Deprecated!
# Embedded visualizations can take parameters from the query string when this is on.
ALLOW_PARAMETERS_IN_EMBEDS = parse_boolean(os.environ.get("SQLDESK_ALLOW_PARAMETERS_IN_EMBEDS", "false"))

# Enhance schema fetching
SCHEMA_RUN_TABLE_SIZE_CALCULATIONS = parse_boolean(
    os.environ.get("SQLDESK_SCHEMA_RUN_TABLE_SIZE_CALCULATIONS", "false")
)

# kylin
KYLIN_OFFSET = int(os.environ.get("SQLDESK_KYLIN_OFFSET", 0))
KYLIN_LIMIT = int(os.environ.get("SQLDESK_KYLIN_LIMIT", 50000))
KYLIN_ACCEPT_PARTIAL = parse_boolean(os.environ.get("SQLDESK_KYLIN_ACCEPT_PARTIAL", "false"))

# sqlparse
SQLPARSE_FORMAT_OPTIONS = {
    "reindent": parse_boolean(os.environ.get("SQLPARSE_FORMAT_REINDENT", "true")),
    "keyword_case": os.environ.get("SQLPARSE_FORMAT_KEYWORD_CASE", "upper"),
}

# requests
REQUESTS_ALLOW_REDIRECTS = parse_boolean(os.environ.get("SQLDESK_REQUESTS_ALLOW_REDIRECTS", "false"))

# Enforces CSRF token validation on API requests.
# This is turned off by default to avoid breaking any existing deployments but it is highly recommended to turn this toggle on to prevent CSRF attacks.
ENFORCE_CSRF = parse_boolean(os.environ.get("SQLDESK_ENFORCE_CSRF", "false"))

# Databricks

CSRF_TIME_LIMIT = int(os.environ.get("SQLDESK_CSRF_TIME_LIMIT", 3600 * 6))

# Email blocked domains, use delimiter comma to separated multiple domains
BLOCKED_DOMAINS = set_from_string(os.environ.get("SQLDESK_BLOCKED_DOMAINS", "qq.com"))
