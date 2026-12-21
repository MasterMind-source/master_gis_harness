"""Read COG metadata and materialize explicitly selected scalar samples with bundled GDAL."""
from contextlib import contextmanager
import ctypes as c
from pathlib import Path
import struct
from tempfile import TemporaryDirectory

from affine import Affine
import numpy as np
from pyproj import CRS

import scientific_grid as g
from scientific_source import DecodeFailure, budget, require, supported

P, S, I, D = g.P, g.S, g.I, g.D
GMF_ALL_VALID, GMF_NODATA = 1, 8
item = g.bind('GDALGetMetadataItem', S, P, S, S)
description = g.bind('GDALGetDescription', S, P)
overview_count = g.bind('GDALGetOverviewCount', I, P)
get_overview = g.bind('GDALGetOverview', P, P, I)
band_width = g.bind('GDALGetRasterBandXSize', I, P)
band_height = g.bind('GDALGetRasterBandYSize', I, P)
get_mask = g.bind('GDALGetMaskBand', P, P)
mask_flags = g.bind('GDALGetMaskFlags', I, P)
fill_band = g.bind('GDALFillRaster', I, P, D, D)
get_unit = g.bind('GDALGetRasterUnitType', S, P)
get_scale = g.bind('GDALGetRasterScale', D, P, c.POINTER(I))
get_offset = g.bind('GDALGetRasterOffset', D, P, c.POINTER(I))
set_unit = g.bind('GDALSetRasterUnitType', I, P, S)
set_scale = g.bind('GDALSetRasterScale', I, P, D)
set_offset = g.bind('GDALSetRasterOffset', I, P, D)
set_description = g.bind('GDALSetDescription', None, P, S)

OPTIONS = (b'TILED=YES', b'BLOCKXSIZE=256', b'BLOCKYSIZE=256', b'COMPRESS=DEFLATE',
           b'BIGTIFF=IF_SAFER', b'INTERLEAVE=BAND', b'PHOTOMETRIC=MINISBLACK', b'NUM_THREADS=1')


@contextmanager
def open_cog(path):
    handle = g.open_ex(bytes(path), 2, (S * 2)(b'GTiff', None),
                       (S * 2)(b'GEOREF_SOURCES=INTERNAL', None), (S * 2)(path.name.encode(), None))
    require(handle, 'COG must be a self-contained GeoTIFF')
    try:
        yield handle
    finally:
        g.checked(g.close(handle), 'Cannot close source COG')


def tiff_header(path):
    with path.open('rb') as stream:
        marker = stream.read(2)
        require(marker in (b'II', b'MM'), 'Invalid TIFF byte order')
        order = '<' if marker == b'II' else '>'
        magic, = struct.unpack(order + 'H', stream.read(2))
        require(magic in (42, 43), 'Invalid TIFF signature')
        big = magic == 43
        if big:
            require(stream.read(4) == struct.pack(order + 'HH', 8, 0), 'Invalid BigTIFF header')
        offset, = struct.unpack(order + ('Q' if big else 'I'), stream.read(8 if big else 4))
        stream.seek(offset)
        entries, = struct.unpack(order + ('Q' if big else 'H'), stream.read(8 if big else 2))
        require(0 < entries <= 65536, 'Invalid TIFF IFD entry count')
        tags = set()
        for _ in range(entries):
            entry = stream.read(20 if big else 12)
            require(len(entry) == (20 if big else 12), 'Incomplete TIFF IFD')
            tags.add(struct.unpack_from(order + 'H', entry)[0])
        supported({322, 323, 324, 325} <= tags, 'COG requires a tiled base IFD')
    return offset, big


def band_crs_and_transform(handle, requested):
    values = (D * 6)()
    require(g.get_transform(handle, values) == 0, 'COG requires an internal affine geotransform')
    transform = Affine.from_gdal(*values)
    require(np.isfinite(values).all() and np.isfinite(transform.determinant) and transform.determinant != 0,
            'COG affine is invalid')
    wkt = g.get_projection(handle)
    dest = CRS.from_user_input(requested) if requested else None
    source = CRS.from_wkt(wkt.decode()) if wkt else dest
    if source is None:
        raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': 'COG has no CRS. Supply its source CRS.'}, ['crs'])
    return source, dest or source, transform


def describe(band):
    width, height = I(), I()
    g.get_block(band, c.byref(width), c.byref(height))
    return dict(shape=[band_height(band), band_width(band)], block_size=[width.value, height.value],
                ifd_offset=int(item(band, b'IFD_OFFSET', b'TIFF') or 0),
                first_block_offset=int(item(band, b'BLOCK_OFFSET_0_0', b'TIFF') or 0))


def choose(bands, variable, field):
    names = [description(band).decode('utf-8', 'replace') for band in bands]
    matches = [i for i, name in enumerate(names, 1) if name and name == variable]
    if not matches and variable.isascii() and variable.isdigit() and 1 <= int(variable) <= len(bands):
        matches = [int(variable)]
    if len(matches) != 1:
        raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {
            'reason': 'Select a unique band description or a 1-based band number.',
            'bands': [{'index': i, 'description': name[:256]} for i, name in enumerate(names, 1)],
        }, [field])
    return matches[0]


def info(band):
    has = I()
    code = g.get_type(band)
    supported(code in g.DTYPES, 'COG band must have a scalar numeric data type')
    dtype = g.DTYPES[code]
    nodata = g.get_nodata(band, c.byref(has))
    if has.value and dtype.kind in 'iu' and dtype.itemsize == 8:
        getter = g.bind('GDALGetRasterNoDataValueAsInt64' if dtype.kind == 'i' else 'GDALGetRasterNoDataValueAsUInt64',
                        c.c_int64 if dtype.kind == 'i' else c.c_uint64, P, c.POINTER(I))
        nodata = getter(band, c.byref(has))
    return dtype, nodata if has.value else None


def read(band, window, dtype):
    x, y, width, height = window
    buffer = np.empty((height, width), dtype=dtype)
    g.checked(g.raster_io(band, 0, x, y, width, height, buffer.ctypes.data, width, height,
                          g.TYPES[dtype.name], 0, 0), 'Cannot read COG window')
    return buffer


def valid_pixels(band, values, window, nodata, *, override=None):
    valid = np.isfinite(values)
    marker = nodata if override is None else override
    if marker is not None:
        valid &= values != marker
    flags = mask_flags(band)
    # GDAL synthesizes GMF_NODATA from the native marker. Independent masks still apply.
    if flags != GMF_ALL_VALID and not (override is not None and flags & GMF_NODATA):
        valid &= read(get_mask(band), window, np.dtype('uint8')) != 0
    return valid


def copy_band_metadata(base, out):
    set_description(out, description(base))
    g.checked(set_unit(out, get_unit(base)), 'Cannot write band unit')
    for getter, setter in ((get_scale, set_scale), (get_offset, set_offset)):
        has = I()
        value = getter(base, c.byref(has))
        if has.value:
            g.checked(setter(out, value), 'Cannot write band scale or offset')


def copy_windows(dst, selected, width, height, dtype, fill, qa, rule, build_valid_mask, qa_rule):
    for index, (base, band, raw_type, nodata) in enumerate(selected, 1):
        out = g.get_band(dst, index)
        copy_band_metadata(base, out)
        for y in range(0, height, 256):
            for x in range(0, width, 256):
                w, h = min(256, width - x), min(256, height - y)
                window = (x, y, w, h)
                values = read(band, window, raw_type)
                valid = valid_pixels(band, values, window, nodata)
                if qa:
                    flags = read(qa[0], window, qa[1])
                    valid &= valid_pixels(qa[0], flags, window, qa[2], override=rule.get('nodata'))
                    if 'valid_range' in rule:
                        lower, upper = rule['valid_range']
                        if lower is not None:
                            valid &= flags >= lower
                        if upper is not None:
                            valid &= flags <= upper
                    if 'accepted_values' in rule:
                        valid &= np.isin(flags, rule['accepted_values'], kind='sort')
                    else:
                        valid &= build_valid_mask(values, qa=flags, qa_rule=qa_rule)
                data = values.astype(dtype, copy=False)
                if fill is not None:
                    data[~valid] = fill
                g.checked(g.raster_io(out, 1, x, y, w, h, data.ctypes.data, w, h, g.TYPES[dtype.name], 0, 0),
                          'Cannot write selected COG window')


def decode_cog(request, output, product, crs_text, build_valid_mask, qa_rule_type):
    """Verify COG tile/IFD layout and write a tiled GeoTIFF using bounded windows."""
    selectors = request['selectors']
    require(selectors.get('time_slice', 'none') == selectors.get('level', 'none') == 'none',
            'COG uses bands and overview to select samples', 'INVALID_FORMAT_REQUEST')
    g.configure()
    path = Path(request['path'])
    first_ifd, big = tiff_header(path)
    with open_cog(path) as src:
        count = g.get_count(src)
        supported(0 < count <= 512, 'Unsupported COG band count')
        bands = [g.get_band(src, i) for i in range(1, count + 1)]
        n = overview_count(bands[0])
        supported(n <= 32 and all(overview_count(band) == n for band in bands),
                  'COG bands must share an overview pyramid')
        base = describe(bands[0])
        overviews = [describe(get_overview(bands[0], i)) for i in range(n)]
        ifds = [tile['ifd_offset'] for tile in [base, *overviews]]
        offsets = [tile['first_block_offset'] for tile in [*reversed(overviews), base] if tile['first_block_offset']]
        positions = [tile['shape'] for tile in [base, *overviews]]
        supported(ifds[0] == first_ifd and all(a < b for a, b in zip(ifds, ifds[1:]))
                  and offsets == sorted(set(offsets)) and all(ifds[-1] < offset < path.stat().st_size for offset in offsets)
                  and all(a >= c and b >= d and (a, b) != (c, d)
                          for (a, b), (c, d) in zip(positions, positions[1:])),
                  'TIFF image IFDs and overview blocks are not arranged in COG order')
        indices = selectors.get('bands')
        if 'variable' in selectors:
            indices = [choose(bands, selectors['variable'], 'variable')]
        if indices is None:
            if count != 1:
                raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': 'Select COG bands explicitly.',
                    'bands': [{'index': i, 'description': description(band).decode('utf-8', 'replace')[:256]}
                              for i, band in enumerate(bands, 1)]}, ['bands'])
            indices = [1]
        require(all(i <= count for i in indices), 'Selected band is outside the COG', 'INVALID_FORMAT_REQUEST')
        overview = selectors.get('overview')
        if overview is None and n:
            raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': 'Select base resolution or an overview index.',
                'overviews': overviews}, ['overview'])
        overview = overview if overview is not None else 'base'
        require(overview == 'base' or 0 <= overview < n, 'Overview index is outside the COG', 'INVALID_FORMAT_REQUEST')
        def selected_band(band):
            return band if overview == 'base' else get_overview(band, overview)
        height, width = (base if overview == 'base' else overviews[overview])['shape']
        source, dest, transform = band_crs_and_transform(src, selectors.get('crs'))
        transform = transform @ Affine.scale(base['shape'][1] / width, base['shape'][0] / height)
        selected = [(bands[i - 1], selected_band(bands[i - 1]), *info(bands[i - 1])) for i in indices]
        require(all([band_height(band), band_width(band)] == [height, width] and g.get_type(band) == g.TYPES[dtype.name]
                    for _, band, dtype, _ in selected), 'Selected COG bands do not share the selected grid or types')
        dtype = np.result_type(*(kind for _, _, kind, _ in selected))
        supported(all(np.can_cast(kind, dtype, casting='safe') and (kind.itemsize < 8 or kind.kind == dtype.kind)
                      for _, _, kind, _ in selected), 'Cannot represent selected COG band types without precision loss')
        qa = None
        rule = selectors.get('qa_mask')
        qa_rule = None
        if rule:
            index = choose(bands, rule['variable'], 'qa_mask')
            require(rule.get('band', index - 1) == index - 1, 'QA band and variable must select the same COG band', 'INVALID_QA')
            qb = selected_band(bands[index - 1])
            kind, missing = info(qb)
            require(kind.kind in 'iu' and [band_height(qb), band_width(qb)] == [height, width],
                    'QA must be an integer band on the selected grid', 'INVALID_QA')
            qa = (qb, kind, missing)
            qa_rule = qa_rule_type(rule.get('bit_mask'), rule.get('keep_values'), rule.get('reject_bits', 0), rule.get('bit_range'))
        target = selectors.get('target_grid')
        resample = isinstance(target, dict)
        if not resample and not source.equals(dest, ignore_axis_order=True):
            raise DecodeFailure('AMBIGUOUS_FORMAT_REQUEST', {'reason': 'Reprojection requires bounds and dimensions.'}, ['target_grid'])
        fills = [fill for _, _, _, fill in selected]
        fill = fills[0]
        same_fill = all(other == fill or other is not None and fill is not None and np.isnan(other) and np.isnan(fill)
                        for other in fills)
        if not same_fill or (fill is None and (qa or resample or dtype.kind == 'f'
                                               or any(mask_flags(band) != GMF_ALL_VALID for _, band, _, _ in selected))):
            supported(dtype.kind == 'f' or dtype.itemsize < 8, 'Masked 64-bit integer bands require a common NoData value')
            if dtype.kind != 'f':
                dtype = np.dtype('float32' if dtype.itemsize <= 2 else 'float64')
            fill = np.nan
        if fill is not None and np.isinf(fill):
            fill = np.nan
        if fill is not None and dtype.kind in 'iu':
            supported(dtype.itemsize < 8 or abs(fill) <= 2**53, 'COG NoData cannot be represented exactly in the receipt')
            fill = dtype.type(fill).item()
        supported(not resample or dtype.kind == 'f' or dtype.itemsize < 8, 'Warp cannot preserve 64-bit integer samples')
        out_w, out_h, out_transform = width, height, transform
        if resample:
            out_w, out_h = target['width'], target['height']
            west, south, east, north = target['bounds']
            out_transform = Affine((east - west) / out_w, 0, west, 0, (south - north) / out_h, north)
            require(np.isfinite(out_transform.determinant) and out_transform.determinant != 0,
                    'Target bounds cannot form a finite grid', 'INVALID_FORMAT_REQUEST')
        maximum = selectors['max_decompressed_bytes']
        budget(max(width * height, out_w * out_h) * len(indices) * dtype.itemsize <= maximum,
               'Selected COG samples exceed the decoded byte limit')
        for _, band, raw_type, _ in selected + ([(None, *qa)] if qa else []):
            x, y = describe(band)['block_size']
            budget(0 < x * y * raw_type.itemsize <= maximum, 'COG decode block exceeds the decoded byte limit')
        with TemporaryDirectory(prefix='cog-') as private:
            destination = output / product
            intermediate = Path(private) / 'selected.tif' if resample else destination
            with g.create_grid(intermediate, b'GTiff', width, height, len(indices), dtype, transform, source, fill, OPTIONS) as out:
                copy_windows(out, selected, width, height, dtype, fill, qa, rule, build_valid_mask, qa_rule)
                checks = samples(out, len(indices), width, height)
            if resample:
                with g.read_grid(intermediate) as selected_src, g.create_grid(
                        destination, b'GTiff', out_w, out_h, len(indices), dtype, out_transform, dest, fill, OPTIONS) as out:
                    for i in range(1, len(indices) + 1):
                        band = g.get_band(out, i)
                        g.checked(fill_band(band, fill, 0), 'Cannot initialize warp NoData')
                        copy_band_metadata(selected[i - 1][0], band)
                    g.checked(g.warp(selected_src, None, out, None, 0, 32 * 2**20, 0., None, None, None), 'Cannot warp COG grid')
                    checks = samples(out, len(indices), out_w, out_h)
            g.verify(destination, out_w, out_h, dtype, out_transform, dest, fill, checks)
        xs, ys = zip(*(out_transform @ xy for xy in ((0, 0), (out_w, 0), (0, out_h), (out_w, out_h))))
        return dict(artifact_kind='geotiff', shape=[len(indices), out_h, out_w], band_count=len(indices),
                    dtype=dtype.name, geotransform=out_transform.to_gdal(), crs=crs_text(dest),
                    bounds=[min(xs), min(ys), max(xs), max(ys)],
                    nodata='NaN' if fill is not None and np.isnan(fill) else fill,
                    source_metadata=dict(input_path=request['input_path'], source_crs=crs_text(source),
                                         bands=indices, overview=overview, qa_mask=rule,
                                         cog=dict(layout=(item(src, b'LAYOUT', b'IMAGE_STRUCTURE') or b'').decode() or None,
                                                  bigtiff=big, band_count=count, base=base, overviews=overviews)))


def samples(handle, count, width, height):
    return [tuple(g.read_band(handle, band, x, y, 1, 1).item()
                  for x, y in ((0, 0), (width // 2, height // 2), (width - 1, height - 1)))
            for band in range(1, count + 1)]
