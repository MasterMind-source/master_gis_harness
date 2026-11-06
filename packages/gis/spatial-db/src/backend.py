'''Host-approved immutable GeoPackage queries. Model supplies neither paths nor SQL.'''
import hashlib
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

def admit(path, layer):
    '''Reject unsupported SQLite objects before opening with the fixed GPKG driver.'''
    with connect(path) as db:
        require(db.execute('PRAGMA application_id').fetchone()[0] == 0x47504b47, 'QUERY_REJECTED')
        objects = db.execute('SELECT type,name,sql FROM sqlite_schema').fetchall()
        for kind, name, sql in objects:
            require(kind != 'view' and not (sql and 'VIRTUAL TABLE' in sql.upper()), 'QUERY_REJECTED')
            if kind == 'trigger': require(name.startswith('gpkg_') or name in ('trigger_insert_feature_count_' + layer['table'], 'trigger_delete_feature_count_' + layer['table']), 'QUERY_REJECTED')
        names = {r[1] for r in objects if r[0] == 'table'}
        required = {'gpkg_spatial_ref_sys', 'gpkg_contents', 'gpkg_geometry_columns', 'gpkg_tile_matrix', 'gpkg_tile_matrix_set'}
        require(required <= names, 'QUERY_REJECTED')
        if 'gpkg_extensions' in names:
            require(not db.execute('SELECT 1 FROM gpkg_extensions LIMIT 1').fetchone(), 'QUERY_REJECTED')
        contents = db.execute('SELECT table_name,data_type,srs_id FROM gpkg_contents').fetchall()
        require(1 <= len(contents) <= 8 and all(r[1] == 'features' for r in contents), 'QUERY_REJECTED')
        allowed = required | {'gpkg_extensions', 'gpkg_ogr_contents', 'sqlite_sequence'} | {r[0] for r in contents}
        allowed |= {name for kind, name, _ in objects if kind == 'table' and name.startswith('rtree_') and name.endswith('_node')}
        require(names <= allowed, 'QUERY_REJECTED')
        table = layer['table']; identifier(table)
        require(table in {r[0] for r in contents}, 'SCHEMA_DRIFT')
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
    gdal.UseExceptions(); ogr.UseExceptions(); osr.UseExceptions()
    gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
    gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
    gdal.SetConfigOption('PROJ_NETWORK', 'OFF'); osr.SetPROJEnableNetwork(False)
    start = time.monotonic()
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    require(ds is not None and 1 <= ds.GetLayerCount() <= 8, 'QUERY_REJECTED')
    crs = None
    for i in range(ds.GetLayerCount()):
        current = ds.GetLayerByIndex(i)
        require(current.GetName() in {r[0] for r in contents}, 'SCHEMA_DRIFT')
        count, wkb = 0, 0
        for feature in current:
            count += 1
            require(count <= 10000 and time.monotonic() - start <= 3, 'BUDGET_EXCEEDED')
            geometry = feature.GetGeometryRef()
            require(geometry is not None and not geometry.IsEmpty() and not geometry.Is3D() and not geometry.IsMeasured(), 'QUERY_REJECTED')
            require(ogr.GT_Flatten(geometry.GetGeometryType()) in (1, 2, 3, 4, 5, 6), 'QUERY_REJECTED')
            wkb += geometry.WkbSize(); require(wkb <= 4000000, 'BUDGET_EXCEEDED')
            require(geometry.IsValid(), 'QUERY_REJECTED')
        require(count == current.GetFeatureCount() and time.monotonic() - start <= 3, 'BUDGET_EXCEEDED')
        if current.GetName() == table:
            srs = current.GetSpatialRef()
            crs = {'authority': None if srs is None or srs.GetAuthorityName(None) is None else srs.GetAuthorityName(None) + ':' + srs.GetAuthorityCode(None), 'wkt': None if srs is None else srs.ExportToWkt(), 'unit': 'unknown' if srs is None else srs.GetAngularUnitsName() if srs.IsGeographic() else srs.GetLinearUnitsName()}
    require(crs is not None, 'SCHEMA_DRIFT')
    ds = None
    return crs, gdal.VersionInfo('RELEASE_NAME')

def authorizer(table, columns):
    '''Only SELECT and approved columns; no functions or other operations.'''
    def check(action, arg1, arg2, database, trigger):
        if trigger is not None or database not in (None, 'main'): return sqlite3.SQLITE_DENY
        if action == sqlite3.SQLITE_SELECT: return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_READ and arg1 == table and arg2 in columns: return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY
    return check

def run(job):
    '''Resolve host-only authorization, validate real snapshot and execute bound attributes.'''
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
    selected, clauses, params = request(q, layer['columns'])
    data = source_bytes(catalog['root'], entry['path']); source_hash = digest(data)
    require(source_hash == entry.get('sha256'), 'DATASET_CHANGED')
    path = Path(job['private']) / 'snapshot.gpkg'
    with path.open('xb') as f: f.write(data)
    os.chmod(path, 0o400)
    crs, version = admit(path, layer)
    require(time.monotonic() - started <= 3, 'BUDGET_EXCEEDED')
    table, key = layer['table'], layer['primaryKey']
    identifier(key)
    with connect(path) as db:
        db.set_authorizer(authorizer(table, set(layer['columns']) | {key}))
        deadline = time.monotonic() + 1
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 100)
        sql = 'SELECT ' + ','.join(identifier(c) for c in selected) + ' FROM ' + identifier(table)
        if clauses: sql += ' WHERE ' + ' AND '.join(clauses)
        sql += ' ORDER BY ' + identifier(key) + ' ASC LIMIT ?'
        result = db.execute(sql, params + [q['limit'] + 1]).fetchall()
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
        'query': {'templateId': 'approved_attributes_v1', 'templateRevision': '1', 'columns': selected, 'columnTypes': {c: layer['columns'][c] for c in selected}, 'filterDigest': digest(canonical(q['filters']).encode())},
        'rows': rows, 'returnedCount': len(rows), 'truncated': len(result) > q['limit'],
        'qc': {'status': 'PASS', 'checks': ['gdal_admission', 'schema', 'types', 'stable_integer_primary_key', 'limit', 'source_identity', 'query_only', 'authorizer']},
        'scientificValidation': 'UNVERIFIED', 'execution': {'state': 'completed', 'taskId': os.environ.get('GIS_TASK_ID'), 'runId': os.environ.get('GIS_TASK_RUN_ID')}, 'cleanupWarnings': []}

def main():
    '''Bound the isolated worker and emit only safe diagnostics on failure.'''
    resource.setrlimit(resource.RLIMIT_AS, (768 * 1024**2, 768 * 1024**2))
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
