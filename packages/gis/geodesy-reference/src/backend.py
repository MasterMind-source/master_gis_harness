"""Evaluate an authorized native NOAA GEOID18 grid inside the isolated worker."""
from hashlib import file_digest
import json
from math import floor, isfinite
from pathlib import Path
import resource
import struct
import sys


sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
HEADER = struct.Struct('<ddddiii')
ROW = struct.Struct('<6f')


class Rejected(Exception):
    """A bounded evaluator failure reported to the host."""


def natural_center(values, fraction):
    """Evaluate the central interval of a uniform six-knot natural spline."""
    right = [6*(values[i+1] - 2*values[i] + values[i-1]) for i in range(1,5)]
    diagonal = [4.0]*4
    for index in range(1,4):
        factor = 1 / diagonal[index-1]
        diagonal[index] -= factor
        right[index] -= factor * right[index-1]
    for index in range(3,-1,-1):
        following = right[index+1] if index < 3 else 0
        right[index] = (right[index]-following)/diagonal[index]
    left, upper = 1-fraction, fraction
    return (left*values[2]+upper*values[3]
            + ((left**3-left)*right[1]+(upper**3-upper)*right[2])/6)


def evaluate(grid, latitude, longitude, layout):
    (south, west, dy, dx, rows, columns, kind) = HEADER.unpack(grid.read(HEADER.size))
    expected = (layout['south'],layout['westEastDegrees'],layout['stepLat'],layout['stepLon'],
                layout['rows'],layout['columns'],1)
    if (south,west,dy,dx,rows,columns,kind) != expected:
        raise Rejected('GRID_FORMAT')
    if layout["geoidScale"] == 0 or south + (rows - 1) * dy > 90 or (columns - 1) * dx > 360:
        raise Rejected("INVALID_PROFILE")
    x = ((longitude % 360)-west)/dx
    y = (latitude-south)/dy
    column,row = floor(x),floor(y)
    # A full 6x6 interior window is required. No extrapolation or edge fallback.
    if not (3 <= column < columns-3 and 3 <= row < rows-3):
        raise Rejected('GRID_COVERAGE')
    values = []
    for index in range(row-2,row+4):
        grid.seek(HEADER.size+4*(index*columns+column-2))
        knots = ROW.unpack(grid.read(ROW.size))
        if any(not isfinite(value) or not -150 <= value <= 150 for value in knots):
            raise Rejected('GRID_NODATA')
        values.append(natural_center(knots,x-column))
    return natural_center(values,y-row)


def main():
    resource.setrlimit(resource.RLIMIT_CPU,(LIMITS['cpuSeconds'],LIMITS['cpuSeconds']+1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    resource.setrlimit(resource.RLIMIT_FSIZE,(LIMITS['maxResultBytes'],LIMITS['maxResultBytes']))
    if sys.implementation.name != 'cpython' or '.'.join(map(str,sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready',python=PROFILE['python'])
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    request = json.loads(Path('/input/request.json').read_text())
    settings = select_profile()
    if request.keys() != {'latitude','longitude','frame','coordinateEpoch','verticalDatum'}:
        raise Rejected('GRID_FORMAT')
    if any(request[key] != settings[key] for key in ('frame', 'coordinateEpoch', 'verticalDatum')):
        raise Rejected('FRAME_MISMATCH')
    latitude,longitude = request['latitude'],request['longitude']
    if not (isfinite(latitude) and isfinite(longitude) and -90 <= latitude <= 90 and -180 <= longitude <= 180):
        raise Rejected('GRID_COVERAGE')
    path = Path('/input/g2018u4.bin')
    with path.open('rb') as grid:
        expected_size = HEADER.size + 4 * settings['rows'] * settings['columns']
        if (path.stat().st_size != expected_size or expected_size > LIMITS['maxInputBytes']
                or file_digest(grid,'sha256').hexdigest() != settings['gridSha256']):
            raise Rejected('GRID_FORMAT')
        grid.seek(0)
        separation = evaluate(grid, latitude, longitude, settings) * settings['geoidScale'] + settings['geoidOffsetM']
    with Path('/output/records.json').open('x',encoding='utf-8') as out:
        json.dump(dict(rows=[dict(geoidHeightM=separation)]),out,separators=(',',':'),allow_nan=False)
    return dict(status='ok',matched=1)


if __name__ == '__main__':
    try:
        reply = main()
    except (Rejected, ProfileRefusal) as error:
        reply = dict(status='error',code=str(error))
    except (ValueError,TypeError,struct.error):
        reply = dict(status='error',code='GRID_FORMAT')
    except (RuntimeError,OSError):
        reply = dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(reply,separators=(',',':'),allow_nan=False))
