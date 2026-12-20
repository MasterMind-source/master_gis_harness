"""Validate approved local grid points and compute bounded QGIS planar setout geometry."""
from hashlib import file_digest
from math import isfinite, radians, tau
from pathlib import Path
import json
import re
import resource
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
WORD = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,47}',re.ASCII)
GRID = re.compile(r'LOCAL:[A-Za-z0-9][A-Za-z0-9_.-]{0,47}',re.ASCII)
BINDING = Path('/usr/lib64/python3.14/site-packages/qgis/_core.so')
CORE = Path('/usr/lib64/libqgis_core.so.3.44.12')


class Rejected(Exception):
    """Stable input, backend or artifact refusal code."""


def require(condition, code='INVALID_SCHEMA'):
    if not condition:
        raise Rejected(code)


def digest(path):
    with path.open('rb') as file:
        return file_digest(file,'sha256').hexdigest()


def backend():
    require(sys.version_info[:2]==(3,14),'BACKEND_UNAVAILABLE')
    require(digest(BINDING)==PROFILE['bindingSha256'] and digest(CORE)==PROFILE['coreSha256'],'BACKEND_UNAVAILABLE')
    from qgis import _core
    from qgis.core import Qgis, QgsPointXY
    require(Path(_core.__file__).resolve()==BINDING and Qgis.QGIS_VERSION==PROFILE['version'],'BACKEND_UNAVAILABLE')
    return QgsPointXY,{'version':Qgis.QGIS_VERSION,'python':'.'.join(str(n) for n in sys.version_info[:3])}


def members(pairs):
    obj = {}
    for key,value in pairs:
        require(key not in obj)
        obj[key] = value
    return obj


def read_object(path):
    with path.open('rb') as file:
        data = file.read(LIMITS['maxInputBytes']+1)
    require(0 < len(data) <= LIMITS['maxInputBytes'],'BUDGET_EXCEEDED')
    try:
        return json.loads(data.decode('utf-8'),object_pairs_hook=members)
    except (UnicodeError,json.JSONDecodeError,RecursionError) as error:
        raise Rejected('INVALID_SCHEMA') from error


def keys(obj, *expected):
    require(isinstance(obj,dict) and set(obj) == set(expected))


def number(value, low, high, code):
    require(type(value) in (float,int) and low <= value <= high and isfinite(value),code)
    return value


def coordinate(point, point_type, *additional):
    keys(point,'id','easting_m','northing_m',*additional)
    require(isinstance(point['id'],str) and WORD.fullmatch(point['id']))
    maximum = LIMITS['maxCoordinateM']
    easting = number(point['easting_m'],-maximum,maximum,'INVALID_COORDINATE')
    northing = number(point['northing_m'],-maximum,maximum,'INVALID_COORDINATE')
    return point_type(easting,northing)


def positive_angle(angle):
    result = angle%tau
    return result if 0 < result < tau else 0.0


def calculate(point_type, input_data, approval):
    keys(input_data,'schema_version','station','backsight','targets','crs','axis_order','linear_unit',
         'angle_convention','distance_type','orientation_ref','backsight_tolerance_rad')
    require(input_data['schema_version']=='1')
    crs = input_data['crs']
    require(isinstance(crs,str) and GRID.fullmatch(crs) and input_data['axis_order']=='E_N'
            and input_data['linear_unit']=='m' and input_data['angle_convention']=='clockwise_from_grid_north'
            and input_data['distance_type']=='grid_horizontal','INVALID_REFERENCE')
    require(crs==approval.get('crs') and input_data['orientation_ref']==approval.get('orientationRef'),
            'DATASET_CONTEXT_MISMATCH')
    station = coordinate(input_data['station'],point_type)
    sight = coordinate(input_data['backsight'],point_type,'azimuth_rad')
    declared = number(input_data['backsight']['azimuth_rad'],0,tau,'INVALID_ORIENTATION')
    require(declared<tau,'INVALID_ORIENTATION')
    tolerance = number(input_data['backsight_tolerance_rad'],1e-10,0.01,'INVALID_ORIENTATION')
    baseline = station.distance(sight)
    require(LIMITS['minSightM']<=baseline<=LIMITS['maxSightM'],'DEGENERATE_STATION')
    computed_backsight = positive_angle(radians(station.azimuth(sight)))
    delta = abs(computed_backsight-declared)
    mismatch = min(delta,tau-delta)
    require(mismatch<=tolerance,'ORIENTATION_MISMATCH')
    ids = {input_data['station']['id'],input_data['backsight']['id']}
    require(len(ids)==2,'DUPLICATE_ID')
    points = input_data['targets']
    require(isinstance(points,list) and len(points)>0)
    require(len(points)<=LIMITS['maxTargets'],'BUDGET_EXCEEDED')
    output = []
    max_reconstruction = 0.0
    for point in points:
        target = coordinate(point,point_type)
        pid = point['id']
        require(pid not in ids,'DUPLICATE_ID')
        ids.add(pid)
        distance = station.distance(target)
        require(LIMITS['minSightM']<=distance<=LIMITS['maxSightM'],'INVALID_TARGET_GEOMETRY')
        azimuth_degrees = station.azimuth(target)
        azimuth = positive_angle(radians(azimuth_degrees))
        reconstructed = station.project(distance,azimuth_degrees)
        error = reconstructed.distance(target)
        require(isfinite(error) and error<=LIMITS['maxReconstructionDifferenceM'],'OUTPUT_QC_FAILED')
        max_reconstruction = max(max_reconstruction,error)
        output.append({'targetId':pid,'eastingM':target.x(),'northingM':target.y(),'distanceM':distance,
                       'azimuthRad':azimuth,'relativeAngleRad':positive_angle(azimuth-declared)})
    statistics = {'stationId':input_data['station']['id'],'backsightId':input_data['backsight']['id'],
                  'targetCount':len(output),'backsightDistanceM':baseline,'declaredBacksightAzimuthRad':declared,
                  'derivedBacksightAzimuthRad':computed_backsight,'backsightMismatchRad':mismatch,
                  'backsightToleranceRad':tolerance,'minDistanceM':min(row['distanceM'] for row in output),
                  'maxDistanceM':max(row['distanceM'] for row in output),
                  'maxReconstructionDifferenceM':max_reconstruction,'firstTarget':output[0]}
    detail = {'crs':crs,'axisOrder':'E_N','linearUnit':'m','angleUnit':'rad',
              'angleConvention':'clockwise_from_grid_north','distanceType':'grid_horizontal',
              'station':input_data['station'],'backsight':input_data['backsight'],
              'statistics':statistics,'results':output}
    return detail


def worker():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for which,limit in ((resource.RLIMIT_AS,as_limit),(resource.RLIMIT_CPU,LIMITS['cpuSeconds']),
                        (resource.RLIMIT_FSIZE,LIMITS['maxResultBytes']),(resource.RLIMIT_CORE,0)):
        resource.setrlimit(which,(limit,limit))
    point_type,identity = backend()
    if sys.argv[1:] == ['--probe']:
        origin = point_type(0,0)
        east = point_type(1,0)
        require(origin.azimuth(east)==90 and origin.distance(east)==1
                and origin.project(1,90).distance(east)<1e-12,'BACKEND_UNAVAILABLE')
        return {'status':'ready',**identity}
    detail = calculate(point_type, read_object(Path('/input/points.json')), read_object(Path('/input/approval.json')))
    Path('/output/setout.json').write_text(json.dumps(detail, allow_nan=False, separators=(',', ':')) + '\n')
    return {'status': 'ok', 'statistics': detail['statistics'], **identity}


if __name__ == '__main__':
    try:
        reply = worker()
    except Rejected as error:
        reply = {'status':'error','code':str(error)}
    except (ModuleNotFoundError,ImportError,FileNotFoundError):
        reply = {'status':'error','code':'BACKEND_UNAVAILABLE'}
    except (OSError,MemoryError,OverflowError,ValueError,TypeError):
        reply = {'status':'error','code':'BACKEND_FAILED'}
    print(json.dumps(reply,allow_nan=False))
