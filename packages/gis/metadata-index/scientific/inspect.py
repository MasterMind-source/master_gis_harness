"""Read array headers or GeoParquet footers in the offline scientific image."""
from contextlib import contextmanager
from math import prod
from pathlib import Path
import importlib.util
import io
import json
import os
import stat
import struct
import sys

sys.path[:0] = ['/runtime', '/codec']
spec = importlib.util.spec_from_file_location('scientific_decode', '/codec/scientific-decode.py')
codec = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = codec
spec.loader.exec_module(codec)

import numpy as np
from pyproj.exceptions import CRSError
from scientific_source import (
    ATTRIBUTES, Dataset, DecodeFailure, Variable, atom, budget, dims, hdf_inventory, require, zarr_inventory,
)


class ReadBudget:
    def __init__(self, limits):
        self.bytes = limits['maxReadBytes']
        self.calls = limits['maxReadCalls']

    def charge(self, size):
        budget(0 <= size <= self.bytes and self.calls > 0, 'Scientific read budget exhausted')
        self.calls -= 1
        self.bytes -= size


def version(info):
    return ':'.join(map(str, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
                              info.st_mode, info.st_nlink)))


class BoundedFile(io.FileIO):
    def __init__(self, path, remaining, expected=None):
        super().__init__(path, 'r', opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK))
        self.remaining = remaining
        info = os.fstat(self.fileno())
        if not stat.S_ISREG(info.st_mode) or (expected is not None and version(info) != expected):
            self.close()
            require(False, 'Scientific source changed')

    def read(self, size=-1):
        self.remaining.charge(size)
        return super().read(size)

    def readinto(self, buffer):
        self.remaining.charge(memoryview(buffer).nbytes)
        return super().readinto(buffer)


class ZarrView:
    """Expose only the authorized manifest to the shared Zarr reader."""

    def __init__(self, root, path, members, remaining):
        self.root, self.path, self.members, self.remaining = root, path, members, remaining

    def __truediv__(self, name):
        return ZarrView(self.root, self.path / name, self.members, self.remaining)

    def __lt__(self, other):
        return self.path < other.path

    @property
    def name(self):
        return self.path.name

    def relative_to(self, root):
        return self.path.relative_to(root.path)

    def with_name(self, name):
        return ZarrView(self.root, self.path.with_name(name), self.members, self.remaining)

    def rglob(self, pattern):
        return (self / name for name in self.members)

    def is_symlink(self):
        return self.path.is_symlink()

    def is_dir(self):
        return self.path == self.root

    def is_file(self):
        return self.path.relative_to(self.root).as_posix() in self.members

    def stat(self):
        require(self.path.resolve(strict=True) == self.path, 'Zarr links are forbidden')
        info = self.path.lstat()
        expected = self.members[self.path.relative_to(self.root).as_posix()]
        require(stat.S_ISREG(info.st_mode) and version(info) == expected and info.st_nlink == 1,
                'Zarr member changed')
        return info

    def read_bytes(self):
        info = self.stat()
        with BoundedFile(self.path, self.remaining, version(info)) as source:
            require(Path(f'/proc/self/fd/{source.fileno()}').resolve() == self.path, 'Zarr member moved')
            data = source.read(info.st_size)
        require(len(data) == info.st_size, 'Zarr member changed while reading')
        return data


def classic_inventory(source, dataset, version):
    """Read CDF-1, CDF-2 and CDF-5 headers without loading variable data blocks."""
    wide = version == 5
    types = {i: np.dtype(t) for i, t in enumerate(
        ('i1', 'S1', '>i2', '>i4', '>f4', '>f8', 'u1', '>u2', '>u4', '>i8', '>u8'), 1)}

    def read(size):
        result = source.read(size)
        require(len(result) == size, 'Incomplete NetCDF data')
        return result

    def integer(size=None):
        return int.from_bytes(read(size or (8 if wide else 4)), 'big')

    def name():
        size = integer()
        budget(0 < size <= 256, 'NetCDF name exceeds metadata budget')
        return read((size + 3) // 4 * 4)[:size].decode('utf-8')

    def section(tag, maximum):
        actual, count = integer(4), integer()
        require(actual == tag or actual == count == 0, 'Invalid NetCDF header section')
        budget(count <= maximum, 'NetCDF header entry limit exceeded')
        return range(count)

    def attributes():
        fields = {}
        for _ in section(12, 512):
            key, dtype, count = name(), types[integer(4)], integer()
            length = count * dtype.itemsize
            if key not in ATTRIBUTES:
                source.seek((length + 3) // 4 * 4, io.SEEK_CUR)
                continue
            budget(length <= 2**16, 'NetCDF attribute exceeds metadata budget')
            raw = read((length + 3) // 4 * 4)[:length]
            value = raw.rstrip(b'\0') if dtype.kind == 'S' else np.frombuffer(raw, dtype)
            fields[key] = atom(value[0] if dtype.kind != 'S' and count == 1 else value)
        return fields

    records = integer()
    dimensions = [(name(), integer()) for _ in section(10, 512)]
    dataset.groups[''] = attributes()
    variables = []
    for _ in section(11, 512):
        key, rank = name(), integer()
        budget(rank <= 8, 'NetCDF rank exceeds metadata budget')
        axes = [dimensions[integer()] for _ in range(rank)]
        meta, dtype, size, begin = attributes(), types[integer(4)], integer(), integer(4 if version == 1 else 8)
        record = bool(axes and not axes[0][1])
        shape = tuple(length or records for _, length in axes)
        variables.append((key, axes, meta, dtype, size, begin, record, shape))

    rec_sizes = [size for _, _, _, _, size, _, record, _ in variables if record]
    stride = sum(rec_sizes)

    def reader(dtype, begin, record, shape, record_bytes):
        def read_axis(key):
            require(len(key) == 1 and len(shape) == 1, 'Expected one coordinate dimension')
            size = shape[0]
            if not record or record_bytes == dtype.itemsize:
                source.seek(begin)
                return np.frombuffer(read(size * dtype.itemsize), dtype)
            # A record coordinate lives beside other record variables. Read each value alone.
            result = np.empty(size, dtype=dtype)
            for i in range(size):
                source.seek(begin + i * record_bytes)
                result[i] = np.frombuffer(read(dtype.itemsize), dtype)[0]
            return result
        return read_axis

    for key, axes, meta, dtype, _, begin, record, shape in variables:
        record_bytes = stride if len(rec_sizes) > 1 else prod(shape[1:]) * dtype.itemsize
        names = dims([axis for axis, _ in axes], shape)
        dataset.add(Variable(key, shape, names, dtype, meta, reader(dtype, begin, record, shape, record_bytes)))


@contextmanager
def open_header(request):
    dataset, limits = Dataset(), request['limits']
    remaining = ReadBudget(limits)
    if request['format'] == 'zarr':
        root = Path('/dataset')
        view = ZarrView(root, root, request['members'], remaining)
        zarr_inventory(view, dataset, {
            'max_chunks': limits['maxMembers'], 'max_decompressed_bytes': limits['maxDecompressedBytes'],
        })
        yield dataset, ('zarr-v3' if (view / 'zarr.json').is_file() else 'zarr-v2')
        return

    with BoundedFile('/dataset', remaining, request['version']) as source:
        magic = source.read(4)
        if request['format'] == 'netcdf' and magic in (b'CDF\x01', b'CDF\x02', b'CDF\x05'):
            classic_inventory(source, dataset, magic[3])
            yield dataset, f'cdf-{magic[3]}'
        else:
            import h5py

            source.seek(0)
            with h5py.File(source, 'r', rdcc_nbytes=min(limits['maxDecompressedBytes'], 2**20)) as file:
                hdf_inventory(file, dataset, netcdf4=request['format'] == 'netcdf')
                for obj in dataset.variables.values():
                    if obj.read.__self__.chunks is not None:
                        budget(prod(obj.read.__self__.chunks) * obj.dtype.itemsize <= limits['maxDecompressedBytes'],
                               'HDF5 chunk exceeds decompression limit')
                yield dataset, ('netcdf4' if request['format'] == 'netcdf' else 'hdf5')


def axis_extent(coord, role, crs, limits, coordinate_budget):
    if coord is None or len(coord.shape) != 1 or not codec.numeric(coord):
        return 'unknown'
    limit = min(limits['maxCoordinateBytes'], coordinate_budget[0])
    size = coord.shape[0]
    if size * 8 > limit:
        return (codec.regular_axis(coord, size, limit, role, crs, extent_only=True)
                if crs is not None and role in ('X', 'Y') else 'unknown')
    coordinate_budget[0] -= size * 8
    variable = getattr(coord.read, '__self__', None)
    chunks = getattr(variable, 'chunks', None)
    if chunks is not None and hasattr(variable, 'id'):
        decoded = ((size + chunks[0] - 1) // chunks[0]) * chunks[0] * coord.dtype.itemsize
        if decoded > coordinate_budget[1]:
            return 'unknown'
        coordinate_budget[1] -= decoded
    if crs is not None and role in ('X', 'Y'):
        return codec.regular_axis(coord, size, limit, role, crs, extent_only=True)
    values = codec.axis_values(coord, limit)
    return [float(values.min()), float(values.max())]


def inspect_geoparquet(request):
    import pyarrow.parquet as pq
    from pyproj import CRS
    from scientific_geoparquet import geometry_fields

    limits = request['limits']
    maximum = min(limits['maxReadBytes'], limits['maxDecompressedBytes'])
    with BoundedFile('/dataset', ReadBudget(limits), request['version']) as source:
        size = os.fstat(source.fileno()).st_size
        require(size >= 12 and source.read(4) == b'PAR1', 'Invalid Parquet header')
        source.seek(-8, io.SEEK_END)
        footer = source.read(8)
        length = int.from_bytes(footer[:4], 'little')
        require(footer[4:] == b'PAR1' and 0 < length <= size - 12, 'Invalid Parquet footer')
        budget(length <= maximum, 'Parquet footer exceeds the metadata budget')
        with pq.ParquetFile(source, thrift_string_size_limit=maximum, thrift_container_size_limit=maximum,
                            pre_buffer=False, arrow_extensions_enabled=False) as file:
            budget(file.num_row_groups <= limits['maxMembers'], 'Parquet row group limit exceeded')
            metadata, columns = geometry_fields(file)
            primary = metadata['primary_column']
            geometry = columns[primary]
            encoded_crs = geometry.get('crs', 'OGC:CRS84')
            crs = codec.crs_text(CRS.from_user_input(encoded_crs)) if encoded_crs is not None else None
            bounds = geometry.get('bbox')
            extent = [bounds[0], bounds[1], bounds[len(bounds)//2], bounds[len(bounds)//2+1]] if bounds and crs else None
            types = geometry['geometry_types']
            return {'name': primary, 'crs': crs, 'extent': extent, 'featureCount': file.metadata.num_rows,
                    'geometryType': types[0] if len(types) == 1 else None,
                    'fields': [{'name': f.name, 'type': str(f.type) if len(str(f.type)) <= 64 else 'complex',
                                'nullable': f.nullable} for f in file.schema_arrow if f.name not in columns]}


def inspect(request):
    if request['format'] == 'geoparquet':
        return inspect_geoparquet(request)
    with open_header(request) as (dataset, storage):
        limits = request['limits']
        coordinate_budget = [limits['maxCoordinateBytes'], limits['maxDecompressedBytes']]
        variables = []
        coordinates = {}
        for name, var in sorted(dataset.variables.items()):
            try:
                axes = codec.find_axes(dataset, var)
            except DecodeFailure as error:
                if error.code != 'AMBIGUOUS_FORMAT_REQUEST':
                    raise
                axes = {}
            x, y = (axes.get(axis, (None, None))[1] for axis in ('X', 'Y'))
            try:
                crs = codec.source_crs(dataset, var, dataset.attributes(var), x, y)
                crs_id = codec.crs_text(crs)
            except (CRSError, DecodeFailure):
                crs = crs_id = None
            extents = dict.fromkeys(('X', 'Y', 'T'))
            for axis in ('X', 'Y', 'T'):
                _, coord = axes.get(axis, (None, None))
                if coord is None:
                    continue
                key = (coord.name, axis, crs_id if axis != 'T' else None)
                if key not in coordinates:
                    coordinates[key] = axis_extent(coord, axis, crs, limits, coordinate_budget)
                extents[axis] = {
                    'name': coord.name, 'extent': coordinates[key],
                    'units': str(coord.attrs.get('units', ''))[:256] or None,
                    'calendar': str(coord.attrs.get('calendar', 'standard'))[:64] if axis == 'T' else None,
                }
            variables.append({'name': name, 'dtype': var.dtype.name, 'crs': crs_id,
                              'dimensions': [{'name': dim, 'size': size} for dim, size in zip(var.dimensions, var.shape)],
                              'axes': extents})
        return {'storage': storage, 'variables': variables}


def main():
    request = json.load(sys.stdin)
    try:
        value = inspect(request)
        encoded = json.dumps({'value': value}, allow_nan=False, separators=(',', ':'))
        budget(len(encoded.encode()) <= request['maxOutputBytes'], 'Scientific result exceeds record budget')
    except DecodeFailure as error:
        encoded = json.dumps({'code': error.code})
    except (OSError, ValueError, TypeError, OverflowError, KeyError, RuntimeError, EOFError, struct.error, CRSError):
        encoded = '{"code":"INVALID_SCIENTIFIC_DATASET"}'
    print(encoded)


if __name__ == '__main__':
    main()
