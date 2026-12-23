'''Host-approved immutable GeoPackage queries. Model supplies neither paths nor SQL.'''
import hashlib
from contextlib import closing
from functools import lru_cache
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
import os
from pathlib import Path
import re
import resource
import sqlite3
import stat
import sys
import time

REF = re.compile(r'[a-z][a-z0-9_-]{0,63}$')
FIELD = re.compile(r'[a-z][a-z0-9_]{0,62}$')
MAX_FILE = 16777216
ATTRIBUTES = 'approved_attributes_v1'
BBOX_INTERSECTS = 'bbox_intersects_v1'
BBOX_WITHIN = 'bbox_within_v1'
NEAREST = 'nearest_v1'
WITHIN_DISTANCE = 'within_distance_v1'
RECIPE_FIELDS = {'recipe', 'recipePack', 'assetSnapshotDigest', 'params'}

# Exact stock GDAL 3.11.5 schema text from vector-topology/src/gpkg-schema.json.
# These templates are compared with sqlite_schema, never executed.
RTREE_TABLES = (
    ('', 'CREATE VIRTUAL TABLE "rtree_{table}_{geometry}" USING rtree(id, minx, maxx, miny, maxy)'),
    ('_rowid', 'CREATE TABLE "rtree_{table}_{geometry}_rowid"(rowid INTEGER PRIMARY KEY,nodeno)'),
    ('_node', 'CREATE TABLE "rtree_{table}_{geometry}_node"(nodeno INTEGER PRIMARY KEY,data)'),
    ('_parent', 'CREATE TABLE "rtree_{table}_{geometry}_parent"(nodeno INTEGER PRIMARY KEY,parentnode)'),
)
RTREE_TRIGGERS = (
    ('_insert', 'CREATE TRIGGER "rtree_{table}_{geometry}_insert" AFTER INSERT ON "{table}" WHEN (new."{geometry}" NOT NULL AND NOT ST_IsEmpty(NEW."{geometry}")) BEGIN INSERT OR REPLACE INTO "rtree_{table}_{geometry}" VALUES (NEW."{fid}",ST_MinX(NEW."{geometry}"), ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), ST_MaxY(NEW."{geometry}")); END'),
    ('_update6', 'CREATE TRIGGER "rtree_{table}_{geometry}_update6" AFTER UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = NEW."{fid}" AND (NEW."{geometry}" NOTNULL AND NOT ST_IsEmpty(NEW."{geometry}")) AND (OLD."{geometry}" NOTNULL AND NOT ST_IsEmpty(OLD."{geometry}")) BEGIN UPDATE "rtree_{table}_{geometry}" SET minx = ST_MinX(NEW."{geometry}"), maxx = ST_MaxX(NEW."{geometry}"),miny = ST_MinY(NEW."{geometry}"), maxy = ST_MaxY(NEW."{geometry}") WHERE id = NEW."{fid}";END'),
    ('_update7', 'CREATE TRIGGER "rtree_{table}_{geometry}_update7" AFTER UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = NEW."{fid}" AND (NEW."{geometry}" NOTNULL AND NOT ST_IsEmpty(NEW."{geometry}")) AND (OLD."{geometry}" ISNULL OR ST_IsEmpty(OLD."{geometry}")) BEGIN INSERT INTO "rtree_{table}_{geometry}" VALUES (NEW."{fid}",ST_MinX(NEW."{geometry}"), ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), ST_MaxY(NEW."{geometry}")); END'),
    ('_update2', 'CREATE TRIGGER "rtree_{table}_{geometry}_update2" AFTER UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = NEW."{fid}" AND (NEW."{geometry}" ISNULL OR ST_IsEmpty(NEW."{geometry}")) BEGIN DELETE FROM "rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; END'),
    ('_update5', 'CREATE TRIGGER "rtree_{table}_{geometry}_update5" AFTER UPDATE ON "{table}" WHEN OLD."{fid}" != NEW."{fid}" AND (NEW."{geometry}" NOTNULL AND NOT ST_IsEmpty(NEW."{geometry}")) BEGIN DELETE FROM "rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; INSERT OR REPLACE INTO "rtree_{table}_{geometry}" VALUES (NEW."{fid}",ST_MinX(NEW."{geometry}"), ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), ST_MaxY(NEW."{geometry}")); END'),
    ('_update4', 'CREATE TRIGGER "rtree_{table}_{geometry}_update4" AFTER UPDATE ON "{table}" WHEN OLD."{fid}" != NEW."{fid}" AND (NEW."{geometry}" ISNULL OR ST_IsEmpty(NEW."{geometry}")) BEGIN DELETE FROM "rtree_{table}_{geometry}" WHERE id IN (OLD."{fid}", NEW."{fid}"); END'),
    ('_delete', 'CREATE TRIGGER "rtree_{table}_{geometry}_delete" AFTER DELETE ON "{table}" WHEN old."{geometry}" NOT NULL BEGIN DELETE FROM "rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; END'),
)
GPKG_EXTENSIONS_DDL = 'CREATE TABLE gpkg_extensions (table_name TEXT,column_name TEXT,extension_name TEXT NOT NULL,definition TEXT NOT NULL,scope TEXT NOT NULL,CONSTRAINT ge_tce UNIQUE (table_name, column_name, extension_name))'
FEATURE_COUNT_TRIGGERS = (
    ('trigger_insert_feature_count_{table}', '''CREATE TRIGGER "trigger_insert_feature_count_{table}" AFTER INSERT ON "{table}" BEGIN UPDATE gpkg_ogr_contents SET feature_count = feature_count + 1 WHERE lower(table_name) = lower('{table}'); END'''),
    ('trigger_delete_feature_count_{table}', '''CREATE TRIGGER "trigger_delete_feature_count_{table}" AFTER DELETE ON "{table}" BEGIN UPDATE gpkg_ogr_contents SET feature_count = feature_count - 1 WHERE lower(table_name) = lower('{table}'); END'''),
)

class Refusal(Exception):
    '''Safe error identity without query values or filesystem diagnostics.'''
    def __init__(self, code):
        self.code = code
        super().__init__(code)

def require(condition, code='INVALID_ARGUMENT'):
    if not condition:
        raise Refusal(code)

def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def exact(value, keys):
    require(type(value) is dict and set(value) == set(keys))

def nofollow(path):
    '''Walk from root with pinned directory descriptors and no symlinks.'''
    p = Path(path)
    require(p.is_absolute() and '..' not in p.parts, 'PATH_DENIED')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in p.parts[1:]:
            newfd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = newfd
        result = fd; fd = -1
        return result
    except OSError:
        raise Refusal('PATH_DENIED') from None
    finally:
        if fd >= 0: os.close(fd)

def source_bytes(root, relative):
    '''Read a bounded regular source through its pinned parent descriptor.'''
    require(type(relative) is str and re.fullmatch(r'[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*[.]gpkg', relative), 'PATH_DENIED')
    parent, name = str(Path(relative).parent), Path(relative).name
    fd = nofollow(root if parent == '.' else str(Path(root) / parent))
    def journals():
        for suffix in ('-wal', '-shm', '-journal'):
            try: os.stat(name + suffix, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError: pass
            else: raise Refusal('QUERY_REJECTED')
    try:
        journals()
        f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            before = os.fstat(f)
            require(stat.S_ISREG(before.st_mode) and 0 < before.st_size <= MAX_FILE, 'BUDGET_EXCEEDED')
            chunks, size = [], 0
            while True:
                chunk = os.read(f, 1048576)
                if not chunk: break
                chunks.append(chunk); size += len(chunk)
                require(size <= MAX_FILE, 'BUDGET_EXCEEDED')
            after = os.fstat(f)
            identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            require(identity(before) == identity(after), 'DATASET_CHANGED')
            require(identity(os.stat(name, dir_fd=fd, follow_symlinks=False)) == identity(before), 'DATASET_CHANGED')
            journals()
            return b''.join(chunks)
        finally: os.close(f)
    except OSError: raise Refusal('PATH_DENIED') from None
    finally: os.close(fd)

def identifier(value):
    require(type(value) is str and FIELD.fullmatch(value), 'SCHEMA_DRIFT')
    return chr(34) + value + chr(34)

def scalar(value, kind):
    if kind == 'int64':
        require(type(value) is str and re.fullmatch(r'-?(?:0|[1-9][0-9]{0,18})', value))
        require(-(2**63) <= int(value) < 2**63)
        return int(value)
    if kind == 'integer': require(type(value) is int and abs(value) <= 2**53 - 1)
    elif kind == 'real': require(type(value) in (int, float) and math.isfinite(value) and abs(value) <= 2**53 - 1)
    elif kind == 'text': require(type(value) is str and len(value.encode()) <= 4096 and chr(0) not in value)
    else: raise Refusal('SCHEMA_DRIFT')
    return value

def request(q, columns):
    exact(q, ['datasetRef', 'layerRef', 'columns', 'filters', 'limit', 'output'])
    require(type(q['datasetRef']) is str and REF.fullmatch(q['datasetRef']))
    require(type(q['layerRef']) is str and REF.fullmatch(q['layerRef']))
    selected = q['columns']
    require(type(selected) is list and 1 <= len(selected) <= 20 and all(type(c) is str for c in selected))
    require(len(set(selected)) == len(selected) and all(c in columns for c in selected))
    require(type(q['limit']) is int and 1 <= q['limit'] <= 500)
    require(type(q['output']) is str and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,63}[.]json', q['output']))
    require(type(q['filters']) is list and len(q['filters']) <= 8)
    seen, clauses, params = set(), [], []
    ops = {'eq': '=', 'lt': '<', 'lte': '<=', 'gt': '>', 'gte': '>='}
    for f in q['filters']:
        require(type(f) is dict and type(f.get('column')) is str and type(f.get('op')) is str)
        c, op = f['column'], f['op']
        require(c in columns and c not in seen); seen.add(c)
        exact(f, ['column', 'op'] if op == 'is_null' else ['column', 'op', 'value'])
        quoted = identifier(c)
        if op == 'is_null': clauses.append(quoted + ' IS NULL')
        elif op == 'in':
            values = f['value']; require(type(values) is list and 1 <= len(values) <= 50)
            params.extend(scalar(v, columns[c]) for v in values)
            clauses.append(quoted + ' IN (' + ','.join('?' for _ in values) + ')')
        else:
            require(op in ops); params.append(scalar(f['value'], columns[c]))
            clauses.append(quoted + ' ' + ops[op] + ' ?')
    return selected, clauses, params

def connect(path):
    db = sqlite3.connect(Path(path).as_uri() + '?mode=ro&immutable=1', uri=True)
    db.enable_load_extension(False)
    db.execute('PRAGMA query_only=ON'); db.execute('PRAGMA trusted_schema=OFF')
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4194304)
    db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 16384)
    return db

def rtree_schema(db, tables, ordinary, features):
    '''Resolve declared indexes to the exact GDAL schema before GDAL opens the file.'''
    index_tables, triggers, indexed = {}, {}, set()
    if 'gpkg_extensions' not in tables or not db.execute('SELECT 1 FROM gpkg_extensions LIMIT 1').fetchone():
        return index_tables, triggers
    require(tables['gpkg_extensions'] == GPKG_EXTENSIONS_DDL, 'QUERY_REJECTED')
    extensions = db.execute('SELECT table_name,column_name,extension_name,definition,scope FROM gpkg_extensions LIMIT 9').fetchall()
    require(len(extensions) <= len(features), 'QUERY_REJECTED')
    geometry_columns = db.execute('SELECT table_name,column_name FROM gpkg_geometry_columns LIMIT 9').fetchall()
    require(len(geometry_columns) == len(features) and {t for t, _ in geometry_columns} == features, 'QUERY_REJECTED')
    geometry_by_table = dict(geometry_columns)
    simple = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,62}')
    for table, geometry, extension, definition, scope in extensions:
        require(extension == 'gpkg_rtree_index' and definition == 'http://www.geopackage.org/spec120/#extension_rtree'
                and scope == 'write-only', 'QUERY_REJECTED')
        require(all(type(v) is str and simple.fullmatch(v) for v in (table, geometry))
                and table in features and table in ordinary and table not in indexed
                and geometry_by_table[table] == geometry, 'QUERY_REJECTED')
        columns = db.execute('PRAGMA table_xinfo("' + table + '")').fetchall()
        primary = [c for c in columns if c[5]]
        require(len(primary) == 1 and primary[0][2].upper() == 'INTEGER' and simple.fullmatch(primary[0][1])
                and any(c[1] == geometry and c[5] == c[6] == 0 for c in columns), 'QUERY_REJECTED')
        values = {'table': table, 'geometry': geometry, 'fid': primary[0][1]}
        prefix = f'rtree_{table}_{geometry}'
        require(all(prefix + suffix not in index_tables and (not suffix or prefix + suffix in ordinary)
                    for suffix, _ in RTREE_TABLES), 'QUERY_REJECTED')
        index_tables.update((prefix + suffix, sql.format(**values)) for suffix, sql in RTREE_TABLES)
        triggers.update((prefix + suffix, (table, sql.format(**values))) for suffix, sql in RTREE_TRIGGERS)
        indexed.add(table)
    return index_tables, triggers

def admit(path, layer, geometries=None):
    '''Reject unsupported SQLite objects before opening with the fixed GPKG driver.'''
    with connect(path) as db:
        require(db.execute('PRAGMA application_id').fetchone()[0] == 0x47504b47, 'QUERY_REJECTED')
        objects = db.execute('SELECT type,name,tbl_name,sql,rootpage FROM sqlite_schema').fetchall()
        require(not any(kind == 'view' for kind, *_ in objects), 'QUERY_REJECTED')
        tables = {name: sql for kind, name, _, sql, _ in objects if kind == 'table'}
        # Inspect schema text and root pages without connecting any virtual module.
        ordinary = {name for kind, name, _, sql, rootpage in objects
                    if kind == 'table' and rootpage > 0 and sql and sql.startswith('CREATE TABLE ')}
        required = {'gpkg_spatial_ref_sys', 'gpkg_contents', 'gpkg_geometry_columns', 'gpkg_tile_matrix', 'gpkg_tile_matrix_set'}
        require(required <= ordinary and ('gpkg_extensions' not in tables or 'gpkg_extensions' in ordinary), 'QUERY_REJECTED')
        contents = db.execute('SELECT table_name,data_type,srs_id FROM gpkg_contents LIMIT 9').fetchall()
        require(1 <= len(contents) <= 8 and all(r[1] == 'features' for r in contents), 'QUERY_REJECTED')
        features = {r[0] for r in contents}
        require(not any(isinstance(t, str) and t.lower().startswith('rtree_') for t in features), 'QUERY_REJECTED')
        rtree_tables, rtree_triggers = rtree_schema(db, tables, ordinary, features)
        allowed = required | {'gpkg_extensions', 'gpkg_ogr_contents', 'sqlite_sequence'} | features
        require(tables.keys() - rtree_tables.keys() <= allowed & ordinary, 'QUERY_REJECTED')
        require(all(tables.get(name) == sql for name, sql in rtree_tables.items()), 'QUERY_REJECTED')
        triggers = {name: (target, sql) for kind, name, target, sql, _ in objects if kind == 'trigger'}
        require({n: value for n, value in triggers.items() if n.lower().startswith('rtree_')} == rtree_triggers, 'QUERY_REJECTED')
        for kind, name, target, sql, _ in objects:
            require(target not in rtree_tables or kind == 'table', 'QUERY_REJECTED')
            if kind != 'trigger' or name in rtree_triggers:
                continue
            if rtree_tables and target in features:
                require(any(name == n.format(table=target) and sql == ddl.format(table=target)
                            for n, ddl in FEATURE_COUNT_TRIGGERS), 'QUERY_REJECTED')
            else:
                require(name.startswith('gpkg_') or name in ('trigger_insert_feature_count_' + layer['table'], 'trigger_delete_feature_count_' + layer['table']), 'QUERY_REJECTED')
        table = layer['table']; identifier(table)
        require(table in features, 'SCHEMA_DRIFT')
        info = db.execute('PRAGMA table_info(' + identifier(table) + ')').fetchall()
        primary = [r for r in info if r[5]]
        require(len(primary) == 1 and primary[0][1] == layer['primaryKey'] and primary[0][2].upper() == 'INTEGER', 'SCHEMA_DRIFT')
        actual = {r[1]: r[2].upper() for r in info}
        accepted = {'integer': {'INTEGER', 'MEDIUMINT', 'SMALLINT', 'TINYINT', 'INT'}, 'int64': {'INTEGER', 'BIGINT'}, 'real': {'REAL', 'DOUBLE', 'FLOAT'}, 'text': {'TEXT'}}
        require(type(layer['columns']) is dict and 1 <= len(layer['columns']) <= 20, 'SCHEMA_DRIFT')
        for column, kind in layer['columns'].items():
            identifier(column)
            require(kind in accepted and actual.get(column) in accepted[kind], 'SCHEMA_DRIFT')
    from osgeo import gdal, ogr, osr
    if geometries is not None:
        require(ogr.GetGEOSVersionMajor() > 0, 'BACKEND_UNAVAILABLE')
    gdal.UseExceptions(); ogr.UseExceptions(); osr.UseExceptions()
    gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
    gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
    gdal.SetConfigOption('PROJ_NETWORK', 'OFF'); osr.SetPROJEnableNetwork(False)
    start = time.monotonic()
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'], open_options=['IMMUTABLE=YES'])
    require(ds is not None and 1 <= ds.GetLayerCount() <= 8, 'QUERY_REJECTED')
    crs = None
    for i in range(ds.GetLayerCount()):
        current = ds.GetLayerByIndex(i)
        require(current.GetName() in features, 'SCHEMA_DRIFT')
        count, wkb = 0, 0
        for feature in current:
            count += 1
            require(count <= 10000 and time.monotonic() - start <= 3, 'BUDGET_EXCEEDED')
            geometry = feature.GetGeometryRef()
            require(geometry is not None and not geometry.IsEmpty() and not geometry.Is3D() and not geometry.IsMeasured(), 'QUERY_REJECTED')
            require(ogr.GT_Flatten(geometry.GetGeometryType()) in (1, 2, 3, 4, 5, 6), 'QUERY_REJECTED')
            wkb += geometry.WkbSize(); require(wkb <= 4000000, 'BUDGET_EXCEEDED')
            require(geometry.IsValid(), 'QUERY_REJECTED')
            if geometries is not None and current.GetName() == table:
                fid = feature.GetFID()
                require(fid not in geometries, 'SCHEMA_DRIFT')
                geometries[fid] = geometry.Clone()
        require(count == current.GetFeatureCount() and time.monotonic() - start <= 3, 'BUDGET_EXCEEDED')
        if current.GetName() == table:
            srs = current.GetSpatialRef()
            crs = {'authority': None if srs is None or srs.GetAuthorityName(None) is None else srs.GetAuthorityName(None) + ':' + srs.GetAuthorityCode(None), 'wkt': None if srs is None else srs.ExportToWkt(), 'unit': 'unknown' if srs is None else srs.GetAngularUnitsName() if srs.IsGeographic() else srs.GetLinearUnitsName()}
    require(crs is not None, 'SCHEMA_DRIFT')
    ds = None
    return crs, gdal.VersionInfo('RELEASE_NAME')

def authorizer(table, columns, function=None):
    '''Allow reads of approved columns and the recipe's single trusted geometry function.'''
    def check(action, arg1, arg2, database, trigger):
        if trigger is not None or database not in (None, 'main'): return sqlite3.SQLITE_DENY
        if action == sqlite3.SQLITE_SELECT: return sqlite3.SQLITE_OK
        # SQLite can report an empty column for a table read that uses only the rowid alias.
        if action == sqlite3.SQLITE_READ and arg1 == table and (arg2 == '' or arg2 in columns): return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_FUNCTION and function is not None and arg2 == function: return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    return check

def resolve_recipe(q, job, staged, app):
    '''Check pinning against the original tool fields before admitting the source.'''
    selection = {key: q[key] for key in RECIPE_FIELDS & q.keys()}
    if not selection:
        require('recipeJob' not in job, 'ASSET_SNAPSHOT_DRIFT')
        return ATTRIBUTES, {}, {}
    spec = spec_from_file_location('sql_recipe', app / 'recipe_worker.py')
    worker = module_from_spec(spec)
    spec.loader.exec_module(worker)
    recipe = job.get('recipeJob')
    try:
        algorithm, values = worker.select(selection, recipe, staged=staged, app=app)
    except worker.RecipeRefusal as error:
        raise Refusal(str(error)) from error
    identity = {key: recipe[key] for key in ('recipeAlgorithm', 'assetSnapshotDigest', 'recipeSha256')}
    return algorithm, values, identity

def plan(table, key, selected, clauses, params, limit, algorithm, values):
    '''Build a single SELECT using catalog identifiers and placeholders for every value.'''
    columns = ','.join(identifier(c) for c in selected)
    source = ' FROM main.' + identifier(table)
    order_key = identifier(key)
    order = order_key + ' ASC'
    if algorithm in (NEAREST, WITHIN_DISTANCE):
        origin = (values['x'], values['y'])
        distance = f'recipe_distance({order_key}, ?, ?)'
        clauses = [*clauses, distance + ' <= ?']
        params = [*params, *origin, values['maxDistance']]
        if algorithm == NEAREST:
            order = distance + ', ' + order
            params.extend(origin)
    elif algorithm in (BBOX_INTERSECTS, BBOX_WITHIN):
        clauses = [*clauses, f'recipe_bbox({order_key}, ?, ?, ?, ?) = 1']
        params = [*params, *(values[key] for key in ('west', 'south', 'east', 'north'))]
    else:
        require(algorithm == ATTRIBUTES, 'CAPABILITY_NOT_APPROVED')
    restrict = ' WHERE ' + ' AND '.join(clauses) if clauses else ''
    return f'SELECT {columns}{source}{restrict} ORDER BY {order} LIMIT ?', [*params, limit + 1]

def register_geometry(db, algorithm, geometries, deadline):
    '''Expose one geometry predicate for the admitted feature set in this transaction.'''
    from osgeo import ogr

    if algorithm in (BBOX_INTERSECTS, BBOX_WITHIN):
        @lru_cache(maxsize=1)
        def polygon(west, south, east, north):
            ring = ogr.Geometry(ogr.wkbLinearRing)
            for x, y in ((west, south), (east, south), (east, north), (west, north), (west, south)):
                ring.AddPoint_2D(x, y)
            area = ogr.Geometry(ogr.wkbPolygon)
            area.AddGeometry(ring)
            return area

        def bbox(fid, west, south, east, north):
            require(time.monotonic() <= deadline, 'BUDGET_EXCEEDED')
            geometry, area = geometries[fid], polygon(west, south, east, north)
            return geometry.Intersects(area) if algorithm == BBOX_INTERSECTS else geometry.Within(area)

        db.create_function('recipe_bbox', 5, bbox, deterministic=True)
        return 'recipe_bbox'

    @lru_cache(maxsize=1)
    def point(x, y):
        geometry = ogr.Geometry(ogr.wkbPoint)
        geometry.AddPoint_2D(x, y)
        return geometry

    @lru_cache(maxsize=10000)
    def distance(fid, x, y):
        require(time.monotonic() <= deadline, 'BUDGET_EXCEEDED')
        value = geometries[fid].Distance(point(x, y))
        require(math.isfinite(value) and value >= 0, 'QUERY_REJECTED')
        return value

    db.create_function('recipe_distance', 3, distance, deterministic=True)
    return 'recipe_distance'

def run(job, staged=Path('/input'), app=Path(__file__).parent):
    '''Verify authorization, query a private approved copy and confirm source identity.'''
    started = time.monotonic()
    q, catalog = job['request'], job['catalog']
    require(type(q) is dict and type(q.get('datasetRef')) is str, 'INVALID_ARGUMENT')
    require(type(catalog) is dict and catalog.get('version') == 1, 'DATASET_NOT_APPROVED')
    entry = catalog.get('datasets', {}).get(q['datasetRef'])
    require(type(entry) is dict, 'DATASET_NOT_APPROVED')
    require(job['sessionId'] in entry.get('sessionIds', []), 'AUTHORIZATION_DENIED')
    require(type(entry.get('revision')) is str and REF.fullmatch(entry['revision']), 'SCHEMA_DRIFT')
    require(type(q.get('layerRef')) is str, 'INVALID_ARGUMENT')
    layer = entry.get('layers', {}).get(q['layerRef'])
    require(type(layer) is dict, 'DATASET_NOT_APPROVED')
    algorithm, values, recipe = resolve_recipe(q, job, staged, app)
    selected, clauses, params = request({key: value for key, value in q.items() if key not in RECIPE_FIELDS}, layer['columns'])
    data = source_bytes(catalog['root'], entry['path']); source_hash = digest(data)
    require(source_hash == entry.get('sha256'), 'DATASET_CHANGED')
    path = Path(job['private']) / 'snapshot.gpkg'
    with path.open('xb') as f: f.write(data)
    os.chmod(path, 0o400)
    geometries = None if algorithm == ATTRIBUTES else {}
    crs, version = admit(path, layer, geometries)
    require(time.monotonic() - started <= 3, 'BUDGET_EXCEEDED')
    table, key = layer['table'], layer['primaryKey']
    identifier(key)
    sql, bindings = plan(table, key, selected, clauses, params, q['limit'], algorithm, values)
    with closing(connect(path)) as db, db:
        db.execute('BEGIN')
        deadline = time.monotonic() + 1
        function = None if geometries is None else register_geometry(db, algorithm, geometries, deadline)
        db.set_authorizer(authorizer(table, set(layer['columns']) | {key}, function))
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 100)
        try:
            result = db.execute(sql, bindings).fetchall()
        except sqlite3.DatabaseError as error:
            if time.monotonic() > deadline:
                raise Refusal('BUDGET_EXCEEDED') from error
            raise
        finally:
            db.set_progress_handler(None, 0)
            db.set_authorizer(None)
            db.rollback()
        require(time.monotonic() <= deadline, 'BUDGET_EXCEEDED')
    rows = []
    for row in result[:q['limit']]:
        converted = {}
        for c, value in zip(selected, row):
            kind = layer['columns'][c]
            if value is not None:
                if kind == 'int64': require(type(value) is int, 'SCHEMA_DRIFT'); value = str(value)
                else: scalar(value, kind)
            converted[c] = value
        rows.append(converted)
    require(digest(source_bytes(catalog['root'], entry['path'])) == source_hash, 'DATASET_CHANGED')
    return {'success': True, 'tool': 'gis_spatial_db.query', 'semanticCapability': 'spatial_db.approved_dataset_query.v1', 'schemaVersion': '1', 'sessionId': job['sessionId'], 'callId': job['callId'],
        'source': {'datasetRef': q['datasetRef'], 'datasetRevision': entry['revision'], 'layerRef': q['layerRef'], 'sourceHash': source_hash, 'sizeBytes': len(data), 'crs': crs},
        'backend': {'name': 'GDAL/OGR + SQLite', 'gdalVersion': version, 'sqliteVersion': sqlite3.sqlite_version, 'pythonVersion': sys.version.split()[0], 'backendSha256': digest(Path(__file__).read_bytes())},
        'query': {'templateId': ATTRIBUTES, 'templateRevision': '1', 'columns': selected, 'columnTypes': {c: layer['columns'][c] for c in selected}, 'filterDigest': digest(canonical(q['filters']).encode()), **recipe},
        'rows': rows, 'returnedCount': len(rows), 'truncated': len(result) > q['limit'],
        'qc': {'status': 'PASS', 'checks': ['gdal_admission', 'schema', 'types', 'stable_integer_primary_key', 'limit', 'source_identity', 'query_only', 'authorizer']},
        'scientificValidation': 'UNVERIFIED', 'execution': {'state': 'completed', 'taskId': os.environ.get('GIS_TASK_ID'), 'runId': os.environ.get('GIS_TASK_RUN_ID')}, 'cleanupWarnings': []}

def main():
    '''Bound the isolated worker and emit only safe diagnostics on failure.'''
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 768 * 1024**2
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (4, 4))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16777216, 16777216))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    try:
        if sys.argv[1:] == ['--preflight']:
            from osgeo import gdal, ogr, osr
            require(gdal.GetDriverByName('GPKG') is not None, 'BACKEND_UNAVAILABLE')
            srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
            print(canonical({'ready': True, 'gdal': gdal.VersionInfo('RELEASE_NAME'), 'rssKiB': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss, 'addressSpaceBytes': resource.getrlimit(resource.RLIMIT_AS)[0]}))
            return
        raw = sys.stdin.buffer.read(1048577); require(len(raw) <= 1048576)
        job = json.loads(raw); value = run(job)
        text = canonical(value); require(len(text.encode()) <= 1048576, 'BUDGET_EXCEEDED')
        print(text)
    except Refusal as error: print(canonical({'success': False, 'code': error.code}))
    except Exception: print(canonical({'success': False, 'code': 'QUERY_FAILED'}))

if __name__ == '__main__': main()
