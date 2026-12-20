"""Generate local COG and multi-geometry GeoParquet fixtures with the sci image wheels."""
import ctypes as c
import json
from pathlib import Path
import sys

from affine import Affine
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from pyproj import CRS
import shapely

import scientific_cog as cog
import scientific_grid as grid


def create_cog(root, name, count, overviews, *, nodata=-9999, first_row=None):
    create_copy = grid.bind('GDALCreateCopy', grid.P, grid.P, grid.S, grid.P, grid.I, grid.STRINGS, grid.P, grid.P)
    grid.configure()
    width, height = 512, 384
    with grid.create_grid(b'', b'MEM', width, height, count, np.dtype('int16'),
                          Affine(20, 0, 1000, 0, -20, 9000), CRS.from_epsg(3857), nodata) as data:
        for index in range(1, count + 1):
            cog.set_description(grid.get_band(data, index), ('temperature', 'wind', 'quality')[index - 1].encode())
            values = np.full((height, width), 30 + index, dtype='int16')
            if index == 3:
                values[:, :256] = 1
                values[:, 256:] = 8
            if first_row:
                samples = first_row[index - 1]
                values[0, :len(samples)] = samples
            grid.write_band(data, index, values)
        options = (c.c_char_p * 5)(b'BLOCKSIZE=128', b'COMPRESS=DEFLATE', b'RESAMPLING=NEAREST',
                                   b'OVERVIEWS=AUTO' if overviews else b'OVERVIEWS=NONE', None)
        result = create_copy(grid.driver(b'COG'), bytes(root / name), data, 0, options, None, None)
        if not result:
            raise RuntimeError('Cannot generate fixture COG')
        grid.checked(grid.close(result), 'Cannot close fixture')


def generate(root):
    create_cog(root, 'scene.cog.tif', 3, True)
    create_cog(root, 'single.cog.tif', 1, False)
    create_cog(root, 'qa.cog.tif', 2, False, nodata=0, first_row=[[31, 32, 33], [0, 1, 255]])
    source_crs = CRS.from_epsg(4326).to_json_dict()
    fields = {'version': '1.1.0', 'primary_column': 'geom', 'columns': {
        'geom': {'encoding': 'WKB', 'geometry_types': ['Point'], 'crs': source_crs, 'bbox': [20, 10, 22, 12]},
        'alternate': {'encoding': 'WKB', 'geometry_types': ['Point'], 'crs': source_crs},
    }}
    data = pa.table({'label': ['one', 'two', 'three'], 'value': [1, 2, 3],
                     'geom': shapely.to_wkb(shapely.points([20, 21, 22], [10, 11, 12])),
                     'alternate': shapely.to_wkb(shapely.points([25, 26, 27], [15, 16, 17]))})
    pq.write_table(data.replace_schema_metadata({b'geo': json.dumps(fields).encode()}), root / 'places.parquet')


if __name__ == '__main__':
    generate(Path(sys.argv[1]))
