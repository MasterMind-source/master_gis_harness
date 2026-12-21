"""Read fixed-width arrays from private scientific inputs within decode budgets."""
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import product
import json
from math import prod
from pathlib import Path, PurePosixPath
import re
import struct
import zlib

import numpy as np


MIB = 2**20
MAX_CHUNK_BYTES = 16 * MIB
MAX_CHUNK_CACHE_BYTES = 32 * MIB
MAX_RATIO = 256
MAX_VARIABLES = 512
MAX_AXES = 8
ATTRIBUTES = {
    '_ARRAY_DIMENSIONS', 'dimensions', 'axis', 'standard_name', 'units', 'calendar', 'positive',
    'coordinates', 'grid_mapping', 'grid_mapping_name', 'bounds', 'ancillary_variables', 'flag_masks',
    'flag_values', '_FillValue', 'missing_value', 'valid_range', 'valid_min', 'valid_max',
    'scale_factor', 'add_offset', '_Unsigned', 'GeoTransform', 'geotransform', 'crs',
    'spatial_ref', 'crs_wkt', 'epsg_code', 'semi_major_axis', 'semi_minor_axis',
    'inverse_flattening', 'earth_radius', 'longitude_of_prime_meridian', 'longitude_of_central_meridian',
    'longitude_of_projection_origin', 'latitude_of_projection_origin', 'latitude_of_origin',
    'standard_parallel', 'scale_factor_at_central_meridian', 'scale_factor_at_projection_origin',
    'false_easting', 'false_northing', 'straight_vertical_longitude_from_pole',
    'grid_north_pole_latitude', 'grid_north_pole_longitude', 'north_pole_grid_longitude',
    'perspective_point_height', 'sweep_angle_axis', 'fixed_angle_axis',
}


class DecodeFailure(Exception):
    """Expected refusal with bounded, machine-readable selection or budget evidence."""

    def __init__(self, code, details, fields=()):
        super().__init__(code)
        self.code, self.details, self.fields = code, details, list(fields)


def require(ok, message, code='INVALID_SCIENTIFIC_DATASET'):
    if not ok:
        raise DecodeFailure(code, {'reason': message})


def budget(ok, message):
    require(ok, message, 'SCIENTIFIC_LIMIT_EXCEEDED')


def supported(ok, message):
    require(ok, message, 'UNSUPPORTED_SCIENTIFIC_LAYOUT')


def atom(value):
    if isinstance(value, (np.ndarray, np.generic)):
        return atom(value.tolist())
    if isinstance(value, (tuple, list)):
        return [atom(item) for item in value]
    if isinstance(value, bytes):
        return value.decode('utf-8', errors='replace')
    return value


def attrs(names, getter):
    result = {}
    for key in sorted(ATTRIBUTES.intersection(names)):
        result[key] = atom(getter(key))
    return result


def dims(names, shape):
    if names is None:
        return tuple(None for _ in shape)
    require(isinstance(names, (tuple, list)) and len(names) == len(shape)
            and all(name is None or isinstance(name, str) and 0 < len(name) <= 256 for name in names),
            'Dimension names must match array rank')
    named = [name for name in names if name is not None]
    supported(len(set(named)) == len(named), 'Repeated dimension names are unsupported')
    return tuple(names)


@dataclass
class Variable:
    """One numeric array, with its declared axes and a basic slice reader."""

    name: str
    shape: tuple
    dimensions: tuple
    dtype: np.dtype
    attrs: dict
    read: object
    default_nodata: object = None


class Dataset:
    """Group metadata and variables addressed by local or group-qualified names."""

    def __init__(self):
        self.groups = {}
        self.variables = {}

    def add(self, variable):
        budget(len(self.variables) < MAX_VARIABLES and len(variable.shape) <= MAX_AXES
               and 0 < len(variable.name) <= 256 and all(n <= 2**31 for n in variable.shape),
               'Too many variables or dimensions')
        self.variables[variable.name] = variable

    def scopes(self, name):
        path = PurePosixPath(name)
        return [str(parent) if str(parent) != '.' else '' for parent in path.parents]

    def lookup(self, owner, name):
        if not isinstance(name, str) or not name:
            return None
        if name.startswith('/'):
            return self.variables.get(name[1:])
        for scope in self.scopes(owner):
            candidate = self.variables.get(f'{scope}/{name}' if scope else name)
            if candidate is not None:
                return candidate
        return None

    def attributes(self, variable):
        merged = {}
        for scope in reversed(self.scopes(variable.name)):
            merged.update(self.groups.get(scope, {}))
        merged.update(variable.attrs)
        return merged


def check_native_chunk(shape, dtype):
    if shape is not None:
        budget(prod(shape) * dtype.itemsize <= MAX_CHUNK_BYTES, 'Native chunk exceeds 16 MiB')


def hdf_inventory(file, dataset, netcdf4):
    """Inspect hard-linked HDF5 arrays, including NetCDF4's HDF5 dimension scales."""
    import h5py

    visited = set()
    entries = 0

    def visit(group, prefix, depth):
        nonlocal entries
        budget(depth <= 32, 'HDF5 group depth exceeds 32')
        token = h5py.h5o.get_info(group.id).addr
        supported(token not in visited, 'Repeated HDF5 group links are unsupported')
        visited.add(token)
        dataset.groups[prefix] = hdf_attrs(group)
        for leaf in group:
            entries += 1
            budget(entries <= 4096, 'Too many HDF5 objects')
            name = f'{prefix}/{leaf}' if prefix else leaf
            supported(isinstance(group.get(leaf, getlink=True), h5py.HardLink), 'HDF5 soft and external links are unsupported')
            obj = group[leaf]
            if isinstance(obj, h5py.Group):
                visit(obj, name, depth + 1)
            elif isinstance(obj, h5py.Dataset):
                supported(not obj.is_virtual and obj.external is None, 'External and virtual HDF5 storage is unsupported')
                if obj.dtype.kind in 'biuf':
                    check_native_chunk(obj.chunks, obj.dtype)
                if obj.shape is None:
                    continue
                meta = hdf_attrs(obj)
                names = meta.get('_ARRAY_DIMENSIONS', meta.get('dimensions'))
                if names is None:
                    names = []
                    for dim in obj.dims:
                        budget(len(dim) <= 1, 'Multiple HDF5 scales on one axis are unsupported')
                        names.append(dim[0].name if len(dim) else (dim.label or None))
                    if h5py.h5ds.is_scale(obj.id) and len(names) == 1:
                        if netcdf4 and str(atom(obj.attrs.get('NAME', ''))).startswith('This is a netCDF dimension but not'):
                            continue
                        names = [obj.name]
                fill = atom(obj.fillvalue) if obj.dtype.kind in 'biuf' and obj.id.get_create_plist().fill_value_defined() == 2 else None
                dataset.add(Variable(name, obj.shape, dims(names, obj.shape), obj.dtype, meta, obj.__getitem__, fill))

    visit(file, '', 0)


def hdf_attrs(obj):
    def read(key):
        attr = obj.attrs.get_id(key)
        budget(attr.get_storage_size() <= MIB and prod(attr.shape) <= 4096, 'HDF5 attribute exceeds metadata budget')
        return obj.attrs[key]

    properties = attrs(obj.attrs, read)
    # NetCDF4 stores scalar attributes as length-one HDF5 attributes.
    for key, value in properties.items():
        if key not in ('_ARRAY_DIMENSIONS', 'dimensions') and isinstance(value, list) and len(value) == 1:
            properties[key] = value[0]
    return properties


def nc_inventory(file, dataset):
    from netCDF4 import default_fillvals

    def visit(group, depth):
        budget(depth <= 32 and len(dataset.groups) < 4096, 'Too many NetCDF groups')
        dataset.groups[group.path.strip('/')] = attrs(group.ncattrs(), group.getncattr)
        for leaf, obj in sorted(group.variables.items()):
            obj.set_auto_maskandscale(False)
            obj.set_auto_chartostring(False)
            name = f'{group.path.rstrip("/")}/{leaf}'.lstrip('/')
            typesize = np.dtype(obj.dtype) if isinstance(obj.datatype, np.dtype) else np.dtype('O')
            chunks = obj.chunking()
            if isinstance(chunks, (tuple, list)):
                check_native_chunk(chunks, typesize)
            names = [(dim.group().path.rstrip('/') + '/' + dim.name) for dim in obj.get_dims()]
            meta = attrs(obj.ncattrs(), obj.getncattr)
            default = default_fillvals.get(typesize.kind + str(typesize.itemsize))
            dataset.add(Variable(name, obj.shape, dims(names, obj.shape), typesize, meta, obj.__getitem__, default))
        for _, child in sorted(group.groups.items()):
            visit(child, depth + 1)

    visit(file, 0)


@contextmanager
def open_dataset(path, format_tag, limits):
    dataset = Dataset()
    if format_tag == 'zarr':
        zarr_inventory(path, dataset, limits)
        yield dataset
        return

    with path.open('rb') as source:
        magic = source.read(4)
    if format_tag == 'hdf5' or magic not in (b'CDF\x01', b'CDF\x02', b'CDF\x05'):
        import h5py

        with h5py.File(path, 'r', rdcc_nbytes=2 * MIB) as src:
            hdf_inventory(src, dataset, netcdf4=format_tag == 'netcdf')
            yield dataset
    else:
        # NetCDF4 and h5py wheels carry conflicting HDF5 ABIs in this image.
        import netCDF4
        netCDF4.set_chunk_cache(2 * MIB)
        with netCDF4.Dataset(path, 'r') as src:
            nc_inventory(src, dataset)
            yield dataset


def read_json(path):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs), 'Duplicate Zarr metadata key')
        return result

    budget(path.stat().st_size <= MIB, 'Zarr metadata exceeds 1 MiB')
    parsed = json.loads(path.read_bytes(), object_pairs_hook=unique)
    require(isinstance(parsed, dict), 'Expected a Zarr metadata object')
    return parsed


class ChunkReader:
    """Account for actual decoded bytes across arrays and reuse recent private chunks."""

    def __init__(self, limit):
        self.limit = limit
        self.decoded = 0
        self.cache_bytes = 0
        self.cache = OrderedDict()

    def read(self, array, path):
        cached = self.cache.pop(path, None)
        if cached is not None:
            self.cache[path] = cached
            return cached
        size = array.chunk_bytes
        self.decoded += size
        budget(self.decoded <= self.limit, 'Zarr read exceeded the cumulative decompressed byte limit')
        while self.cache_bytes + size > MAX_CHUNK_CACHE_BYTES:
            _, old = self.cache.popitem(last=False)
            self.cache_bytes -= old.nbytes
        data = array.decode(path)
        self.cache[path] = data
        self.cache_bytes += data.nbytes
        return data


@dataclass
class ZarrArray:
    """A regular Zarr array with fixed-size, independently decodable chunks."""

    shape: tuple
    chunks: tuple
    dtype: np.dtype
    order: str
    separator: str
    prefix: str
    compressor: str
    fill: object
    files: dict
    reader: ChunkReader

    @property
    def chunk_bytes(self):
        return prod(self.chunks) * self.dtype.itemsize

    @property
    def grid(self):
        return tuple((size + block - 1) // block for size, block in zip(self.shape, self.chunks))

    def admit_chunk(self, key, path):
        require(key.startswith(self.prefix), 'Unexpected Zarr chunk key')
        key = key[len(self.prefix):]
        parts = key.split(self.separator) if self.shape else ([] if key == ('0' if not self.prefix else '') else [key])
        require(len(parts) == len(self.shape) and all(re.fullmatch(r'0|[1-9][0-9]{0,9}', p) for p in parts),
                'Unexpected Zarr chunk key')
        index = tuple(map(int, parts))
        require(all(i < n for i, n in zip(index, self.grid)) and index not in self.files, 'Zarr chunk is outside its array')
        size = path.stat().st_size
        require(size > 0, 'Empty Zarr chunk')
        budget(size <= MAX_CHUNK_BYTES + 64 * 1024 and self.chunk_bytes <= size * MAX_RATIO,
               'Zarr chunk exceeds encoded size or 256:1 decompression ratio')
        if not self.compressor:
            require(size == self.chunk_bytes, 'Raw Zarr chunk has an unexpected size')
        self.files[index] = path

    def decode(self, path):
        encoded = path.read_bytes()
        size = self.chunk_bytes
        if self.compressor in ('zlib', 'gzip'):
            decoder = zlib.decompressobj(31 if self.compressor == 'gzip' else 15)
            raw = decoder.decompress(encoded, size + 1)
            budget(len(raw) <= size and not decoder.unconsumed_tail, 'Zarr chunk expands beyond its declared size')
            require(decoder.eof and not decoder.unused_data, 'Invalid Zarr compressed stream')
        elif self.compressor == 'blosc':
            from numcodecs import blosc

            require(len(encoded) >= 16, 'Incomplete Blosc chunk header')
            decoded, block, consumed = struct.unpack_from('<III', encoded, 4)
            budget(decoded <= size and block <= size, 'Blosc chunk expands beyond its declared size')
            require(decoded == size and consumed == len(encoded), 'Invalid Blosc chunk size')
            raw = bytearray(size)
            blosc.decompress(encoded, dest=raw)
        elif self.compressor == 'zstd':
            import pyarrow as pa

            # Arrow requires a caller-sized destination for Zstd decompression.
            raw = pa.Codec('zstd').decompress(encoded, size)
        else:
            raw = encoded
        require(len(raw) == size, 'Zarr chunk has an unexpected decompressed size')
        return np.frombuffer(raw, dtype=self.dtype).reshape(self.chunks, order=self.order)

    def read(self, key):
        # Full axes and fixed indices are the only selections passed by the decoder.
        kept = [size for size, item in zip(self.shape, key) if isinstance(item, slice)]
        result = np.full(kept, self.fill, dtype=self.dtype)
        indices = [range(count) if isinstance(item, slice) else [item // block]
                   for item, block, count in zip(key, self.chunks, self.grid)]
        for index in product(*indices):
            path = self.files.get(index)
            if path is None:
                continue
            source, target = [], []
            for item, i, block, size in zip(key, index, self.chunks, self.shape):
                start = i * block
                if isinstance(item, slice):
                    stop = min(start + block, size)
                    source.append(slice(0, stop - start))
                    target.append(slice(start, stop))
                else:
                    source.append(item - start)
            result[tuple(target)] = self.reader.read(self, path)[tuple(source)]
        return result


def zarr_array(meta, reader):
    version = meta['zarr_format']
    shape = meta.get('shape')
    if version == 2:
        supported(not meta.get('filters'), 'Zarr v2 filters are unsupported')
        chunks = meta.get('chunks')
        dtype = meta.get('dtype')
        order = meta.get('order')
        separator = meta.get('dimension_separator', '.')
        codec = (meta.get('compressor') or {}).get('id', '')
        prefix = ''
    else:
        grid = meta.get('chunk_grid', {})
        key = meta.get('chunk_key_encoding', {})
        codecs = meta.get('codecs', [])
        supported(grid.get('name') == 'regular' and key.get('name') in ('default', 'v2')
                  and not meta.get('storage_transformers') and 1 <= len(codecs) <= 2
                  and codecs[0].get('name') == 'bytes', 'Use regular unsharded Zarr v3 arrays with a bytes codec')
        chunks = grid.get('configuration', {}).get('chunk_shape')
        order = 'C'
        separator = key.get('configuration', {}).get('separator', '/' if key['name'] == 'default' else '.')
        prefix = ('c' + separator if shape else 'c') if key['name'] == 'default' else ''
        endian = codecs[0].get('configuration', {}).get('endian', 'little')
        require(endian in ('little', 'big'), 'Unknown Zarr byte order')
        require(isinstance(meta.get('data_type'), str), 'Missing Zarr data type')
        dtype = np.dtype(meta['data_type']).newbyteorder('<' if endian == 'little' else '>')
        codec = codecs[1].get('name') if len(codecs) == 2 else ''
    require(isinstance(shape, list) and isinstance(chunks, list) and len(shape) == len(chunks) <= MAX_AXES
            and all(type(n) is int and 0 <= n <= 2**31 for n in shape)
            and all(type(n) is int and 0 < n <= 2**31 for n in chunks)
            and order in ('C', 'F') and separator in ('/', '.'), 'Invalid Zarr dimensions or chunk encoding')
    require(dtype is not None, 'Missing Zarr data type')
    dtype = np.dtype(dtype)
    supported(dtype.kind in 'biuf' and dtype.itemsize <= 8 and codec in ('', 'blosc', 'gzip', 'zlib', 'zstd'),
              'Use fixed-width numeric Zarr arrays and a supported compressor')
    fill = meta.get('fill_value')
    fill = dtype.type(0 if fill is None else fill)
    return ZarrArray(tuple(shape), tuple(chunks), dtype, order, separator, prefix, codec, fill, {}, reader)


def zarr_inventory(path, dataset, limits):
    require(path.is_dir() and not path.is_symlink(), 'Zarr input must be a local directory')
    require((path / 'zarr.json').is_file() or (path / '.zgroup').is_file() or (path / '.zarray').is_file(),
            'Zarr root metadata is missing')
    version = 3 if (path / 'zarr.json').is_file() else 2
    sidecars = {'.zarray', '.zattrs', '.zgroup', '.zmetadata', 'zarr.json'}
    files = []
    arrays = {}
    reader = ChunkReader(limits['max_decompressed_bytes'])
    chunk_count = decoded_bytes = 0
    for entry in sorted(path.rglob('*')):
        require(not entry.is_symlink(), 'Zarr symlinks are forbidden')
        if entry.is_dir():
            continue
        require(entry.is_file() and entry.stat().st_nlink == 1, 'Zarr entries must be regular files')
        relative = entry.relative_to(path)
        if entry.name not in sidecars:
            files.append((entry, relative))
            budget(len(files) <= limits['max_chunks'], 'Too many stored Zarr chunks')
            continue
        if entry.name not in ('.zarray', '.zgroup', 'zarr.json'):
            continue
        meta = read_json(entry)
        require(meta.get('zarr_format') == version and (entry.name == 'zarr.json') == (version == 3),
                'Mixed or unrecognized Zarr metadata')
        key = relative.parent.as_posix().removeprefix('./')
        if key == '.':
            key = ''
        kind = meta.get('node_type') if version == 3 else ('group' if entry.name == '.zgroup' else 'array')
        properties = meta.get('attributes', {}) if version == 3 else (
            read_json(entry.with_name('.zattrs')) if entry.with_name('.zattrs').is_file() else {})
        require(isinstance(properties, dict) and key not in arrays and key not in dataset.groups,
                'Invalid or duplicate Zarr node metadata')
        if kind == 'group':
            dataset.groups[key] = attrs(properties, properties.__getitem__)
            continue
        require(kind == 'array', 'Unknown Zarr node type')
        array = zarr_array(meta, reader)
        chunk_count += prod(array.grid)
        decoded_bytes += prod(array.grid) * array.chunk_bytes
        budget(array.chunk_bytes <= MAX_CHUNK_BYTES and chunk_count <= limits['max_chunks']
               and decoded_bytes <= limits['max_decompressed_bytes'], 'Zarr chunk count or decompressed byte limit exceeded')
        arrays[key] = array
        names = meta.get('dimension_names', properties.get('_ARRAY_DIMENSIONS', properties.get('dimensions')))
        fill = array.fill.item() if version == 2 and meta.get('fill_value') is not None else None
        dataset.add(Variable(key or 'data', array.shape, dims(names, array.shape), array.dtype,
                             attrs(properties, properties.__getitem__), array.read, fill))
    for entry, relative in files:
        for parent in relative.parents:
            owner = '' if parent == Path('.') else parent.as_posix()
            if owner in arrays:
                array = arrays[owner]
                array.admit_chunk(relative.relative_to(parent).as_posix(), entry)
                break
        else:
            require(False, 'Zarr chunk has no declared array')
