"""Select, mask and materialize local scientific arrays in the offline OCI worker."""
from dataclasses import dataclass
from datetime import timedelta
from math import prod
from pathlib import Path, PurePosixPath
import json
import os
import re
import struct
import sys
import zlib

# The sandbox launches this file through runpy with isolated imports.
sys.path.insert(0, str(Path(__file__).parent))
if (Path(__file__).parent / 'raster_mask_runtime.py').exists():
    from raster_mask_runtime import QARule, Refusal, apply_valid_mask, build_valid_mask
else:
    from runtime import QARule, Refusal, apply_valid_mask, build_valid_mask
from scientific_source import DecodeFailure, atom, budget, open_dataset, require, supported

import numpy as np


MAX_BANDS = 512
LONGITUDE_UNITS = ('degrees_east', 'degree_east', 'degrees_e', 'degree_e', 'degreese', 'degreee')
LATITUDE_UNITS = ('degrees_north', 'degree_north', 'degrees_n', 'degree_n', 'degreesn', 'degreen')
ANGULAR_UNITS = dict.fromkeys((*LONGITUDE_UNITS, *LATITUDE_UNITS, 'degree', 'degrees', 'deg', '°'), np.pi / 180)
ANGULAR_UNITS.update(dict.fromkeys(('rad', 'radian', 'radians'), 1.0))
LINEAR_UNITS = {
    **dict.fromkeys(('m', 'meter', 'meters', 'metre', 'metres'), 1.0),
    **dict.fromkeys(('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'), 1000.0),
    **dict.fromkeys(('cm', 'centimeter', 'centimeters', 'centimetre', 'centimetres'), 0.01),
    **dict.fromkeys(('mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres'), 0.001),
    **dict.fromkeys(('ft', 'foot', 'feet', 'international_foot'), 0.3048),
    **dict.fromkeys(('us_survey_ft', 'us_survey_foot', 'us_survey_feet', 'us_ft', 'ft_us'), 1200 / 3937),
}
ROLE_NAMES = {
    'T': {'time', 't'},
    'Z': {'z', 'lev', 'level', 'levels', 'depth', 'height', 'altitude', 'pressure', 'plev', 'band', 'bands',
          'air_pressure', 'model_level_number'},
    'X': {'x', 'lon', 'longitude', 'easting', 'projection_x_coordinate', 'grid_longitude'},
    'Y': {'y', 'lat', 'latitude', 'northing', 'projection_y_coordinate', 'grid_latitude'},
}
ISO_TIME = re.compile(
    r'(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6})0*)?)?(Z|[+-]\d{2}:\d{2}))?'
)


def basename(name):
    return PurePosixPath(name).name.lower() if name else ''


def numeric(var):
    return var.dtype.kind in 'biuf' and var.dtype.itemsize <= 8 and all(var.shape)


def attributes_candidates(dataset, var):
    coords = []
    for name, size in zip(var.dimensions, var.shape):
        axis = dataset.lookup(var.name, name)
        coords.append({'name': name, 'size': size, 'coordinate': axis.name if axis else None,
                       'units': str(axis.attrs.get('units', ''))[:128] if axis else None})
    return {'name': var.name, 'dims': coords, 'shape': var.shape, 'dtype': var.dtype.name}


def refuse(field, reason, **candidates):
    raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': reason, **candidates}, [field])


def referenced(dataset, var, key):
    names = var.attrs.get(key, '')
    if not isinstance(names, str):
        return []
    return [coord for name in names.split() if (coord := dataset.lookup(var.name, name)) is not None]


def coordinates(dataset, var):
    by_name = {coord.name: coord for coord in referenced(dataset, var, 'coordinates')}
    for name, length in zip(var.dimensions, var.shape):
        coord = dataset.lookup(var.name, name)
        if coord is not None and coord.shape == (length,):
            by_name[coord.name] = coord
    return list(by_name.values())


def choose_variable(dataset, name):
    variables = [dataset.variables[key] for key in sorted(dataset.variables)]
    ignored = set()
    for var in variables:
        ignored.update(coord.name for coord in coordinates(dataset, var))
        for key in ('bounds', 'grid_mapping', 'ancillary_variables'):
            ignored.update(other.name for other in referenced(dataset, var, key))
        if 'flag_masks' in var.attrs or 'flag_values' in var.attrs:
            ignored.add(var.name)
    candidates = [var for var in variables if numeric(var) and var.name not in ignored]
    if name is not None:
        chosen = dataset.variables.get(name.removeprefix('/'))
        if chosen is not None:
            supported(numeric(chosen), 'Selected variable must be a nonempty fixed-width numeric array')
            return chosen
    elif len(candidates) == 1:
        return candidates[0]
    elif not candidates:
        supported(False, 'No fixed-width numeric data variables found')
    refuse('variable', 'Choose one exact variable name', variables=[
        attributes_candidates(dataset, var) for var in candidates[:24]], variable_count=len(candidates))


def role(name, meta):
    declared = meta.get('axis')
    if isinstance(declared, str) and declared.upper() in ROLE_NAMES:
        return declared.upper()
    units = str(meta.get('units', '')).lower()
    if ' since ' in units:
        return 'T'
    if units in LONGITUDE_UNITS:
        return 'X'
    if units in LATITUDE_UNITS:
        return 'Y'
    if meta.get('positive') in ('up', 'down'):
        return 'Z'
    standard = meta.get('standard_name', '')
    return next((axis for axis, names in ROLE_NAMES.items() if standard in names or basename(name) in names), None)


def dimension(dataset, var, dim):
    if dim is None:
        return None
    coord = dataset.lookup(var.name, dim)
    return '/' + coord.name if coord else dim


def coordinate_axis(dataset, var, coord):
    if len(coord.shape) != 1:
        return None
    name = dimension(dataset, coord, coord.dimensions[0])
    matches = [i for i, (dim, size) in enumerate(zip(var.dimensions, var.shape))
               if size == coord.shape[0] and (dataset.lookup(var.name, dim) is coord
                                             or name is not None and name == dimension(dataset, var, dim))]
    return matches[0] if len(matches) == 1 else None


def find_axes(dataset, var):
    axes = {}
    for i, name in enumerate(var.dimensions):
        axis = role(name, {})
        if axis:
            axes.setdefault(axis, {})[i] = None
    for coord in sorted(coordinates(dataset, var), key=lambda item: item.name):
        axis = role(coord.name, coord.attrs)
        i = coordinate_axis(dataset, var, coord)
        if axis is None or i is None:
            continue
        options = axes.setdefault(axis, {})
        other = options.get(i)
        if other is not None and other is not coord:
            refuse({'T': 'time_slice', 'Z': 'level'}.get(axis, 'variable'),
                   'Competing coordinates for one axis', coordinates=sorted([other.name, coord.name]))
        for key, dims_by_role in axes.items():
            if key != axis and dims_by_role.get(i, False) is None:
                del dims_by_role[i]
        options[i] = coord
    for axis, options in axes.items():
        if len(options) > 1:
            refuse({'T': 'time_slice', 'Z': 'level'}.get(axis, 'variable'), 'Multiple axes have the same role',
                   dims=[var.dimensions[i] for i in sorted(options)])
    return {axis: next(iter(options.items())) for axis, options in axes.items() if options}


def scalar(meta, name):
    value = meta.get(name)
    require(value is None or type(value) in (int, float), 'Expected a numeric scalar for ' + name)
    return value


def validity(var, raw, override=None):
    meta = var.attrs
    override = {} if override is None else override
    missing = meta.get('missing_value', [])
    missing = missing if isinstance(missing, list) else [missing]
    fill = override.get('nodata', meta.get('_FillValue', var.default_nodata))
    limits = override.get('valid_range', meta.get('valid_range', [meta.get('valid_min'), meta.get('valid_max')]))
    require(isinstance(limits, list) and len(limits) == 2
            and all(item is None or type(item) in (int, float) for item in limits)
            and all(item is None or type(item) in (int, float) for item in [fill, *missing]),
            'Invalid NoData or valid-range metadata')
    unsigned = raw.dtype.kind == 'u' and var.dtype.kind == 'i'
    if unsigned:
        def as_unsigned(value):
            if value is not None and np.isfinite(value) and int(value) == value and value < 0:
                return int(value) % (1 << (8 * raw.dtype.itemsize))
            return value

        fill = as_unsigned(fill)
        missing = [as_unsigned(value) for value in missing]
        limits = [as_unsigned(value) for value in limits]
    if fill is None and missing:
        fill = missing[0]
    valid = build_valid_mask(raw, nodata=fill, valid_range=tuple(limits))
    for value in missing:
        valid &= build_valid_mask(raw, nodata=value)
    return valid, fill


def raw_values(var, key):
    raw = np.asarray(var.read(tuple(key)))
    if raw.dtype.kind == 'i' and str(var.attrs.get('_Unsigned', '')).lower() == 'true':
        return raw, raw.view(np.dtype(f'u{raw.dtype.itemsize}').newbyteorder(raw.dtype.byteorder))
    return raw, raw


def unpack(var, raw):
    scale = scalar(var.attrs, 'scale_factor')
    offset = scalar(var.attrs, 'add_offset')
    if scale is None and offset is None:
        return raw
    require((scale is None or np.isfinite(scale)) and (offset is None or np.isfinite(offset)),
            'Invalid scale factor or offset')
    with np.errstate(over='ignore', invalid='ignore'):
        return raw.astype('float64') * (1 if scale is None else scale) + (0 if offset is None else offset)


def axis_values(coord, max_bytes, index=None):
    supported(numeric(coord), 'Coordinates must use fixed-width numeric samples')
    count = prod(coord.shape) if index is None else 1
    budget(count * max(8, coord.dtype.itemsize) <= max_bytes, 'Coordinate array exceeds decode budget')
    key = [slice(None)] * len(coord.shape) if index is None else [index]
    _, packed = raw_values(coord, key)
    valid, _ = validity(coord, packed)
    values = unpack(coord, packed)
    require(valid.all() and np.isfinite(values).all(), 'Coordinate contains missing or non-finite values')
    return values


def time_number(text, units, calendar):
    import cftime

    match = ISO_TIME.fullmatch(text)
    if match is None:
        raise DecodeFailure('INVALID_FORMAT_REQUEST', {'reason': 'Expected an ISO date or zoned timestamp'}, ['time_slice'])
    y, m, d, hour, minute, second, micro, zone = match.groups()
    try:
        date = cftime.datetime(int(y), int(m), int(d), int(hour or '0'), int(minute or '0'), int(second or '0'),
                               int((micro or '').ljust(6, '0')), calendar=calendar)
        if zone and zone != 'Z':
            hours, minutes = map(int, zone[1:].split(':'))
            require(hours <= 23 and minutes <= 59, 'Invalid ISO time offset', 'INVALID_FORMAT_REQUEST')
            date -= timedelta(minutes=(60 * hours + minutes) * (1 if zone[0] == '+' else -1))
        last = date + timedelta(days=1) if hour is None else date
        return cftime.date2num([date, last], units, calendar=calendar), hour is None
    except (ValueError, OverflowError) as error:
        raise DecodeFailure('INVALID_FORMAT_REQUEST', {'reason': 'Time does not fit the source CF calendar'}, ['time_slice']) from error


def select_axis(var, axes, axis, requested, max_bytes):
    field = 'time_slice' if axis == 'T' else 'level'
    if axis not in axes:
        if requested not in (None, 'none'):
            refuse(field, 'Dataset has no matching axis', dims=list(var.dimensions), coords=[])
        return None, [None], None, None
    index, coord = axes[axis]
    size = var.shape[index]
    values = None
    units = coord.attrs.get('units') if coord else None
    cf = axis == 'T' and isinstance(units, str) and ' since ' in units.lower()
    calendar = str(coord.attrs.get('calendar', 'standard')).lower() if cf else None

    def coordinate(i):
        if coord is None:
            return None
        value = axis_values(coord, max_bytes, i).item() if values is None else values[i].item()
        if cf:
            import cftime

            return cftime.num2date(value, units, calendar=calendar).isoformat()
        return value

    def unresolved(reason):
        refuse(field, reason, dims=[var.dimensions[index]], size=size,
               coordinate=coord.name if coord else None, units=units, calendar=calendar,
               coords=[{'index': i, 'value': coordinate(i)} for i in range(min(12, size))])

    if requested == 'none' or (requested is None and size != 1):
        unresolved('Explicit selection is required for this axis')
    if requested is None:
        indices = [0]
    elif isinstance(requested, dict) and 'index' in requested:
        indices = [requested['index']]
    elif axis == 'T' and type(requested) is int:
        indices = [requested]
    elif axis == 'T' and isinstance(requested, dict) and type(requested['start']) is int:
        budget(requested['end'] - requested['start'] + 1 <= MAX_BANDS, 'Too many selected time indices')
        indices = list(range(requested['start'], requested['end'] + 1))
    else:
        if coord is None or (axis == 'T' and not cf):
            unresolved('Coordinate selection requires source coordinates. Use an explicit index.')
        values = axis_values(coord, max_bytes)
        if axis == 'Z':
            matched = values == requested
        elif isinstance(requested, dict):
            (lo, _), _ = time_number(requested['start'], units, calendar)
            (_, hi), date_only = time_number(requested['end'], units, calendar)
            matched = (values >= lo) & ((values < hi) if date_only else (values <= hi))
        else:
            (lo, hi), date_only = time_number(requested, units, calendar)
            matched = ((values >= lo) & (values < hi)) if date_only else (values == lo)
        count = np.count_nonzero(matched)
        if not isinstance(requested, dict) and count != 1:
            unresolved('Coordinate matched zero or multiple entries. Choose an exact index.')
        budget(count <= MAX_BANDS, 'Too many selected time coordinates')
        indices = np.flatnonzero(matched).tolist()
    if not indices or any(i < 0 or i >= size for i in indices):
        unresolved('Selection is outside the available axis')
    return index, indices, [{'index': i, 'value': coordinate(i)} for i in indices], calendar


def source_crs(dataset, var, meta, xcoord, ycoord):
    from pyproj import CRS

    mapping = referenced(dataset, var, 'grid_mapping')
    if var.attrs.get('grid_mapping') and len(mapping) != 1:
        refuse('crs', 'The CF grid mapping must resolve to one variable')
    cf = mapping[0].attrs if mapping else {}
    for fields in (cf, meta):
        for key in ('crs_wkt', 'spatial_ref', 'crs', 'epsg_code'):
            spec = fields.get(key)
            if spec:
                if key == 'epsg_code' and (isinstance(spec, int) or str(spec).isdigit()):
                    spec = 'EPSG:' + str(spec)
                return CRS.from_user_input(spec)
        if 'grid_mapping_name' in fields:
            return CRS.from_cf(fields)
    if xcoord and ycoord:
        longitude = basename(xcoord.name) in ('lon', 'longitude') or xcoord.attrs.get('standard_name') == 'longitude'
        latitude = basename(ycoord.name) in ('lat', 'latitude') or ycoord.attrs.get('standard_name') == 'latitude'
        if (longitude and latitude) or ('degree' in str(xcoord.attrs.get('units', ''))
                                       and 'degree' in str(ycoord.attrs.get('units', ''))):
            return CRS.from_epsg(4326)
    return None


def crs_text(crs):
    if crs is None:
        return None
    authority = crs.to_authority()
    return ':'.join(authority) if authority else crs.to_wkt()


def spatial_values(coord, max_bytes, crs, axis):
    """Convert unpacked coordinate samples to source CRS units before alignment or reprojection."""
    values = axis_values(coord, max_bytes).astype('float64')
    units = str(coord.attrs.get('units', '')).strip().lower().replace(' ', '_').replace('-', '_')
    if not units:
        return values
    supported(crs.is_projected or crs.is_geographic, 'Spatial units require a projected or geographic CRS')
    factors = LINEAR_UNITS if crs.is_projected else ANGULAR_UNITS
    supported(units in factors, f'Unsupported or incompatible {axis} coordinate units for the source CRS')
    axes = crs.axis_info[:2]
    supported(len(axes) == 2, 'Source CRS needs two horizontal axes')
    # Geographic CRSs can list latitude first. Polar grids may have two south-facing axes.
    directions = ('east', 'west') if axis == 'X' else ('north', 'south')
    target = next((a for a in axes if a.direction in directions), axes[0 if axis == 'X' else 1])
    factor = target.unit_conversion_factor
    supported(factor is not None and np.isfinite(factor) and factor > 0, 'Unknown source CRS axis unit')
    with np.errstate(over='ignore', invalid='ignore'):
        values *= factors[units] / factor
    require(np.isfinite(values).all(), 'Coordinate unit conversion produced non-finite values')
    return values


def regular_axis(coord, size, max_bytes, axis, crs, *, extent_only=False):
    if extent_only:
        if coord is None or size * max(8, coord.dtype.itemsize) > max_bytes:
            return 'unknown'
        values = spatial_values(coord, max_bytes, crs, axis)
        return [float(values.min()), float(values.max())]
    if coord is None or size < 2:
        refuse('target_grid', 'Grid needs a geotransform or at least two centers per axis',
               coordinate=coord.name if coord else None, size=size)
    values = spatial_values(coord, max_bytes, crs, axis)
    step = (values[-1] - values[0]) / (size - 1)
    if not np.isfinite(step) or step == 0 or not np.allclose(np.diff(values), step, rtol=1e-5, atol=0):
        refuse('target_grid', 'Spatial centers are not evenly spaced', coordinate=coord.name)
    reverse = bool((step > 0) != (axis == 'X'))
    return (values[-1], -step, reverse) if reverse else (values[0], step, reverse)


def affine_from(meta):
    from affine import Affine

    transform = meta.get('GeoTransform', meta.get('geotransform'))
    if transform is None:
        return None
    if isinstance(transform, str):
        transform = transform.replace(',', ' ').split()
    require(isinstance(transform, list) and len(transform) == 6, 'Expected six GDAL geotransform coefficients')
    coefficients = [float(value) for value in transform]
    result = Affine.from_gdal(*coefficients)
    require(all(np.isfinite(coefficients)) and np.isfinite(result.determinant) and result.determinant != 0,
            'Invalid geotransform')
    return result


@dataclass
class Layout:
    """Selected spatial axes, fixed nonspatial indices and output CRS."""

    spatial: list
    fixed: dict
    transform: object
    flip_x: bool
    flip_y: bool
    xcoord: object
    ycoord: object
    source_crs: object
    crs: object
    target: object
    points: bool


def layout(dataset, var, axes, fixed, selectors):
    from affine import Affine
    from pyproj import CRS

    remaining = [i for i in range(len(var.shape)) if i not in fixed]
    xi, xc = axes.get('X', (None, None))
    yi, yc = axes.get('Y', (None, None))
    meta = dataset.attributes(var)
    mapping = referenced(dataset, var, 'grid_mapping')
    transform = affine_from({**meta, **mapping[0].attrs} if len(mapping) == 1 else meta)
    if transform and len(remaining) >= 2:
        if xi is None and yi is None:
            yi, xi = remaining[-2:]
        elif xi is None or yi is None:
            guesses = [i for i in remaining if i not in (xi, yi)]
            if len(guesses) == 1:
                if xi is None:
                    xi = guesses[0]
                else:
                    yi = guesses[0]
    grid = xi in remaining and yi in remaining and xi != yi
    points = xi in remaining and xi == yi and xc is not None and yc is not None
    spatial = [yi, xi] if grid else ([xi] if points else [i for i in remaining if var.shape[i] != 1])
    if not grid and not points and len(spatial) == 0 and remaining:
        spatial = [remaining[-1]]
    fixed.update({i: 0 for i in remaining if i not in spatial and var.shape[i] == 1})
    if len(spatial) > (2 if grid else 1) or any(i not in fixed and i not in spatial for i in remaining):
        refuse('variable', 'Choose a variable with identifiable spatial axes and resolve its extra dimensions',
               **attributes_candidates(dataset, var))
    native_crs = source_crs(dataset, var, meta, xc, yc)
    requested = CRS.from_user_input(selectors['crs']) if 'crs' in selectors else None
    native_crs = native_crs or requested
    dest_crs = requested or native_crs
    target = selectors.get('target_grid')
    target = target if isinstance(target, dict) else None
    flip_x = flip_y = False
    if grid:
        if native_crs is None:
            refuse('crs', 'Grid has no unique source CRS. Supply its CRS authority code.')
        if transform is None:
            x, dx, flip_x = regular_axis(xc, var.shape[xi], selectors['max_decompressed_bytes'], 'X', native_crs)
            y, dy, flip_y = regular_axis(yc, var.shape[yi], selectors['max_decompressed_bytes'], 'Y', native_crs)
            transform = Affine(dx, 0, x - dx / 2, 0, dy, y - dy / 2)
        if target is None and native_crs != dest_crs:
            refuse('target_grid', 'An explicit target grid is required to reproject this raster')
    else:
        require(target is None, 'Target grids are only supported for raster slices', 'INVALID_FORMAT_REQUEST')
        transform = None
        if not points:
            dest_crs = native_crs = None
        elif native_crs is None:
            refuse('crs', 'Point coordinates require a source CRS')
    return Layout(spatial, fixed, transform, flip_x, flip_y, xc, yc, native_crs, dest_crs, target, points)


def orient(values, source_axes, result):
    order = [source_axes.index(i) for i in result.spatial]
    values = values.transpose(order)
    if result.flip_y:
        values = values[::-1]
    if result.flip_x:
        values = values[:, ::-1]
    return values


def qa_selection(dataset, var, result, requested, fixed):
    qa = dataset.lookup(var.name, requested['variable'])
    require(qa is not None and numeric(qa) and qa.dtype.kind in 'iu',
            'Choose a fixed-width integer QA variable', 'INVALID_QA')
    key = []
    spatial = []
    for i, (name, size) in enumerate(zip(qa.dimensions, qa.shape)):
        dim = dimension(dataset, qa, name)
        matches = [j for j, other in enumerate(var.dimensions)
                   if dim is not None and dim == dimension(dataset, var, other)]
        if not matches and name is None and len(qa.shape) == len(var.shape) and var.dimensions[i] is None:
            matches = [i]
        require(len(matches) <= 1, 'QA dimension is ambiguous', 'INVALID_QA')
        axis = matches[0] if matches else None
        if 'band' in requested and role(name, {}) == 'Z':
            index = requested['band']
            require(index < size, 'QA band is outside the available axis', 'INVALID_QA')
            key.append(index)
        elif axis in result.spatial:
            require(size == var.shape[axis], 'QA and data axes differ in size', 'INVALID_QA')
            spatial.append(axis)
            key.append(slice(None))
        elif axis in fixed and size == var.shape[axis]:
            key.append(fixed[axis])
        else:
            require(size == 1, 'QA has an unresolved extra axis', 'INVALID_QA')
            key.append(0)
    require(sorted(spatial) == sorted(result.spatial), 'QA must share the selected spatial axes', 'INVALID_QA')
    require('band' not in requested or sum(role(name, {}) == 'Z' for name in qa.dimensions) == 1,
            'QA band requires exactly one vertical or band axis', 'INVALID_QA')
    return qa, key, spatial


def plane(dataset, var, result, fixed, qa_mask):
    key = [fixed[i] if i in fixed else slice(None) for i in range(len(var.shape))]
    axes = [i for i in range(len(var.shape)) if i not in fixed]
    _, values = raw_values(var, key)
    valid, fill = validity(var, values)
    valid = orient(valid, axes, result)
    values = orient(unpack(var, values), axes, result)
    valid &= np.isfinite(values)
    if qa_mask:
        qa, qkey, spatial = qa_selection(dataset, var, result, qa_mask, fixed)
        qraw, qwords = raw_values(qa, qkey)
        qvalid, _ = validity(qa, qwords, qa_mask)
        valid &= orient(qvalid, spatial, result)
        if 'accepted_values' in qa_mask:
            valid &= orient(np.isin(qraw, qa_mask['accepted_values'], kind='sort'), spatial, result)
        else:
            words = orient(qwords, spatial, result)
            rule = QARule(qa_mask.get('bit_mask'), qa_mask.get('keep_values'),
                          qa_mask.get('reject_bits', 0), qa_mask.get('bit_range'))
            valid &= build_valid_mask(values, qa=words, qa_rule=rule)
    return values, valid, fill


def raster_product(output, planes, selected, limits, packed):
    from affine import Affine
    import scientific_grid as grid

    first, _, fill = planes[0]
    source_h, source_w = first.shape
    transform = selected.transform
    height, width = source_h, source_w
    if selected.target:
        target = selected.target
        height, width = target['height'], target['width']
        west, south, east, north = target['bounds']
        transform = Affine((east - west) / width, 0, west, 0, (south - north) / height, north)
        require(np.isfinite(transform.determinant) and transform.determinant != 0,
                'Target bounds cannot form a finite grid', 'INVALID_FORMAT_REQUEST')
    dtype = first.dtype.newbyteorder('=')
    if dtype.kind == 'b':
        dtype = np.dtype('uint8')
    elif dtype == np.dtype('float16'):
        dtype = np.dtype('float32')
    fill = np.nan if packed else fill
    if fill is None and (selected.target or any(not valid.all() for _, valid, _ in planes)):
        fill = np.nan
    if fill is not None and dtype.kind in 'iu' and not np.isfinite(fill):
        if dtype.itemsize == 8:
            require(all(np.all((values[valid] >= -(2**53)) & (values[valid] <= 2**53))
                        for values, valid, _ in planes), 'Cannot represent masked 64-bit integer samples exactly')
        dtype = np.dtype('float32' if dtype.itemsize <= 2 else 'float64')
    budget(width * height * len(planes) * dtype.itemsize <= limits['max_decompressed_bytes'],
           'GeoTIFF exceeds the decoded output limit')
    if fill is not None and np.isfinite(fill):
        require(dtype.kind not in 'iu' or (float(fill).is_integer() and np.iinfo(dtype).min <= fill <= np.iinfo(dtype).max),
                'NoData cannot be represented by the GeoTIFF data type')
        fill = dtype.type(fill).item()
    if fill is not None and np.isinf(fill):
        fill = np.nan
    if dtype.kind in 'iu' and dtype.itemsize == 8 and fill is not None:
        supported(abs(fill) <= 2**53, 'GeoTIFF cannot preserve this 64-bit NoData sentinel')
    path = output / 'decoded'
    checks = []
    grid.configure()
    options = (b'TILED=YES', b'BLOCKXSIZE=256', b'BLOCKYSIZE=256', b'COMPRESS=DEFLATE',
               b'BIGTIFF=IF_SAFER', b'INTERLEAVE=BAND', b'NUM_THREADS=1')
    with grid.create_grid(path, b'GTiff', width, height, len(planes), dtype, transform, selected.crs, fill, options) as dst:
        for band, (values, valid, _) in enumerate(planes, 1):
            data = values.astype(dtype, copy=False)
            if fill is not None:
                data = apply_valid_mask(data, valid, fill=fill)
            if selected.target:
                supported(dtype.itemsize < 8 or dtype.kind == 'f'
                          or np.all((data >= -(2**53)) & (data <= 2**53)), 'Reprojection cannot preserve these integer samples')
                data = grid.reproject(data, fill, selected, transform, width, height)
            grid.write_band(dst, band, data)
            checks.append((data[0, 0].item(), data[height // 2, width // 2].item(), data[-1, -1].item()))
    grid.verify(path, width, height, dtype, transform, selected.crs, fill, checks)
    xs, ys = zip(*(transform @ xy for xy in ((0, 0), (width, 0), (0, height), (width, height))))
    bounds = (min(xs), min(ys), max(xs), max(ys))
    return dict(artifact_kind='geotiff', shape=[len(planes), height, width], band_count=len(planes),
                geotransform=transform.to_gdal(), bounds=bounds, dtype=dtype.name,
                nodata='NaN' if fill is not None and np.isnan(fill) else fill)


def table_product(output, planes, selected, times, limits):
    import pyarrow as pa
    import pyarrow.parquet as pq

    path = output / 'decoded'
    size = planes[0][0].size
    points = selected.points
    value_dtype = planes[0][0].dtype.newbyteorder('=')
    if value_dtype == np.dtype('float16'):
        value_dtype = np.dtype('float32')
    # The point representation adds two float columns and 21-byte WKB.
    budget(len(planes) * size * (value_dtype.itemsize + 12 + (45 if points else 0))
           <= limits['max_decompressed_bytes'], 'Parquet exceeds the decoded output limit')
    xs = ys = geometry = bounds = None
    metadata = None
    if points:
        import shapely
        from pyproj import Transformer

        xs = spatial_values(selected.xcoord, limits['max_decompressed_bytes'], selected.source_crs, 'X')
        ys = spatial_values(selected.ycoord, limits['max_decompressed_bytes'], selected.source_crs, 'Y')
        xs, ys = Transformer.from_crs(selected.source_crs, selected.crs, always_xy=True).transform(xs, ys)
        require(np.isfinite(xs).all() and np.isfinite(ys).all(), 'Point projection produced invalid coordinates')
        bounds = [float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())]
        geometry = shapely.to_wkb(shapely.points(xs, ys), byte_order=1)
        metadata = {b'geo': json.dumps({'version': '1.1.0', 'primary_column': 'geometry', 'columns': {
            'geometry': {'encoding': 'WKB', 'geometry_types': ['Point'], 'crs': selected.crs.to_json_dict(),
                         'bbox': bounds}}}, allow_nan=False).encode()}

    def table(plane, time):
        values, valid, _ = plane
        columns = {
            'sample_index': pa.array(np.arange(size, dtype='int32')),
            'value': pa.array(values.astype(value_dtype, copy=False).reshape(-1), mask=(~valid).reshape(-1)),
        }
        if time is not None:
            columns['time_index'] = pa.repeat(pa.scalar(time['index'], type=pa.int32()), size)
        if points:
            columns.update(x=pa.array(xs), y=pa.array(ys), geometry=pa.array(geometry, type=pa.binary()))
        return pa.table(columns, metadata=metadata)

    batches = [(plane, time) for plane, time in zip(planes, times or [None])]
    schema = table(*batches[0]).schema
    with pq.ParquetWriter(path, schema, compression='zstd') as writer:
        for plane, time in batches:
            writer.write_table(table(plane, time), row_group_size=65_536)
    with pq.ParquetFile(path) as src:
        require(src.metadata.num_rows == len(planes) * size and src.schema_arrow.equals(schema, check_metadata=True),
                'Parquet readback metadata differ', 'OUTPUT_QC_FAILED')
        for group, expected in ((0, table(*batches[0]).slice(0, 1)),
                                (src.num_row_groups - 1, table(*batches[-1]).slice(size - 1, 1))):
            actual = src.read_row_group(group)
            row = 0 if group == 0 and expected['sample_index'][0].as_py() == 0 else actual.num_rows - 1
            require(actual.slice(row, 1).equals(expected, check_metadata=True),
                    'Parquet readback sample differs', 'OUTPUT_QC_FAILED')
    return dict(artifact_kind='geoparquet' if points else 'parquet', shape=[len(planes) * size], band_count=0,
                geotransform=None, bounds=bounds, dtype=value_dtype.name, nodata=None)


def decode(request, output):
    """Resolve selectors before allocating sample planes and verify the written product."""
    product = request.get('product', 'decoded')
    if request['format'] == 'cog':
        from scientific_cog import decode_cog

        return decode_cog(request, output, product, crs_text, build_valid_mask, QARule)
    if request['format'] == 'geoparquet':
        from scientific_geoparquet import decode_geoparquet

        return decode_geoparquet(request, output, product, crs_text)
    selections = request['selectors']
    with open_dataset(Path(request['path']), request['format'], selections) as dataset:
        var = choose_variable(dataset, selections.get('variable'))
        axes = find_axes(dataset, var)
        maximum = selections['max_decompressed_bytes']
        ti, times, time_coordinates, calendar = select_axis(var, axes, 'T', selections.get('time_slice'), maximum)
        zi, levels, level_coordinates, _ = select_axis(var, axes, 'Z', selections.get('level'), maximum)
        fixed = {i: item for i, item in ((ti, times[0]), (zi, levels[0])) if i is not None}
        require(ti is None or zi is None or ti != zi, 'Time and level resolve to the same dimension')
        selected = layout(dataset, var, axes, fixed, selections)
        cells = prod(var.shape[i] for i in selected.spatial)
        budget(cells * len(times) * (var.dtype.itemsize + 1) <= maximum, 'Selected samples exceed the decoded byte limit')
        qa_mask = selections.get('qa_mask')
        if qa_mask:
            qa, _, _ = qa_selection(dataset, var, selected, qa_mask, selected.fixed)
            budget(cells * (qa.dtype.itemsize + 1) <= maximum, 'QA slice exceeds the decoded byte limit')
        planes = []
        for time in times:
            indices = dict(selected.fixed)
            if ti is not None:
                indices[ti] = time
            planes.append(plane(dataset, var, selected, indices, qa_mask))
        packed = 'scale_factor' in var.attrs or 'add_offset' in var.attrs
        if selected.transform is not None:
            product = raster_product(output, planes, selected, selections, packed)
        else:
            product = table_product(output, planes, selected, time_coordinates, selections)
        return {**product, 'crs': crs_text(selected.crs), 'source_metadata': {
            'input_path': request['input_path'], 'variable': var.name,
            'dimensions': [name or f'dim_{i}' for i, name in enumerate(var.dimensions)],
            'time_slice': time_coordinates, 'calendar': calendar,
            'level': level_coordinates[0] if level_coordinates else None,
            'source_crs': crs_text(selected.source_crs), 'qa_mask': qa_mask,
        }}


def main():
    from pyproj.exceptions import CRSError

    os.environ['PROJ_NETWORK'] = 'OFF'
    os.environ['HDF5_PLUGIN_PATH'] = '/nonexistent'
    request = json.load(sys.stdin)
    output = Path('/output')
    try:
        value = decode(request, output)
    except Refusal as error:
        code = 'INVALID_QA' if error.code == 'INVALID_QA' else 'INVALID_SCIENTIFIC_DATASET'
        report = {'code': code, 'fields': [], 'details': {'reason': str(error)}}
    except DecodeFailure as error:
        report = {'code': error.code, 'fields': error.fields, 'details': error.details}
    except (OSError, ValueError, OverflowError, TypeError, KeyError, AttributeError, RuntimeError,
            zlib.error, CRSError, RecursionError, EOFError, struct.error):
        report = {'code': 'INVALID_SCIENTIFIC_DATASET', 'fields': [], 'details': {
            'reason': 'Scientific metadata, compressed data or output could not be read'}}
    else:
        report = {'value': value}
        if request['manifest']:
            with (output / 'result.json').open('x', encoding='utf-8') as target:
                json.dump(value, target, allow_nan=False, ensure_ascii=False, separators=(',', ':'))
        print(json.dumps(report, allow_nan=False, ensure_ascii=False, separators=(',', ':')))
        return
    # A failed worker is allowed to leave only private scratch; the caller never commits it.
    (output / request.get('product', 'decoded')).unlink(missing_ok=True)
    print(json.dumps(report, allow_nan=False, ensure_ascii=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
