"""Execute and verify bounded PostGIS templates in a read-only snapshot."""
import asyncio
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from math import hypot, isfinite
from pathlib import Path
from struct import pack

import psycopg
from psycopg.pq import TransactionStatus, version as libpq_version

REQUEST = Path('/input/request.json')
CANCEL = Path('/app/cancel')
BACKEND = {'postgres': 180006, 'postgis': '3.6.4', 'driver': '3.2.13', 'libpq': 180000}
MAX_POINTS = 10000

RADIUS_SQL = """
SELECT feature_id
FROM ONLY gis_approved.points_v1
WHERE gis_postgis.ST_DWithin(geom, gis_postgis.ST_GeomFromWKB(%s::bytea,26918), %s::float8)
ORDER BY feature_id LIMIT %s::int
"""
QC_SQL = """
SELECT feature_id, gis_postgis.ST_X(geom), gis_postgis.ST_Y(geom)
FROM ONLY gis_approved.points_v1 ORDER BY feature_id LIMIT 10001
"""
NEAREST_SQL = """
SELECT feature_id
FROM (
    SELECT feature_id, gis_postgis.ST_X(geom) - %s::float8 AS dx, gis_postgis.ST_Y(geom) - %s::float8 AS dy
    FROM ONLY gis_approved.points_v1
    WHERE gis_postgis.ST_DWithin(geom, gis_postgis.ST_GeomFromWKB(%s::bytea,26918), %s::float8)
) AS distances
ORDER BY dx * dx + dy * dy, feature_id LIMIT %s::int
"""
BBOX_INTERSECTS_SQL = """
SELECT feature_id FROM ONLY gis_approved.points_v1
WHERE gis_postgis.ST_X(geom) >= %s::float8 AND gis_postgis.ST_X(geom) <= %s::float8
  AND gis_postgis.ST_Y(geom) >= %s::float8 AND gis_postgis.ST_Y(geom) <= %s::float8
ORDER BY feature_id LIMIT %s::int
"""
BBOX_WITHIN_SQL = """
SELECT feature_id FROM ONLY gis_approved.points_v1
WHERE gis_postgis.ST_X(geom) > %s::float8 AND gis_postgis.ST_X(geom) < %s::float8
  AND gis_postgis.ST_Y(geom) > %s::float8 AND gis_postgis.ST_Y(geom) < %s::float8
ORDER BY feature_id LIMIT %s::int
"""
RADIUS = 'points_within_radius_v1'
NEAREST = 'points_nearest_v1'
BBOX_INTERSECTS = 'points_bbox_intersects_v1'
BBOX_WITHIN = 'points_bbox_within_v1'
TEMPLATE_HASH = sha256((RADIUS_SQL + QC_SQL).encode()).hexdigest()
ALLOWED_FUNCTIONS = [
    'gis_postgis.geometry_overlaps(gis_postgis.geometry,gis_postgis.geometry)',
    'gis_postgis.st_dwithin(gis_postgis.geometry,gis_postgis.geometry,double precision)',
    'gis_postgis.st_expand(gis_postgis.geometry,double precision)',
    'gis_postgis.st_geomfromwkb(bytea,integer)',
    'gis_postgis.st_geomfromwkb(bytea)',
    'gis_postgis.st_setsrid(gis_postgis.geometry,integer)',
    'gis_postgis.st_x(gis_postgis.geometry)',
    'gis_postgis.st_y(gis_postgis.geometry)',
]
ROLE_SQL = """
SELECT current_user = 'gis_points_reader' AND current_user = session_user
    AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolinherit)
    AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid)
    AND NOT has_database_privilege(current_database(), 'CREATE,TEMP')
    AND NOT EXISTS (SELECT 1 FROM pg_namespace WHERE has_schema_privilege(oid,'CREATE'))
    AND inet_server_addr() IS NULL
    AND current_setting('transaction_read_only') = 'on'
    AND current_setting('transaction_isolation') = 'repeatable read'
    AND current_setting('search_path') = 'pg_catalog'
FROM pg_roles r WHERE r.rolname = current_user
"""
RELATION_SQL = """
SELECT c.oid, obj_description(c.oid, 'pg_class'),
    c.relkind='r' AND c.relpersistence='p'
    AND NOT (c.relrowsecurity OR c.relforcerowsecurity OR c.relhastriggers OR c.relhassubclass)
    AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname=current_user)
    AND has_column_privilege(c.oid,'feature_id','SELECT')
    AND has_column_privilege(c.oid,'geom','SELECT')
    AND NOT has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
    AND NOT has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')
    AND EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary AND i.indisvalid)
    AND NOT EXISTS (
      SELECT 1 FROM pg_class t
      WHERE t.relnamespace=c.relnamespace AND t.oid<>c.oid AND t.relkind IN ('r','v','m','p','f')
        AND (has_any_column_privilege(t.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
             OR has_table_privilege(t.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
    )
FROM pg_class c WHERE c.oid='gis_approved.points_v1'::regclass
"""
ATTRIBUTE_SQL = """
SELECT a.attname, format_type(a.atttypid,a.atttypmod), a.attnotnull
FROM pg_attribute a WHERE a.attrelid='gis_approved.points_v1'::regclass AND a.attnum>0 AND NOT a.attisdropped
ORDER BY a.attnum
"""
EXTENSION_SQL = """
SELECT e.extversion, p.oid::regprocedure::text, NOT p.prosecdef AND d.objid IS NOT NULL
FROM pg_extension e
JOIN pg_namespace n ON n.oid=e.extnamespace
JOIN pg_proc p ON p.pronamespace=n.oid
LEFT JOIN pg_depend d ON d.classid='pg_proc'::regclass AND d.objid=p.oid
  AND d.refclassid='pg_extension'::regclass AND d.refobjid=e.oid AND d.deptype='e'
WHERE e.extname='postgis' AND n.nspname='gis_postgis' AND has_function_privilege(p.oid,'EXECUTE')
ORDER BY p.oid::regprocedure::text
"""


class Refusal(Exception):
    """Stable error shared with the Host."""


def check(condition, code):
    if not condition:
        raise Refusal(code)


def select_recipe(job, staged=REQUEST.parent, app=Path(__file__).parent):
    """Check worker request fields and pin a recipe before connecting to PostgreSQL."""
    common = {'mode', 'port', 'relationOid', 'datasetRevision', 'datasetSha256'}
    if job['mode'] == 'probe':
        check(job.keys() == common, 'INVALID_ARGUMENT')
        return RADIUS, {}, None
    fields = common | {'center', 'limit', 'radiusM'}
    check(job['mode'] == 'query' and job.keys() in (fields, fields | {'selection', 'recipeJob'}), 'INVALID_ARGUMENT')
    center = job['center']
    radius, limit = job['radiusM'], job['limit']
    check(type(center) is list and len(center) == 2
          and type(center[0]) in (int, float) and 100000 <= center[0] <= 900000
          and type(center[1]) in (int, float) and 0 <= center[1] <= 10000000
          and type(radius) in (int, float) and 0 < radius <= 10000 and type(limit) is int and 1 <= limit <= 1000,
          'INVALID_ARGUMENT')
    if 'recipeJob' not in job:
        return RADIUS, {}, None
    spec = spec_from_file_location('sql_recipe', app / 'recipe_worker.py')
    worker = module_from_spec(spec)
    spec.loader.exec_module(worker)
    recipe = job['recipeJob']
    try:
        algorithm, values = worker.select(job['selection'], recipe, staged=staged, app=app)
    except worker.RecipeRefusal as error:
        raise Refusal(str(error)) from error
    return algorithm, values, {key: recipe[key] for key in ('recipeAlgorithm', 'assetSnapshotDigest', 'recipeSha256')}


def plan(job, algorithm, values):
    """Select a constant SQL statement and construct only its bound values."""
    limit = job['limit'] + 1
    if algorithm in (BBOX_INTERSECTS, BBOX_WITHIN):
        sql = BBOX_INTERSECTS_SQL if algorithm == BBOX_INTERSECTS else BBOX_WITHIN_SQL
        return sql, (values['west'], values['east'], values['south'], values['north'], limit)
    x, y = job['center']
    wkb = pack('<BIdd', 1, 1, x, y)
    if algorithm == NEAREST:
        return NEAREST_SQL, (x, y, wkb, job['radiusM'], limit)
    check(algorithm == RADIUS, 'CAPABILITY_NOT_APPROVED')
    return RADIUS_SQL, (wkb, job['radiusM'], limit)


def expected_ids(points, job, algorithm, values):
    """Compute the expected ID order independently from approved coordinates."""
    if algorithm in (BBOX_INTERSECTS, BBOX_WITHIN):
        west, south, east, north = (values[key] for key in ('west', 'south', 'east', 'north'))
        if algorithm == BBOX_INTERSECTS:
            return [(fid,) for fid, x, y in points if west <= x <= east and south <= y <= north]
        return [(fid,) for fid, x, y in points if west < x < east and south < y < north]
    cx, cy = job['center']
    matches = [(fid, x - cx, y - cy) for fid, x, y in points if hypot(x - cx, y - cy) <= job['radiusM']]
    if algorithm == NEAREST:
        matches.sort(key=lambda point: (point[1] * point[1] + point[2] * point[2], point[0]))
    return [(fid,) for fid, _, _ in matches]


def cancelled():
    return CANCEL.read_bytes() == b'1'


async def fetch(connection, statement, params):
    cursor = await connection.execute(statement, params)
    return await cursor.fetchall() if cursor.description else []


async def query(connection, statement, params=()):
    check(not cancelled(), 'CANCELLED')
    running = asyncio.create_task(fetch(connection, statement, params))
    while not running.done():
        await asyncio.wait((running,), timeout=0.02)
        if not running.done() and cancelled():
            try:
                await connection.cancel_safe(timeout=1.0)
                await asyncio.wait_for(running, timeout=1.5)
            except psycopg.errors.QueryCanceled:
                pass
            except (psycopg.Error, TimeoutError) as error:
                running.cancel()
                await asyncio.gather(running, return_exceptions=True)
                raise Refusal('REMOTE_STATE_UNKNOWN') from error
            raise Refusal('CANCELLED')
    return await running


async def approved_rows(connection, job):
    check(await query(connection, ROLE_SQL) == [(True,)], 'AUTHORIZATION_DENIED')
    expected_relation = [(job['relationOid'], job['datasetRevision'], True)]
    check(await query(connection, RELATION_SQL) == expected_relation, 'DATASET_CHANGED')
    # Recheck the approved identity after obtaining the snapshot's relation lock.
    await query(connection, 'SELECT feature_id FROM ONLY gis_approved.points_v1 LIMIT 0')
    check(await query(connection, RELATION_SQL) == expected_relation, 'DATASET_CHANGED')
    check(await query(connection, ATTRIBUTE_SQL) == [
        ('feature_id', 'bigint', True), ('geom', 'gis_postgis.geometry(Point,26918)', True),
    ], 'DATASET_CHANGED')
    check(await query(connection, EXTENSION_SQL) == [
        (BACKEND['postgis'], function, True) for function in sorted(ALLOWED_FUNCTIONS)
    ], 'AUTHORIZATION_DENIED')
    points = await query(connection, QC_SQL)
    check(len(points) <= MAX_POINTS, 'BUDGET_EXCEEDED')
    checksum = sha256()
    last_id = -(1 << 63) - 1
    for feature_id, x, y in points:
        check(feature_id > last_id and x is not None and y is not None and isfinite(x) and isfinite(y)
              and 100000 <= x <= 900000 and 0 <= y <= 10000000, 'DATASET_CHANGED')
        last_id = feature_id
        checksum.update(pack('<qdd', feature_id, x, y))
    check(checksum.hexdigest() == job['datasetSha256'], 'DATASET_CHANGED')
    return points


async def execute(job):
    algorithm, values, recipe = select_recipe(job)
    check(psycopg.__version__ == BACKEND['driver'] and libpq_version() == BACKEND['libpq'], 'BACKEND_UNAVAILABLE')
    check(not cancelled(), 'CANCELLED')
    try:
        connection = await psycopg.AsyncConnection.connect(
            host='/pg', port=job['port'], dbname='gis_harness', user='gis_points_reader', connect_timeout=2,
            sslmode='disable', gssencmode='disable', application_name='dsh-gis-postgis', autocommit=True,
            options='-c search_path=pg_catalog -c statement_timeout=3000 -c lock_timeout=1800 -c idle_in_transaction_session_timeout=5000',
        )
    except psycopg.Error as error:
        raise Refusal('BACKEND_UNAVAILABLE') from error
    async with connection:
        check(connection.info.server_version == BACKEND['postgres'], 'BACKEND_UNAVAILABLE')
        try:
            await query(connection, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
            points = await approved_rows(connection, job)
            if job['mode'] == 'probe':
                return {'status': 'ready', 'backend': BACKEND, 'templateHash': TEMPLATE_HASH}
            limit = job['limit']
            sql, params = plan(job, algorithm, values)
            observed = await query(connection, sql, params)
            check(observed == expected_ids(points, job, algorithm, values)[:limit+1], 'OUTPUT_QC_FAILED')
            check(not cancelled(), 'CANCELLED')
            result = {'status':'ok', 'ids':[str(row[0]) for row in observed[:limit]],
                      'truncated':len(observed) > limit, 'checkedPoints':len(points)}
            if recipe is not None:
                result['recipe'] = {**recipe, 'templateHash': sha256((sql + QC_SQL).encode()).hexdigest()}
            return result
        except (psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable) as error:
            raise Refusal('CANCELLED' if cancelled() else 'TIMEOUT') from error
        except psycopg.errors.InsufficientPrivilege as error:
            raise Refusal('AUTHORIZATION_DENIED') from error
        except psycopg.OperationalError as error:
            raise Refusal('REMOTE_STATE_UNKNOWN') from error
        except psycopg.Error as error:
            raise Refusal('QUERY_FAILED') from error
        finally:
            try:
                await asyncio.wait_for(connection.execute('ROLLBACK'), timeout=2.0)
                check(connection.info.transaction_status == TransactionStatus.IDLE, 'REMOTE_STATE_UNKNOWN')
            except (psycopg.Error, TimeoutError) as error:
                raise Refusal('REMOTE_STATE_UNKNOWN') from error


def main():
    try:
        reply = asyncio.run(execute(json.loads(REQUEST.read_bytes())))
    except Refusal as error:
        reply = {'status':'error', 'code':str(error)}
    except (OSError, ValueError, KeyError, TypeError):
        reply = {'status':'error', 'code':'QUERY_FAILED'}
    print(json.dumps(reply, allow_nan=False))


if __name__ == '__main__':
    main()
