"""Private immutable GeoPackage reader and fixed topology-v1 QGIS/GEOS diagnostics."""
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import sys

PROFILE = {'metadataTables': {'gpkg_spatial_ref_sys': 'CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT NOT NULL,srs_id INTEGER '
                                            'NOT NULL PRIMARY KEY,organization TEXT NOT NULL,organization_coordsys_id '
                                            'INTEGER NOT NULL,definition  TEXT NOT NULL,description TEXT)',
                    'gpkg_contents': 'CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY,data_type TEXT '
                                     "NOT NULL,identifier TEXT UNIQUE,description TEXT DEFAULT '',last_change DATETIME "
                                     "NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),min_x DOUBLE, min_y "
                                     'DOUBLE,max_x DOUBLE, max_y DOUBLE,srs_id INTEGER,CONSTRAINT fk_gc_r_srs_id '
                                     'FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id))',
                    'gpkg_ogr_contents': 'CREATE TABLE gpkg_ogr_contents(table_name TEXT NOT NULL PRIMARY '
                                         'KEY,feature_count INTEGER DEFAULT NULL)',
                    'gpkg_geometry_columns': 'CREATE TABLE gpkg_geometry_columns (table_name TEXT NOT NULL,column_name '
                                             'TEXT NOT NULL,geometry_type_name TEXT NOT NULL,srs_id INTEGER NOT NULL,z '
                                             'TINYINT NOT NULL,m TINYINT NOT NULL,CONSTRAINT pk_geom_cols PRIMARY KEY '
                                             '(table_name, column_name),CONSTRAINT uk_gc_table_name UNIQUE '
                                             '(table_name),CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES '
                                             'gpkg_contents(table_name),CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) '
                                             'REFERENCES gpkg_spatial_ref_sys (srs_id))',
                    'gpkg_tile_matrix_set': 'CREATE TABLE gpkg_tile_matrix_set (table_name TEXT NOT NULL PRIMARY '
                                            'KEY,srs_id INTEGER NOT NULL,min_x DOUBLE NOT NULL,min_y DOUBLE NOT '
                                            'NULL,max_x DOUBLE NOT NULL,max_y DOUBLE NOT NULL,CONSTRAINT '
                                            'fk_gtms_table_name FOREIGN KEY (table_name) REFERENCES '
                                            'gpkg_contents(table_name),CONSTRAINT fk_gtms_srs FOREIGN KEY (srs_id) '
                                            'REFERENCES gpkg_spatial_ref_sys (srs_id))',
                    'gpkg_tile_matrix': 'CREATE TABLE gpkg_tile_matrix (table_name TEXT NOT NULL,zoom_level INTEGER '
                                        'NOT NULL,matrix_width INTEGER NOT NULL,matrix_height INTEGER NOT '
                                        'NULL,tile_width INTEGER NOT NULL,tile_height INTEGER NOT NULL,pixel_x_size '
                                        'DOUBLE NOT NULL,pixel_y_size DOUBLE NOT NULL,CONSTRAINT pk_ttm PRIMARY KEY '
                                        '(table_name, zoom_level),CONSTRAINT fk_tmm_table_name FOREIGN KEY '
                                        '(table_name) REFERENCES gpkg_contents(table_name))',
                    'gpkg_extensions': 'CREATE TABLE gpkg_extensions (table_name TEXT,column_name TEXT,extension_name '
                                       'TEXT NOT NULL,definition TEXT NOT NULL,scope TEXT NOT NULL,CONSTRAINT ge_tce '
                                       'UNIQUE (table_name, column_name, extension_name))'},
 'metadataTriggers': {'gpkg_tile_matrix_zoom_level_insert': "CREATE TRIGGER 'gpkg_tile_matrix_zoom_level_insert' "
                                                            "BEFORE INSERT ON 'gpkg_tile_matrix' FOR EACH ROW BEGIN "
                                                            "SELECT RAISE(ABORT, 'insert on table ''gpkg_tile_matrix'' "
                                                            "violates constraint: zoom_level cannot be less than 0') "
                                                            'WHERE (NEW.zoom_level < 0); END',
                      'gpkg_tile_matrix_zoom_level_update': "CREATE TRIGGER 'gpkg_tile_matrix_zoom_level_update' "
                                                            "BEFORE UPDATE of zoom_level ON 'gpkg_tile_matrix' FOR "
                                                            "EACH ROW BEGIN SELECT RAISE(ABORT, 'update on table "
                                                            "''gpkg_tile_matrix'' violates constraint: zoom_level "
                                                            "cannot be less than 0') WHERE (NEW.zoom_level < 0); END",
                      'gpkg_tile_matrix_matrix_width_insert': "CREATE TRIGGER 'gpkg_tile_matrix_matrix_width_insert' "
                                                              "BEFORE INSERT ON 'gpkg_tile_matrix' FOR EACH ROW BEGIN "
                                                              "SELECT RAISE(ABORT, 'insert on table "
                                                              "''gpkg_tile_matrix'' violates constraint: matrix_width "
                                                              "cannot be less than 1') WHERE (NEW.matrix_width < 1); "
                                                              'END',
                      'gpkg_tile_matrix_matrix_width_update': "CREATE TRIGGER 'gpkg_tile_matrix_matrix_width_update' "
                                                              "BEFORE UPDATE OF matrix_width ON 'gpkg_tile_matrix' FOR "
                                                              "EACH ROW BEGIN SELECT RAISE(ABORT, 'update on table "
                                                              "''gpkg_tile_matrix'' violates constraint: matrix_width "
                                                              "cannot be less than 1') WHERE (NEW.matrix_width < 1); "
                                                              'END',
                      'gpkg_tile_matrix_matrix_height_insert': "CREATE TRIGGER 'gpkg_tile_matrix_matrix_height_insert' "
                                                               "BEFORE INSERT ON 'gpkg_tile_matrix' FOR EACH ROW BEGIN "
                                                               "SELECT RAISE(ABORT, 'insert on table "
                                                               "''gpkg_tile_matrix'' violates constraint: "
                                                               "matrix_height cannot be less than 1') WHERE "
                                                               '(NEW.matrix_height < 1); END',
                      'gpkg_tile_matrix_matrix_height_update': "CREATE TRIGGER 'gpkg_tile_matrix_matrix_height_update' "
                                                               "BEFORE UPDATE OF matrix_height ON 'gpkg_tile_matrix' "
                                                               "FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'update on "
                                                               "table ''gpkg_tile_matrix'' violates constraint: "
                                                               "matrix_height cannot be less than 1') WHERE "
                                                               '(NEW.matrix_height < 1); END',
                      'gpkg_tile_matrix_pixel_x_size_insert': "CREATE TRIGGER 'gpkg_tile_matrix_pixel_x_size_insert' "
                                                              "BEFORE INSERT ON 'gpkg_tile_matrix' FOR EACH ROW BEGIN "
                                                              "SELECT RAISE(ABORT, 'insert on table "
                                                              "''gpkg_tile_matrix'' violates constraint: pixel_x_size "
                                                              "must be greater than 0') WHERE NOT (NEW.pixel_x_size > "
                                                              '0); END',
                      'gpkg_tile_matrix_pixel_x_size_update': "CREATE TRIGGER 'gpkg_tile_matrix_pixel_x_size_update' "
                                                              "BEFORE UPDATE OF pixel_x_size ON 'gpkg_tile_matrix' FOR "
                                                              "EACH ROW BEGIN SELECT RAISE(ABORT, 'update on table "
                                                              "''gpkg_tile_matrix'' violates constraint: pixel_x_size "
                                                              "must be greater than 0') WHERE NOT (NEW.pixel_x_size > "
                                                              '0); END',
                      'gpkg_tile_matrix_pixel_y_size_insert': "CREATE TRIGGER 'gpkg_tile_matrix_pixel_y_size_insert' "
                                                              "BEFORE INSERT ON 'gpkg_tile_matrix' FOR EACH ROW BEGIN "
                                                              "SELECT RAISE(ABORT, 'insert on table "
                                                              "''gpkg_tile_matrix'' violates constraint: pixel_y_size "
                                                              "must be greater than 0') WHERE NOT (NEW.pixel_y_size > "
                                                              '0); END',
                      'gpkg_tile_matrix_pixel_y_size_update': "CREATE TRIGGER 'gpkg_tile_matrix_pixel_y_size_update' "
                                                              "BEFORE UPDATE OF pixel_y_size ON 'gpkg_tile_matrix' FOR "
                                                              "EACH ROW BEGIN SELECT RAISE(ABORT, 'update on table "
                                                              "''gpkg_tile_matrix'' violates constraint: pixel_y_size "
                                                              "must be greater than 0') WHERE NOT (NEW.pixel_y_size > "
                                                              '0); END'},
 'featureTriggers': {'rtree_{table}_{geometry}_insert': 'CREATE TRIGGER "rtree_{table}_{geometry}_insert" AFTER INSERT '
                                                        'ON "{table}" WHEN (new."{geometry}" NOT NULL AND NOT '
                                                        'ST_IsEmpty(NEW."{geometry}")) BEGIN INSERT OR REPLACE INTO '
                                                        '"rtree_{table}_{geometry}" VALUES '
                                                        '(NEW."{fid}",ST_MinX(NEW."{geometry}"), '
                                                        'ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), '
                                                        'ST_MaxY(NEW."{geometry}")); END',
                     'rtree_{table}_{geometry}_update6': 'CREATE TRIGGER "rtree_{table}_{geometry}_update6" AFTER '
                                                         'UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = '
                                                         'NEW."{fid}" AND (NEW."{geometry}" NOTNULL AND NOT '
                                                         'ST_IsEmpty(NEW."{geometry}")) AND (OLD."{geometry}" NOTNULL '
                                                         'AND NOT ST_IsEmpty(OLD."{geometry}")) BEGIN UPDATE '
                                                         '"rtree_{table}_{geometry}" SET minx = '
                                                         'ST_MinX(NEW."{geometry}"), maxx = '
                                                         'ST_MaxX(NEW."{geometry}"),miny = ST_MinY(NEW."{geometry}"), '
                                                         'maxy = ST_MaxY(NEW."{geometry}") WHERE id = NEW."{fid}";END',
                     'rtree_{table}_{geometry}_update7': 'CREATE TRIGGER "rtree_{table}_{geometry}_update7" AFTER '
                                                         'UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = '
                                                         'NEW."{fid}" AND (NEW."{geometry}" NOTNULL AND NOT '
                                                         'ST_IsEmpty(NEW."{geometry}")) AND (OLD."{geometry}" ISNULL '
                                                         'OR ST_IsEmpty(OLD."{geometry}")) BEGIN INSERT INTO '
                                                         '"rtree_{table}_{geometry}" VALUES '
                                                         '(NEW."{fid}",ST_MinX(NEW."{geometry}"), '
                                                         'ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), '
                                                         'ST_MaxY(NEW."{geometry}")); END',
                     'rtree_{table}_{geometry}_update2': 'CREATE TRIGGER "rtree_{table}_{geometry}_update2" AFTER '
                                                         'UPDATE OF "{geometry}" ON "{table}" WHEN OLD."{fid}" = '
                                                         'NEW."{fid}" AND (NEW."{geometry}" ISNULL OR '
                                                         'ST_IsEmpty(NEW."{geometry}")) BEGIN DELETE FROM '
                                                         '"rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; END',
                     'rtree_{table}_{geometry}_update5': 'CREATE TRIGGER "rtree_{table}_{geometry}_update5" AFTER '
                                                         'UPDATE ON "{table}" WHEN OLD."{fid}" != NEW."{fid}" AND '
                                                         '(NEW."{geometry}" NOTNULL AND NOT '
                                                         'ST_IsEmpty(NEW."{geometry}")) BEGIN DELETE FROM '
                                                         '"rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; INSERT OR '
                                                         'REPLACE INTO "rtree_{table}_{geometry}" VALUES '
                                                         '(NEW."{fid}",ST_MinX(NEW."{geometry}"), '
                                                         'ST_MaxX(NEW."{geometry}"),ST_MinY(NEW."{geometry}"), '
                                                         'ST_MaxY(NEW."{geometry}")); END',
                     'rtree_{table}_{geometry}_update4': 'CREATE TRIGGER "rtree_{table}_{geometry}_update4" AFTER '
                                                         'UPDATE ON "{table}" WHEN OLD."{fid}" != NEW."{fid}" AND '
                                                         '(NEW."{geometry}" ISNULL OR ST_IsEmpty(NEW."{geometry}")) '
                                                         'BEGIN DELETE FROM "rtree_{table}_{geometry}" WHERE id IN '
                                                         '(OLD."{fid}", NEW."{fid}"); END',
                     'rtree_{table}_{geometry}_delete': 'CREATE TRIGGER "rtree_{table}_{geometry}_delete" AFTER DELETE '
                                                        'ON "{table}" WHEN old."{geometry}" NOT NULL BEGIN DELETE FROM '
                                                        '"rtree_{table}_{geometry}" WHERE id = OLD."{fid}"; END',
                     'trigger_insert_feature_count_{table}': 'CREATE TRIGGER "trigger_insert_feature_count_{table}" '
                                                             'AFTER INSERT ON "{table}" BEGIN UPDATE gpkg_ogr_contents '
                                                             'SET feature_count = feature_count + 1 WHERE '
                                                             "lower(table_name) = lower('{table}'); END",
                     'trigger_delete_feature_count_{table}': 'CREATE TRIGGER "trigger_delete_feature_count_{table}" '
                                                             'AFTER DELETE ON "{table}" BEGIN UPDATE gpkg_ogr_contents '
                                                             'SET feature_count = feature_count - 1 WHERE '
                                                             "lower(table_name) = lower('{table}'); END"},
 'rtreeTables': {'rtree_{table}_{geometry}': 'CREATE VIRTUAL TABLE "rtree_{table}_{geometry}" USING rtree(id, minx, '
                                             'maxx, miny, maxy)',
                 'rtree_{table}_{geometry}_rowid': 'CREATE TABLE "rtree_{table}_{geometry}_rowid"(rowid INTEGER '
                                                   'PRIMARY KEY,nodeno)',
                 'rtree_{table}_{geometry}_node': 'CREATE TABLE "rtree_{table}_{geometry}_node"(nodeno INTEGER PRIMARY '
                                                  'KEY,data)',
                 'rtree_{table}_{geometry}_parent': 'CREATE TABLE "rtree_{table}_{geometry}_parent"(nodeno INTEGER '
                                                    'PRIMARY KEY,parentnode)'}}

RULES = ('geometry_validity', 'self_intersection', 'must_not_overlap', 'must_not_have_gaps')


class Refusal(Exception):
    """Keep exception text local and emit only closed sandbox diagnostics."""
    def __init__(self, code, message, *, reason=None, field_role=None, phase=None, ordinal=None):
        self.code, self.message = code, message
        super().__init__(message)
        wire_code, default_phase, default_reason = {
            'PARAMETER': ('INVALID_INPUT', 'input', 'INVALID'),
            'LIMIT': ('RESOURCE_LIMIT', 'preflight', 'LIMIT_EXCEEDED'),
            'RULESET': ('TOPOLOGY_INVALID', 'preflight', 'RULE_VIOLATION'),
            'LAYER': ('INVALID_LAYER', 'preflight', 'INVALID'),
            'DOMAIN_REQUIRED': ('TOPOLOGY_INVALID', 'preflight', 'MISSING'),
            'DOMAIN': ('TOPOLOGY_INVALID', 'preflight', 'RULE_VIOLATION'),
            'FORMAT': ('INVALID_LAYER', 'preflight', 'INVALID'),
            'INPUT_BUSY': ('INVALID_INPUT', 'preflight', 'CONFLICT'),
            'DIMENSION': ('UNSUPPORTED_GEOMETRY', 'preflight', 'INVALID_TYPE'),
            'FID': ('FIELD_CONFLICT', 'preflight', 'INVALID'),
            'KERNEL': ('TOPOLOGY_FAILED', 'execute', 'FAILED'),
            'QC_FAILED': ('QC_FAILED', 'execute', 'MISMATCH'),
            'BACKEND_UNAVAILABLE': ('BACKEND_UNAVAILABLE', 'preflight', 'UNAVAILABLE'),
        }.get(code, (code, 'preflight', 'INVALID'))
        self.diagnostic = {'code': wire_code, 'phase': phase or default_phase, 'reason': reason or default_reason}
        if field_role is not None:
            self.diagnostic['fieldRole'] = field_role
        if ordinal is not None and 0 <= ordinal <= 2_147_483_647:
            self.diagnostic['featureOrdinal'] = ordinal


def require(condition, code, message, **details):
    if not condition:
        raise Refusal(code, message, **details)


def validate_request(r):
    require(isinstance(r, dict), 'PARAMETER', 'Object required')
    allowed = {'input', 'layer', 'domain', 'rules', 'ruleSetVersion', 'maxIssues', 'maxFeatures', 'maxPairs', 'maxVertices'}
    for key in ('maxFileBytes', 'maxOutputBytes'):
        cap = r.get(key, 128 << 20)
        require(type(cap) is int and 1 <= cap <= 128 << 20, 'LIMIT', 'Invalid byte budget')
    require(set(r) <= allowed | {'maxFileBytes', 'maxOutputBytes'} and allowed - {'domain'} <= set(r), 'PARAMETER', 'Closed topology request required')
    require(r['ruleSetVersion'] == 'topology-v1', 'RULESET', 'Only topology-v1 is reviewed')
    require(isinstance(r['rules'], list) and 0 < len(r['rules']) <= 4 and all(isinstance(x, str) and x in RULES for x in r['rules']) and len(set(r['rules'])) == len(r['rules']), 'RULESET', 'Select unique fixed rule ids')
    for k, ceiling in [('maxIssues', 1000), ('maxFeatures', 100000), ('maxPairs', 1000000), ('maxVertices', 1000000)]:
        require(type(r[k]) is int and 1 <= r[k] <= ceiling, 'LIMIT', 'Invalid execution budget')
    require(isinstance(r['layer'], str) and re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', r['layer']), 'LAYER', 'Explicit simple layer required')
    if 'domain' in r:
        d = r['domain']
        require(isinstance(d, dict) and set(d) == {'input', 'layer'} and isinstance(d['layer'], str) and re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', d['layer']), 'LAYER', 'Explicit domain path and layer required')
    cross = any(x in r['rules'] for x in RULES[2:])
    require(not cross or 'domain' in r, 'DOMAIN_REQUIRED', 'Both coverage rules require an explicit valid projected polygon domain')
    return cross


def preflight(path):
    """Reject executable/ancillary SQLite features before GDAL sees the immutable copy."""
    require(isinstance(path, str) and Path(path).is_file() and Path(path).suffix.lower() == '.gpkg', 'FORMAT', 'Private GeoPackage required')
    require(not any(Path(path + x).exists() for x in ('-wal', '-shm', '-journal')), 'INPUT_BUSY', 'SQLite sidecars forbidden')
    try:
        with sqlite3.connect(Path(path).as_uri() + '?mode=ro&immutable=1', uri=True) as db:
            db.enable_load_extension(False)
            db.execute('PRAGMA trusted_schema=OFF')
            rows = db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema').fetchall()
            profile = PROFILE
            tables = {name: sql for kind, name, _, sql in rows if kind == 'table'}
            require(not any(kind == 'view' for kind, _, _, _ in rows), 'FORMAT', 'Views are unsupported')
            # Exact DDL templates are the supported distro GDAL profile, not a SQL parser.
            require(all(tables.get(name) == profile['metadataTables'][name] for name in ('gpkg_contents', 'gpkg_geometry_columns', 'gpkg_spatial_ref_sys')), 'FORMAT', 'Supported GeoPackage metadata tables required')
            require(all(name in profile['metadataTables'] and sql == profile['metadataTables'][name] for name, sql in tables.items() if name.startswith('gpkg_')), 'FORMAT', 'Unsupported GeoPackage metadata schema')
            require(db.execute('PRAGMA application_id').fetchone()[0] == 0x47504B47, 'FORMAT', 'GeoPackage application id required')
            features = db.execute('SELECT table_name,column_name FROM gpkg_geometry_columns').fetchall()
            contents = db.execute('SELECT table_name,data_type FROM gpkg_contents').fetchall()
            simple = lambda value: isinstance(value, str) and re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', value)
            require(features and all(simple(t) and simple(g) and t in tables and not t.startswith(('gpkg_', 'sqlite_', 'rtree_')) for t, g in features), 'FORMAT', 'Declared simple feature tables required')
            require(len(set(t for t, _ in features)) == len(features) and set(contents) == {(t, 'features') for t, _ in features} and len(contents) == len(features), 'FORMAT', 'Only declared GeoPackage feature layers supported')
            expected_tables = {name: sql for name, sql in profile['metadataTables'].items() if name in tables}
            expected_tables['sqlite_sequence'] = 'CREATE TABLE sqlite_sequence(name,seq)'
            triggers = {name: ('gpkg_tile_matrix', sql) for name, sql in profile['metadataTriggers'].items()}
            extensions = db.execute('SELECT table_name,column_name,extension_name,definition,scope FROM gpkg_extensions').fetchall() if 'gpkg_extensions' in tables else []
            require(len(extensions) == len(set(extensions)) and all((t, g) in features and e == 'gpkg_rtree_index' and d == 'http://www.geopackage.org/spec120/#extension_rtree' and scope == 'write-only' for t, g, e, d, scope in extensions), 'FORMAT', 'Only declared standard GeoPackage RTree extension supported')
            kinds = {row[1]: row[2] for row in db.execute('PRAGMA table_list') if row[0] == 'main'}
            require(all(kinds.get(table) == 'table' for table, _ in features), 'FORMAT', 'Virtual feature tables are unsupported')
            for table, geometry in features:
                columns = db.execute('PRAGMA table_xinfo("' + table + '")').fetchall()
                primary = [c for c in columns if c[5]]
                require(len(columns) >= 2 and len(primary) == 1 and primary[0][2].upper() == 'INTEGER' and simple(primary[0][1]) and all(c[6] == 0 for c in columns) and geometry in {c[1] for c in columns}, 'FORMAT', 'Ordinary feature columns and integer FID required')
                require(columns[1][1] != geometry or columns[1][2] != 'GEOMETRYCOLLECTION',
                        'HETEROGENEOUS_GEOMETRY', 'Geometry collections unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry')
                require(columns[0] == primary[0] and primary[0][3] == 1 and columns[1][1] == geometry and columns[1][2] in ('POINT', 'MULTIPOINT', 'LINESTRING', 'MULTILINESTRING', 'POLYGON', 'MULTIPOLYGON', 'GEOMETRY') and columns[1][3:6] == (0, None, 0), 'FORMAT', 'Canonical GDAL feature FID and geometry columns required')
                attributes = columns[2:]
                require(all(simple(c[1]) and re.fullmatch(r'(?:TEXT(?:\([1-9][0-9]*\))?|INTEGER|REAL|BOOLEAN|DATE|DATETIME|BLOB)', c[2]) and c[3:6] == (0, None, 0) for c in attributes), 'FORMAT', 'Only plain nullable GDAL attribute columns supported')
                ddl = 'CREATE TABLE "' + table + '" ( "' + primary[0][1] + '" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, "' + geometry + '" ' + columns[1][2]
                ddl += ''.join(', "' + c[1] + '" ' + c[2] for c in attributes) + ')'
                require(tables[table] == ddl, 'FORMAT', 'Unsupported feature table DDL; custom constraints and defaults forbidden')
                expected_tables[table] = ddl
                substitutions = {'table': table, 'geometry': geometry, 'fid': primary[0][1]}
                indexed = any(t == table and g == geometry for t, g, _, _, _ in extensions)
                if indexed:
                    expected_tables.update({name.format(**substitutions): sql.format(**substitutions) for name, sql in profile['rtreeTables'].items()})
                for name, sql in profile['featureTriggers'].items():
                    if name.startswith('rtree_') and not indexed:
                        continue
                    if name.startswith('trigger_') and 'gpkg_ogr_contents' not in tables:
                        continue
                    triggers[name.format(**substitutions)] = (table, sql.format(**substitutions))
            require(all(name in expected_tables and sql == expected_tables[name] for name, sql in tables.items()), 'FORMAT', 'Unrecognized table or virtual module; supported GDAL GeoPackage profile required')
            require(all(name in tables for name in expected_tables if name.startswith('rtree_')), 'FORMAT', 'Declared RTree index tables are incomplete')
            require(all(sql is None and name.startswith('sqlite_autoindex_') and table in tables for kind, name, table, sql in rows if kind == 'index'), 'FORMAT', 'Custom SQLite indexes are unsupported')
            require(all(name in triggers and (table, sql) == triggers[name] for kind, name, table, sql in rows if kind == 'trigger'), 'FORMAT', 'Unrecognized or modified GeoPackage trigger')
            require(db.execute('PRAGMA quick_check').fetchone()[0] == 'ok', 'FORMAT', 'SQLite integrity check failed')
    except sqlite3.Error:
        raise Refusal('FORMAT', 'Malformed or unsupported SQLite dataset', reason='READ_FAILED', field_role='layer') from None


def diagnose(r):
    cross = validate_request(r)
    try:
        from osgeo import gdal, ogr
        from qgis.core import QgsGeometry, Qgis, QgsSpatialIndex
    except ImportError:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configured Python requires distro QGIS and GDAL bindings') from None
    gdal.UseExceptions()
    vertices = 0
    remaining = r.get("maxFileBytes", 128 << 20)

    def load(spec, domain=False):
        nonlocal vertices, remaining
        preflight(spec['input'])
        remaining -= Path(spec['input']).stat().st_size
        require(remaining >= 0, 'LIMIT', 'Combined byte budget exceeded')
        try:
            ds = gdal.OpenEx(spec['input'], gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'], open_options=['IMMUTABLE=YES', 'LIST_ALL_TABLES=NO'])
            require(ds is not None, 'FORMAT', 'GeoPackage read failed', reason='READ_FAILED', field_role='layer')
            layer = ds.GetLayerByName(spec['layer'])
            require(layer is not None, 'LAYER', 'Requested layer is absent', reason='MISSING', field_role='layer')
            srs = layer.GetSpatialRef()
            require(srs is not None and bool(srs.ExportToWkt()), 'CRS_MISSING', 'Explicit CRS required', reason='MISSING', field_role='crs')
            require(not srs.IsCompound() and not srs.IsVertical(), 'UNSUPPORTED_CRS', 'Only horizontal CRS supported', reason='UNSUPPORTED', field_role='crs')
            require(srs.GetName() not in ('Undefined geographic SRS', 'Undefined Cartesian SRS') and not srs.IsLocal(),
                    'CRS_MISSING', 'Explicit defined horizontal CRS required', reason='MISSING', field_role='crs')
            if cross or domain:
                code = 'CRS_GEOGRAPHIC_UNSUPPORTED' if srs.IsGeographic() else 'UNSUPPORTED_CRS'
                require(bool(srs.IsProjected()), code, 'Coverage requires projected CRS and native planar units', reason='UNSUPPORTED', field_role='crs')
            kind = layer.GetGeomType()
            require(not ogr.GT_HasZ(kind) and not ogr.GT_HasM(kind), 'DIMENSION', 'Only declared XY layers supported; no dropping Z/M', field_role='geometry')
            simple_types = (ogr.wkbPoint, ogr.wkbMultiPoint, ogr.wkbLineString, ogr.wkbMultiLineString, ogr.wkbPolygon, ogr.wkbMultiPolygon)
            require(ogr.GT_Flatten(kind) != ogr.wkbGeometryCollection, 'HETEROGENEOUS_GEOMETRY', 'Geometry collections unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry')
            require(ogr.GT_Flatten(kind) in simple_types, 'UNSUPPORTED_GEOMETRY', 'Only declared linear simple feature types supported', reason='INVALID_TYPE', field_role='geometry')
            count = layer.GetFeatureCount(1)
            require(0 <= count <= r['maxFeatures'], 'LIMIT', 'Full layer exceeds feature budget')
            if domain:
                require(count == 1, 'DOMAIN', 'Initial coverage domain must contain exactly one polygon feature',
                        reason='EMPTY' if count == 0 else 'RULE_VIOLATION', field_role='layer')
            items, ids = [], set()
            for ordinal, feature in enumerate(layer, 1):
                require(len(items) < r['maxFeatures'], 'LIMIT', 'Feature budget exceeded')
                fid = str(feature.GetFID())
                require(feature.GetFID() >= 0 and fid not in ids, 'FID', 'Stable unique nonnegative source FIDs required',
                        reason='DUPLICATE' if fid in ids else 'INVALID', field_role='lineage', ordinal=ordinal)
                ids.add(fid)
                raw = feature.GetGeometryRef()
                reason, geometry, errors = None, None, []
                if raw is None:
                    reason = 'null geometry'
                else:
                    require(not raw.Is3D() and not raw.IsMeasured(), 'DIMENSION', 'Only XY geometries supported; no dropping Z/M', field_role='geometry', ordinal=ordinal)
                    flat = ogr.GT_Flatten(raw.GetGeometryType())
                    require(flat != ogr.wkbGeometryCollection, 'HETEROGENEOUS_GEOMETRY', 'Geometry collections unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry', ordinal=ordinal)
                    require(flat in simple_types, 'UNSUPPORTED_GEOMETRY', 'Only linear simple feature types supported', reason='INVALID_TYPE', field_role='geometry', ordinal=ordinal)
                    geometry = QgsGeometry()
                    geometry.fromWkb(bytes(raw.ExportToWkb()))
                    require(not geometry.isNull(), 'INVALID_GEOMETRY', 'Malformed WKB', field_role='geometry', ordinal=ordinal)
                    for point in geometry.vertices():
                        vertices += 1
                        require(vertices <= r['maxVertices'], 'LIMIT', 'Total source/domain vertex budget exceeded')
                        require(math.isfinite(point.x()) and math.isfinite(point.y()), 'INVALID_GEOMETRY', 'Nonfinite coordinates unsupported', field_role='geometry', ordinal=ordinal)
                    if geometry.isNull() or geometry.isEmpty():
                        reason = 'empty geometry'
                    else:
                        errors = geometry.validateGeometry(Qgis.GeometryValidationEngine.Geos)
                        require(not geometry.lastError(), 'KERNEL', 'GEOS validity evaluation failed')
                        require(not any('cannot be converted' in e.what().lower() or 'exception' in e.what().lower() for e in errors), 'KERNEL', 'GEOS could not assess geometry validity')
                        if errors:
                            reason = '; '.join(e.what() for e in errors)
                items.append({'fid': fid, 'geometry': geometry, 'reason': reason, 'errors': errors})
            require(len(items) == count, 'QC_FAILED', 'Full iteration count differs from declared count')
            facts = {'layer': spec['layer'], 'featureCount': count, 'crsWkt': srs.ExportToWkt(), 'crs': f'{srs.GetAuthorityName(None)}:{srs.GetAuthorityCode(None)}', 'axisOrder': 'traditional GIS x/y', 'units': srs.GetLinearUnitsName() if srs.IsProjected() else srs.GetAngularUnitsName(), 'dimension': 'XY', 'geometryType': ogr.GeometryTypeToName(layer.GetGeomType())}
            items.sort(key=lambda x: int(x['fid']))
            return items, facts, srs.Clone()
        except RuntimeError:
            raise Refusal('INVALID_LAYER', 'GDAL could not decode the complete layer', reason='READ_FAILED', field_role='layer') from None

    with gdal.quiet_errors():
        items, source, srs = load(r)
        domain_items, domain_facts, domain_srs = load(r['domain'], True) if 'domain' in r else ([], None, None)
    domain_geometry = None
    if 'domain' in r:
        require(bool(srs.IsSame(domain_srs)), 'CRS_MISMATCH', 'Source and domain CRS must be equivalent; reprojection is forbidden', reason='MISMATCH', field_role='crs')
        d = domain_items[0]
        require(d['reason'] is None and d['geometry'] is not None and d['geometry'].type() == Qgis.GeometryType.Polygon,
                'DOMAIN', 'Coverage domain must be a valid nonempty XY polygon', field_role='geometry', ordinal=1)
        domain_geometry = d['geometry']
    def polygon(g):
        return g is not None and not g.isNull() and g.type() == Qgis.GeometryType.Polygon
    if cross:
        types = {x['geometry'].type() for x in items if x['reason'] is None}
        require(len(types) <= 1, 'HETEROGENEOUS_GEOMETRY', 'Coverage source must contain polygons',
                reason='MIXED_FAMILIES', field_role='geometry')
        require(not types or types == {Qgis.GeometryType.Polygon}, 'UNSUPPORTED_GEOMETRY',
                'Coverage source must contain polygons', reason='INVALID_TYPE', field_role='geometry')
    issues, totals = [], {rule: 0 for rule in r['rules']}
    invalid = sum(x['reason'] is not None for x in items)
    states = {rule: {'state': 'complete', 'applicableFeatures': 0} for rule in r['rules']}
    if 'self_intersection' in states:
        states['self_intersection'].update(notApplicableFeatures=0, unassessedFeatures=0)

    def location(g):
        require(g is not None and not g.isNull() and not g.isEmpty(), 'QC_FAILED', 'Issue location is empty')
        p = g.pointOnSurface() if polygon(g) else g.centroid()
        require(not p.isNull(), 'QC_FAILED', 'Unable to locate issue')
        return json.loads(p.asJson(17))

    def add(rule, fids, reason, g=None, area=None, explicit=None):
        totals[rule] += 1
        if len(issues) < r['maxIssues']:
            issue = {'issueId': f'{rule}:{":".join(fids)}:{totals[rule]}', 'ruleId': rule, 'ruleSetVersion': 'topology-v1', 'severity': 'error', 'featureFids': fids, 'location': explicit if explicit is not None else location(g) if g is not None else None, 'locationStatus': 'unavailable' if g is None and explicit is None else 'source_crs', 'reason': reason}
            if area is not None:
                require(math.isfinite(area) and area > 0, 'QC_FAILED', 'Nonfinite issue area')
                issue['area'] = area
                issue['areaUnit'] = source['units'] + '^2'
            issues.append(issue)

    for x in items:
        g = x['geometry']
        if 'geometry_validity' in states:
            states['geometry_validity']['applicableFeatures'] += 1
            if x['reason']:
                loc = next(({'type': 'Point', 'coordinates': [e.where().x(), e.where().y()]} for e in x['errors'] if e.hasWhere()), None)
                add('geometry_validity', [x['fid']], x['reason'], explicit=loc)
        if 'self_intersection' in states:
            state = states['self_intersection']
            self_errors = [e for e in x['errors'] if 'self-intersection' in e.what().lower()]
            if x['reason'] and not self_errors:
                state['unassessedFeatures'] += 1
                state['state'] = 'blocked_unassessed_features'
            elif not polygon(g):
                state['notApplicableFeatures'] += 1
            else:
                state['applicableFeatures'] += 1
                for e in self_errors:
                    add('self_intersection', [x['fid']], e.what(), explicit={'type': 'Point', 'coordinates': [e.where().x(), e.where().y()]} if e.hasWhere() else None)
    pairs = 0
    if cross and invalid:
        for rule in RULES[2:]:
            if rule in states:
                states[rule] = {'state': 'blocked_invalid_features', 'applicableFeatures': len(items)}
    elif cross:
        for x in items:
            covered = domain_geometry.contains(x['geometry'])
            require(not domain_geometry.lastError(), 'KERNEL', 'GEOS domain containment failed')
            require(covered, 'DOMAIN', 'Every source polygon must be covered by the domain, including its boundary', field_role='geometry')
        if 'must_not_overlap' in states:
            index = QgsSpatialIndex()
            for i, item in enumerate(items):
                require(index.addFeature(i, item['geometry'].boundingBox()), 'KERNEL', 'Index insertion failed')
            for i, a in enumerate(items):
                # One index entry per feature. Sort by stable FID rank for deterministic issue sampling.
                matches = sorted(j for j in index.intersects(a['geometry'].boundingBox()) if j > i)
                require(pairs + len(matches) <= r['maxPairs'], 'LIMIT', 'Indexed candidate pair budget exceeded')
                for j in matches:
                    b = items[j]
                    pairs += 1
                    intersection = a['geometry'].intersection(b['geometry'])
                    require(not intersection.lastError(), 'KERNEL', 'GEOS intersection failed')
                    area = intersection.area()
                    require(math.isfinite(area), 'KERNEL', 'Nonfinite intersection area')
                    require(not intersection.isNull(), 'KERNEL', 'GEOS intersection returned no geometry')
                    if area > 0:
                        add('must_not_overlap', [a['fid'], b['fid']], 'Positive-area polygon intersection within explicit coverage domain', intersection, area)
            states['must_not_overlap']['applicableFeatures'] = len(items)
        if 'must_not_have_gaps' in states:
            # Merge spatial batches without clipping, then dissolve every batch seam before testing the domain.
            parts = sorted((x['geometry'] for x in items), key=lambda g: (
                g.boundingBox().yMinimum(), g.boundingBox().xMinimum()))
            while len(parts) > 1:
                merged = []
                for start in range(0, len(parts), 512):
                    part = QgsGeometry.unaryUnion(parts[start:start + 512])
                    require(not part.isNull() and not part.lastError() and not part.isEmpty(), 'KERNEL', 'GEOS union failed')
                    require(part.constGet().nCoordinates() <= r['maxVertices'], 'LIMIT', 'Union vertex budget exceeded')
                    merged.append(part)
                parts = merged
            union = parts[0] if parts else None
            gap = domain_geometry.difference(union) if union is not None else QgsGeometry(domain_geometry)
            require(not gap.isNull() and not gap.lastError() and math.isfinite(gap.area()), 'KERNEL', 'GEOS gap computation failed')
            if gap.area() > 0:
                parts = gap.asGeometryCollection() if gap.isMultipart() else [gap]
                for part in parts:
                    area = part.area()
                    require(not part.isNull() and not part.lastError() and math.isfinite(area), 'KERNEL', 'GEOS gap component failed')
                    if area > 0:
                        add('must_not_have_gaps', [], 'Uncovered area inside explicit domain', part, area)
            states['must_not_have_gaps']['applicableFeatures'] = len(items)
    complete = all(x['state'] == 'complete' for x in states.values())
    total = sum(totals.values())
    truncated = total > len(issues)
    return {'success': True, 'tool': 'vector.topology.validate', 'ruleSetVersion': 'topology-v1', 'validationStatus': 'incomplete' if not complete or truncated else 'failed' if total else 'passed', 'input': source, 'domain': domain_facts, 'rules': states, 'execution': {'scanComplete': complete and not truncated, 'featureScanComplete': True, 'checkedFeatures': len(items), 'domainFeatures': len(domain_items), 'checkedPairs': pairs, 'pairScanStatus': 'blocked_invalid_features' if cross and invalid else 'complete' if 'must_not_overlap' in states else 'not_requested', 'checkedVertices': vertices}, 'issues': issues, 'summary': {'issueTotal': total, 'returned': len(issues), 'truncated': truncated, 'byRule': totals, 'invalidFeatures': invalid}, 'engine': {'qgis': Qgis.QGIS_VERSION, 'gdal': gdal.VersionInfo('RELEASE_NAME'), 'geos': '.'.join(str(f()) for f in (ogr.GetGEOSVersionMajor, ogr.GetGEOSVersionMinor, ogr.GetGEOSVersionMicro)), 'backend': 'PyQGIS GEOS; OGR immutable GPKG reader', 'helperSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}, 'policy': {'dimension': 'XY only', 'tolerance': 0, 'snapping': False, 'reprojection': False, 'area': 'planar native CRS units squared', 'selfIntersection': 'GEOS polygon/ring validity self-intersection errors only; non-simple lines are not polygon-invalid', 'fidScope': 'FID is stable only for the recorded input hash'}, 'qc': {'fullReadCountMatches': True, 'science': 'known-answer fixture evidence only; dataset applicability unverified'}, 'limitations': ['No repair or output layer', 'No scientific certification', 'No independent runtime engine comparison; OGR QC shares GEOS', 'Null/empty locations unavailable; missing XY is never invented']}


def main():
    try:
        text = sys.stdin.read(16385)
        require(len(text) <= 16384, 'LIMIT', 'Request exceeds byte budget')
        request = json.loads(text)
        result = diagnose(request)
        payload = json.dumps(result, allow_nan=False, separators=(',', ':'))
        require(len(payload) + 1 <= request.get('maxOutputBytes', 128 << 20), 'LIMIT', 'Report exceeds output budget', phase='export')
        print(payload)
        return 0
    except Refusal as e:
        print(json.dumps({'error': e.diagnostic}))
    except json.JSONDecodeError:
        print(json.dumps({'error': {'code': 'INVALID_INPUT', 'phase': 'input', 'reason': 'INVALID'}}))
    except Exception:
        print(json.dumps({'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}))
    return 1


if __name__ == '__main__':
    sys.exit(main())
