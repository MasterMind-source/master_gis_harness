"""Select vector columns and geometry from versioned GeoParquet metadata."""
import json
from math import isfinite
from pathlib import Path

from scientific_source import DecodeFailure, budget, require, supported


def geometry_fields(file):
    metadata = file.schema_arrow.metadata or {}
    require(b'geo' in metadata, 'Parquet has no GeoParquet geo metadata')
    budget(len(metadata[b'geo']) <= 2**20, 'GeoParquet metadata exceeds its byte limit')
    geo = json.loads(metadata[b'geo'])
    require(isinstance(geo, dict) and geo.get('version') in ('1.0.0', '1.1.0'),
            'GeoParquet requires geo schema version 1.0.0 or 1.1.0')
    columns = geo.get('columns')
    require(isinstance(columns, dict) and columns and isinstance(geo.get('primary_column'), str)
            and geo['primary_column'] in columns and columns.keys() <= set(file.schema_arrow.names),
            'Invalid GeoParquet primary or geometry columns')
    budget(len(file.schema_arrow) <= 512, 'GeoParquet has too many columns for the metadata receipt')
    require(len(set(file.schema_arrow.names)) == len(file.schema_arrow.names), 'Parquet column names must be unique')
    for value in columns.values():
        require(isinstance(value, dict) and isinstance(value.get('encoding'), str)
                and isinstance(value.get('geometry_types'), list)
                and all(isinstance(name, str) for name in value['geometry_types']), 'Invalid GeoParquet geometry declaration')
        bbox = value.get('bbox')
        require(bbox is None or isinstance(bbox, list) and len(bbox) in (4, 6)
                and all(type(coord) in (int, float) and isfinite(coord) for coord in bbox),
                'Invalid GeoParquet geometry bbox')
    return geo, columns


def geometry_array(array, encoding):
    import pyarrow as pa
    import shapely

    if encoding == 'WKB':
        require(pa.types.is_binary(array.type) or pa.types.is_large_binary(array.type),
                'GeoParquet WKB must be stored as binary')
        return shapely.from_wkb(array.to_numpy(zero_copy_only=False))
    supported(encoding in ('point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon'),
              'Unsupported GeoParquet geometry encoding')
    from geopandas.io._geoarrow import construct_shapely_array

    return construct_shapely_array(array.combine_chunks(), 'geoarrow.' + encoding)


def vector_conversion(path, table, geometry, shapes, dest, kind):
    """Verify GDAL's vector exports preserve feature count, geometry, CRS and attribute values."""
    import pyogrio
    import shapely
    from pyproj import CRS

    if kind == 'geopackage':
        options = dict(driver='GPKG', layer='decoded')
        names = set(table.column_names)
        fid = 'fid'
        while fid in names:
            fid = '_' + fid
        options['layer_options'] = {'FID': fid, 'GEOMETRY_NAME': geometry}
    else:
        options = dict(driver='GeoJSON', layer_options={'RFC7946': 'YES', 'COORDINATE_PRECISION': '15'})
    pyogrio.write_arrow(table, path, geometry_name=geometry, geometry_type='Unknown', crs=dest.to_wkt(), **options)
    meta, actual = pyogrio.read_arrow(path)
    column = meta['geometry_name'] or 'wkb_geometry'
    require(actual.num_rows == table.num_rows and meta['crs'] is not None
            and dest.equals(CRS.from_user_input(meta['crs']), ignore_axis_order=True),
            'Vector readback row count or CRS differs', 'OUTPUT_QC_FAILED')
    if len(shapes):
        decoded = shapely.from_wkb(actual[column].to_numpy(zero_copy_only=False))
        require(all(a is None and b is None or a is not None and b is not None
                    and (shapely.equals_identical(a, b) if kind == 'geopackage'
                         else shapely.equals_exact(shapely.normalize(a), shapely.normalize(b), 1e-12))
                    for a, b in zip(shapes, decoded)),
                'Vector readback geometry differs', 'OUTPUT_QC_FAILED')
        require(set(actual.column_names) - {column} == set(table.column_names) - {geometry}
                and all(table[name].equals(actual[name].cast(table[name].type))
                        for name in table.column_names if name != geometry),
                'Vector readback attributes differ', 'OUTPUT_QC_FAILED')
    return [name for name in table.column_names if name != geometry] + [geometry if kind == 'geopackage' else 'geometry']


def decode_geoparquet(request, output, product, crs_text):
    """Read bounded GeoParquet, filter in source coordinates and verify the selected export."""
    import geopandas as gp
    import numpy as np
    import pyarrow as pa
    import pyarrow.parquet as pq
    import shapely
    from pyproj import CRS

    selectors = request['selectors']
    require(not any(key in selectors for key in ('time_slice', 'level', 'qa_mask', 'target_grid')),
            'GeoParquet uses geometry, columns, bbox and CRS selectors', 'INVALID_FORMAT_REQUEST')
    maximum = selectors['max_decompressed_bytes']
    out_kind = selectors.get('output_format', 'geoparquet')
    path = Path(request['path'])
    with path.open('rb') as stream:
        stream.seek(-8, 2)
        footer = stream.read(8)
    require(footer[4:] == b'PAR1', 'Invalid Parquet footer')
    footer_bytes = int.from_bytes(footer[:4], 'little')
    require(0 < footer_bytes <= path.stat().st_size - 12, 'Invalid Parquet footer length')
    budget(footer_bytes <= maximum, 'Parquet footer exceeds the decoded byte limit')
    with pq.ParquetFile(path, thrift_string_size_limit=maximum, thrift_container_size_limit=maximum) as file:
        geo, geometry_columns = geometry_fields(file)
        geometry = selectors.get('variable')
        if geometry not in geometry_columns:
            if geometry is not None or len(geometry_columns) != 1:
                raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {
                    'reason': 'Select one geometry column by exact name.',
                    'primary_column': geo['primary_column'], 'geometry_columns': list(geometry_columns),
                }, ['variable'])
            geometry = next(iter(geometry_columns))
        available = [name for name in file.schema_arrow.names if name not in geometry_columns]
        columns = selectors.get('columns', available)
        require(all(name == geometry or name in available for name in columns),
                'Select existing attribute columns and one geometry column', 'INVALID_FORMAT_REQUEST')
        columns = [name for name in columns if name != geometry] + [geometry]
        metadata = geometry_columns[geometry]
        # GeoParquet uses CRS84 for an omitted crs. Explicit null means unknown.
        encoded_crs = metadata.get('crs', 'OGC:CRS84')
        requested = selectors.get('crs')
        source = CRS.from_user_input(encoded_crs) if encoded_crs is not None else (CRS.from_user_input(requested) if requested else None)
        dest = CRS.from_user_input(requested) if requested else source
        if out_kind == 'geojson':
            wgs84 = CRS.from_epsg(4326)
            require(requested is None or dest.equals(wgs84, ignore_axis_order=True),
                    'GeoJSON requires WGS 84 longitude/latitude', 'INVALID_FORMAT_REQUEST')
            dest = wgs84
        if source is None and out_kind != 'geoparquet':
            raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': 'Supply the source CRS for this vector conversion.'}, ['crs'])
        bbox = selectors.get('bbox')
        row_count = file.metadata.num_rows
        budget(file.num_row_groups <= selectors['max_chunks'], 'GeoParquet row-group limit exceeded')
        budget(row_count * 8 <= maximum, 'GeoParquet feature indexes exceed the decoded byte limit')
        source_columns = file.schema_arrow.names
        decoded = 0
        for i in range(file.num_row_groups):
            group = file.metadata.row_group(i)
            # Nested Arrow field paths use dots. Counting all matches is conservative for names with literal dots.
            for j in range(group.num_columns):
                column = group.column(j)
                if any(column.path_in_schema == name or column.path_in_schema.startswith(name + '.') for name in columns):
                    require(column.file_path in ('', None), 'External Parquet column chunks are unsupported')
                    require(column.total_uncompressed_size >= 0, 'Invalid Parquet column size')
                    decoded += column.total_uncompressed_size
        budget(decoded <= maximum, 'Selected GeoParquet columns exceed the decoded byte limit')
        table = file.read(columns=columns, use_threads=False).select(columns).replace_schema_metadata()
        budget(table.nbytes <= maximum, 'Selected Arrow buffers exceed the decoded byte limit')
        shapes = geometry_array(table[geometry], metadata['encoding'])
        if bbox is not None:
            keep = shapely.intersects(shapes, shapely.box(*bbox))
            table = table.filter(pa.array(keep))
            shapes = shapes[keep]
        if source is not None and not source.equals(dest, ignore_axis_order=True):
            shapes = gp.GeoSeries(shapes, crs=source).to_crs(dest).to_numpy()
        coordinates = shapely.get_coordinates(shapes)
        require(np.isfinite(coordinates).all(), 'GeoParquet contains nonfinite XY coordinates')
        bounds = None
        if len(coordinates):
            low, high = coordinates.min(axis=0), coordinates.max(axis=0)
            bounds = [*low.tolist(), *high.tolist()]
        types = sorted({shape.geom_type + (' ZM' if shape.has_z and shape.has_m else ' Z' if shape.has_z
                          else ' M' if shape.has_m else '') for shape in shapes if shape is not None})
        wkb = pa.array(shapely.to_wkb(shapes, byte_order=1, flavor='iso'), type=pa.binary())
        field = pa.field(geometry, pa.binary())
        table = table.set_column(table.schema.get_field_index(geometry), field, wkb)
        budget(table.nbytes <= maximum, 'Selected geometries exceed the decoded byte limit')

    artifact = output / product
    output_geo = {'version': '1.1.0', 'primary_column': geometry, 'columns': {geometry: {
        'encoding': 'WKB', 'geometry_types': types, 'crs': dest.to_json_dict() if dest else None,
        **({'bbox': bounds} if bounds is not None else {}),
    }}}
    if out_kind == 'geoparquet':
        table = table.replace_schema_metadata({b'geo': json.dumps(output_geo, allow_nan=False).encode()})
        pq.write_table(table, artifact, compression='zstd', row_group_size=65_536)
        with pq.ParquetFile(artifact) as check:
            require(check.metadata.num_rows == table.num_rows and check.schema_arrow.equals(table.schema, check_metadata=True)
                    and check.read(columns=[geometry], use_threads=False)[geometry].equals(table[geometry]),
                    'GeoParquet readback metadata or geometry differs', 'OUTPUT_QC_FAILED')
        output_columns = columns
    else:
        output_columns = vector_conversion(artifact, table, geometry, shapes, dest, out_kind)
    return dict(artifact_kind=out_kind, shape=[table.num_rows], band_count=0, geotransform=None, dtype='vector',
                bounds=bounds, nodata=None, crs=crs_text(dest), row_count=table.num_rows,
                geometry_column=geometry if out_kind != 'geojson' else 'geometry',
                columns=output_columns, geometry_types=types,
                source_metadata=dict(input_path=request['input_path'], source_crs=crs_text(source),
                                     source_row_count=row_count, bbox=bbox, geometry_column=geometry,
                                     geo=dict(version=geo['version'], primary_column=geo['primary_column'],
                                              columns={name: {key: spec[key] for key in ('encoding', 'geometry_types', 'bbox', 'crs')
                                                              if key in spec} for name, spec in geometry_columns.items()}),
                                     source_columns=source_columns))
