"""Generate small native scientific fixtures in the bundled image."""
from pathlib import Path
import sys

import numpy as np


DATA = np.arange(48, dtype='int16').reshape(3, 2, 2, 4)
DATA[1, 1, 0, 1] = -9999
QA = np.array([[1, 2, 4, 8], [2, 4, 4, 2]], dtype='uint8')
DIMS = ('time', 'level', 'lat', 'lon')


def netcdf(path):
    import netCDF4

    with netCDF4.Dataset(path, 'w') as file:
        ds = file.createGroup('weather')
        for name, values in zip(DIMS, ([58, 59, 60], [850, 1000], [10, 11], [20, 21, 22, 23])):
            ds.createDimension(name, len(values))
            ds.createVariable(name, 'i4', (name,))[:] = values
        ds['time'].units = 'days since 2001-01-01 00:00:00'
        ds['time'].calendar = '360_day'
        ds['level'].units = 'hPa'
        data = ds.createVariable('temperature', 'i2', DIMS, fill_value=-9999, compression='zlib')
        data[:] = DATA
        data.ancillary_variables = 'quality'
        data.valid_range = np.array([0, 47], dtype='int16')
        ds.createVariable('wind', 'i2', DIMS)[:] = DATA + 2
        ds.createVariable('quality', 'u1', ('lat', 'lon'))[:] = QA


def classic(path):
    import netCDF4

    with netCDF4.Dataset(path, 'w', format='NETCDF3_CLASSIC') as ds:
        ds.createDimension('sample', 3)
        ds.createVariable('temperature', 'i2', ('sample',))[:] = [5, 7, 9]


def projected(path):
    import netCDF4

    with netCDF4.Dataset(path, 'w', format='NETCDF3_CLASSIC') as ds:
        for name, values in [('x', [500, 501, 502]), ('y', [4100, 4101])]:
            ds.createDimension(name, len(values))
            coord = ds.createVariable(name, 'i4', (name,))
            coord.units = 'km'
            coord[:] = values
        ds.createVariable('utm', 'i4').epsg_code = 32650
        data = ds.createVariable('temperature', 'i2', ('y', 'x'))
        data.grid_mapping = 'utm'
        data[:] = [[1, 2, 3], [4, 5, 6]]


def hdf5(path):
    import h5py

    with h5py.File(path, 'w') as file:
        data = file.create_dataset('temperature', data=DATA[0], chunks=(1, 2, 4), compression='gzip', fillvalue=-9999)
        data.attrs['dimensions'] = ['level', 'y', 'x']
        data.attrs['GeoTransform'] = '1000 20 0 6000 0 -20'
        data.attrs['crs'] = 'EPSG:3857'
        levels = file.create_dataset('level', data=[850, 1000])
        levels.make_scale('level')
        data.dims[0].attach_scale(levels)


def points(path):
    import h5py

    with h5py.File(path, 'w') as file:
        data = file.create_dataset('temperature', data=[5., np.nan, 9.])
        data.attrs['dimensions'] = ['sample']
        data.attrs['coordinates'] = 'longitude latitude'
        for name, values in [('longitude', [20., 21., 22.]), ('latitude', [10., 11., 12.])]:
            coord = file.create_dataset(name, data=values)
            coord.attrs['dimensions'] = ['sample']


def store(path, version):
    import zarr

    ds = zarr.open_group(path, mode='w', zarr_format=version)
    names = DIMS[2:]
    values = DATA[0, 0].copy()
    values[1, 1] = -9999
    mask = {'band': 1, 'bit_range': [1, 2], 'keep_values': [1, 2], 'reject_bits': 8, 'valid_range': [0, 4]}
    data = ds.create_array('temperature', data=values, chunks=(1, 4), fill_value=-9999, attributes={
        '_ARRAY_DIMENSIONS': names, '_FillValue': -9999, 'ancillary_variables': 'flags'})
    ds.create_array('flags', data=np.stack([np.zeros_like(QA), QA]), chunks=(1, 1, 4), attributes={
        '_ARRAY_DIMENSIONS': ('band', *names)})
    for name, values in zip(names, ([10, 11], [20, 21, 22, 23])):
        ds.create_array(name, data=np.asarray(values), attributes={'_ARRAY_DIMENSIONS': (name,)})
    return data, mask


def generate(root, kind):
    root = Path(root)
    if kind == 'netcdf':
        netcdf(root / 'weather.nc4')
        classic(root / 'table.nc')
        projected(root / 'projected.nc')
        return
    hdf5(root / 'weather.h5')
    points(root / 'points.hdf5')
    store(root / 'weather.zarr', 3)
    store(root / 'v2.zarr', 2)
    import zarr

    bomb = zarr.open_group(root / 'ratio.zarr', mode='w', zarr_format=3)
    bomb.create_array('temperature', data=np.ones((1024, 1024), dtype='int16'), chunks=(1024, 1024))


if __name__ == '__main__':
    generate(sys.argv[1], sys.argv[2])
