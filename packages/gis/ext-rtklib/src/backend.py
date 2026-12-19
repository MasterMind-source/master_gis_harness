"""Validate approved RINEX inputs and read the selected RTKLIB solution."""
from bisect import bisect_left
from datetime import datetime, timedelta
from hashlib import sha256
from math import atan2, degrees, hypot, isfinite, sin, sqrt
from pathlib import Path
import json
import re
import resource
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from recipe_snapshot import RecipeError, resolve_recipe

APP = Path(__file__).resolve().parent
PROFILE = json.loads((APP / 'backend-profile.json').read_text())
LIMITS = PROFILE['limits']
CONFIG = APP / 'gps-single.conf'
SOLVER = '/input/rnx2rtkp' if Path('/input/rnx2rtkp').is_file() else '/usr/bin/rnx2rtkp'
OBS = Path('/input/rover.05o')
NAV = Path('/input/broadcast.05n')
BASE = Path('/input/base.05o')
RESULT = Path('/output/solution.pos')
NUMBER = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[EeDd][+-]?[0-9]+)?', re.ASCII)
STATION = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,31}', re.ASCII)
REQUIRED_OPTIONS = {
    '% program': 'RTKLIB ver.2.4.3',
    '% pos mode': 'Single',
    '% elev mask': '15.0 deg',
    '% ionos opt': 'Broadcast',
    '% tropo opt': 'Saastamoinen',
    '% ephemeris': 'Broadcast',
    '% navi sys': 'GPS',
}


class Rejected(Exception):
    """Stable error code for a rejected input, deployment or result."""


def require(condition, code='INVALID_RINEX'):
    if not condition:
        raise Rejected(code)


def value(text, low=-1e13, high=1e13, code='INVALID_RINEX'):
    raw = text.strip()
    require(NUMBER.fullmatch(raw), code)
    number = float(raw.replace('D', 'E').replace('d', 'e'))
    require(isfinite(number) and low <= number <= high, code)
    return number


def integer(text, low, high, code='INVALID_RINEX'):
    raw = text.strip()
    require(raw.isascii() and raw.isdecimal(), code)
    number = int(raw)
    require(low <= number <= high, code)
    return number


def parse_date(fields, short_year=True, code='INVALID_RINEX'):
    year, month, day, hour, minute = [integer(field, 0, 2099, code) for field in fields[:5]]
    if short_year:
        require(year <= 99, code)
        year += 1900 if year >= 80 else 2000
    require(1980 <= year <= 2099, code)
    ms = value(fields[5], 0, 59.999, code) * 1000
    require(abs(ms-round(ms)) < 1e-7, code)
    seconds, ms = divmod(round(ms), 1000)
    try:
        return datetime(year, month, day, hour, minute, seconds, ms*1000)
    except ValueError as error:
        raise Rejected(code) from error


def lines(path, maximum, code):
    with path.open('rb') as file:
        data = file.read(maximum + 1)
    require(0 < len(data) <= maximum, 'BUDGET_EXCEEDED')
    require(re.fullmatch(rb'[ -~\r\n]+', data) is not None, code)
    return data.decode('ascii').splitlines()


def rinex(path, kind, base=False):
    raw = lines(path, LIMITS['maxInputBytes'], 'INVALID_RINEX')
    first = raw[0]
    require(len(first) >= 61 and first[60:].strip() == 'RINEX VERSION / TYPE', 'UNSUPPORTED_RINEX')
    require(first[:9].strip() == '2.10' and first[20] == kind, 'UNSUPPORTED_RINEX')
    require(first[40:41] == 'G' if kind == 'O' else not first[40:60].strip(), 'UNSUPPORTED_RINEX')
    header = {}
    for index, row in enumerate(raw[:128]):
        require(60 <= len(row) <= 80)
        label = row[60:].strip()
        if label == 'END OF HEADER':
            return header, raw[index+1:]
        if label in ('MARKER NAME','# / TYPES OF OBSERV','TIME OF FIRST OBS') or (base and label == 'APPROX POSITION XYZ'):
            require(label not in header)
            header[label] = row[:60]
    raise Rejected('INVALID_RINEX')


def observation_epochs(path=OBS, differential=False):
    base = path == BASE
    header, data = rinex(path, 'O', base)
    if base:
        coordinates = header.get('APPROX POSITION XYZ', '').split()
        require(len(coordinates) == 3)
        require(6e6 <= sqrt(sum(value(item, -7e6, 7e6)**2 for item in coordinates)) <= 7e6)
    station = header.get('MARKER NAME','').strip()
    require(STATION.fullmatch(station))
    codes = header.get('# / TYPES OF OBSERV','').split()
    require(len(codes) >= 2 and integer(codes[0],1,4) == len(codes)-1)
    signals = codes[1:]
    require(len(set(signals)) == len(signals) and set(signals) <= {'L1','C1','L2','P2'} and 'C1' in signals,
            'UNSUPPORTED_RINEX')
    phase_index = signals.index('L1') if 'L1' in signals else None
    if differential:
        require(phase_index is not None, 'UNSUPPORTED_RINEX')
    start = header.get('TIME OF FIRST OBS','')
    require(start[48:51] == 'GPS', 'UNSUPPORTED_RINEX')
    fields = start[:48].split()
    require(len(fields) == 6)
    first = parse_date(fields, False)
    epochs = {}
    index = 0
    previous = None
    while index < len(data):
        require(len(epochs) < LIMITS['maxEpochs'], 'BUDGET_EXCEEDED')
        line = data[index]
        if len(line) == 32 and not line[:28].strip() and line[28] == '4':
            comments = integer(line[29:32],1,16)
            require(index + comments < len(data))
            require(all(60 <= len(row) <= 80 and row[60:].strip() == 'COMMENT'
                        for row in data[index+1:index+1+comments]),'UNSUPPORTED_RINEX')
            index += comments + 1
            continue
        require(35 <= len(line) <= 80 and line[28] == '0', 'UNSUPPORTED_RINEX')
        fields = line[:26].split()
        require(len(fields) == 6)
        epoch = parse_date(fields)
        require(not previous or epoch > previous)
        count = integer(line[29:32], 1, 12)
        require(index + count < len(data) and len(line) >= 32 + count*3)
        ids = [line[i:i+3] for i in range(32,32+count*3,3)]
        require(len(set(ids)) == count and all(sat.startswith('G') for sat in ids), 'UNSUPPORTED_RINEX')
        for sat in ids:
            integer(sat[1:],1,32)
        require(not line[32+count*3:68].strip())
        if line[68:].strip():
            value(line[68:], -1, 1)
        usable = 0
        for row in data[index+1:index+1+count]:
            require(len(row) <= 80 and not row[len(signals)*16:].strip())
            for k, signal in enumerate(signals):
                field = row[k*16:k*16+16]
                if field[:14].strip():
                    if signal == 'C1':
                        value(field[:14],1e6,1e8)
                        usable += not differential or (phase_index is not None
                            and bool(row[phase_index*16:phase_index*16+14].strip()))
                    else:
                        value(field[:14])
                require(all(char in ' 0123456789' for char in field[14:]))
        epochs[epoch] = usable
        previous = epoch
        index += count+1
    require(epochs and first == next(iter(epochs)))
    require((previous - first).total_seconds() <= LIMITS['maxSpanSeconds'], 'BUDGET_EXCEEDED')
    return station, epochs


def navigation_records():
    _, data = rinex(NAV, 'N')
    count, remainder = divmod(len(data),8)
    require(remainder == 0 and count > 0)
    require(count <= LIMITS['maxNavigationRecords'],'BUDGET_EXCEEDED')
    for offset in range(0,len(data),8):
        line = data[offset]
        integer(line[:2],1,32)
        fields = line[2:22].split()
        require(len(fields) == 6 and len(line.rstrip()) <= 79)
        parse_date(fields)
        for i in range(22,79,19):
            value(line[i:i+19])
        for row_index, row in enumerate(data[offset+1:offset+8],1):
            require(not row[:3].strip() and len(row.rstrip()) <= 79)
            values = [row[i:i+19] for i in range(3,79,19)]
            for item in values[:1 if row_index == 7 else 4]:
                value(item)
            if row_index == 7:
                for item in values[1:]:
                    if item.strip():
                        value(item)
    return count


def timestamp(epoch):
    return epoch.isoformat(timespec='milliseconds')


def read_positions(station, epochs, nav_count, options, qualities, differential):
    invalid = 'OUTPUT_QC_FAILED'
    require(RESULT.is_file(),'NO_VALID_SOLUTION')
    rows = lines(RESULT,LIMITS['maxResultBytes'],invalid)
    headers = {}
    columns = False
    positions = []
    observation_times = list(epochs)
    solved = set()
    shifts = []
    previous = None
    for row in rows:
        if row.startswith('%'):
            if 'x-ecef(m)' in row:
                columns = bool(re.match(r'^%\s+GPST\s+x-ecef\(m\)\s+y-ecef\(m\)\s+z-ecef\(m\)',row))
            label,sep,text = row.partition(':')
            if sep and label.strip() in REQUIRED_OPTIONS:
                require(label.strip() not in headers,invalid)
                headers[label.strip()] = text.strip()
            continue
        if not row.strip():
            continue
        fields = row.split()
        require(len(fields) == 15,invalid)
        date = fields[0].split('/') + fields[1].split(':')
        require(len(date) == 6,invalid)
        epoch = parse_date(date,False,invalid)
        require(previous is None or previous < epoch,invalid)
        tolerance = timedelta(milliseconds=50)
        start = bisect_left(observation_times,epoch-tolerance)
        matches = [item for item in observation_times[start:start+2] if item <= epoch+tolerance]
        require(len(matches) == 1 and matches[0] not in solved,invalid)
        observed = matches[0]
        solved.add(observed)
        shifts.append(abs((epoch-observed).total_seconds()))
        quality = integer(fields[5],1,6,invalid)
        require(quality in qualities, invalid)
        sats = integer(fields[6],4,epochs[observed],invalid)
        xyz = [value(text,-7e6,7e6,invalid) for text in fields[2:5]]
        require(6e6 <= sqrt(sum(x*x for x in xyz)) <= 7e6,invalid)
        diagonal = [value(text,0,1e5,invalid) for text in fields[7:10]]
        cross = [value(text,-1e5,1e5,invalid) for text in fields[10:13]]
        if differential:
            value(fields[13], -30, 30, invalid)
            value(fields[14], 0, 9999, invalid)
        else:
            require(value(fields[13],0,0,invalid) == value(fields[14],0,0,invalid),invalid)
        covariance = [diagonal[i]**2 for i in range(3)]
        covariance += [x*abs(x) for x in cross]
        positions.append({'epochGpst':timestamp(epoch),'observationEpochGpst':timestamp(observed),'ecefM':xyz,'quality':quality,'usedSatellites':sats,
                          'covarianceM2':covariance})
        previous = epoch
    require(columns and headers == options,invalid)
    require(positions,'NO_VALID_SOLUTION')
    unsolved = sorted(set(epochs) - solved)
    stats = {'station':station,'observedEpochs':len(epochs),'solvedEpochs':len(positions),
             'unsolvedEpochs':len(unsolved),'navigationRecords':nav_count,
             'firstObservedGpst':timestamp(next(iter(epochs))),'lastObservedGpst':timestamp(next(reversed(epochs))),
             'firstSolutionGpst':positions[0]['epochGpst'],'lastSolutionGpst':positions[-1]['epochGpst'],
             'minimumUsedSatellites':min(row['usedSatellites'] for row in positions),
             'maximumUsedSatellites':max(row['usedSatellites'] for row in positions),
             'firstEcefM':positions[0]['ecefM'],'maximumEpochShiftSeconds':max(shifts)}
    result = {'statistics':stats,'positions':positions,'unsolvedGpst':[timestamp(item) for item in unsolved],
              'covarianceOrder':['xx','yy','zz','xy','yz','zx']}
    Path('/output/positions.json').write_text(json.dumps(result,allow_nan=False,separators=(',',':'))+'\n')
    return stats, positions


def solver_plan(operation, values):
    """Build the closed solver argument list and expected output headers."""
    differential = operation in ('static', 'kinematic')
    options = dict(REQUIRED_OPTIONS)
    if differential:
        elevation = int(values['elevation_deg'])
        options.update({'% pos mode': operation.capitalize(), '% elev mask': f'{elevation:.1f} deg'})
        config = Path('/output/recipe.conf')
        updates = {'pos1-posmode': operation, 'pos1-elmask': str(elevation), 'pos2-armode': 'continuous',
                   'ant2-postype': 'rinexhead'}
    elif operation in ('gps_single', 'quality_summary', 'kml_export'):
        config = CONFIG
        updates = {}
    else:
        raise RecipeError('CAPABILITY_NOT_APPROVED')
    observations = [str(OBS), str(BASE)] if differential else [str(OBS)]
    return [SOLVER, '-k', str(config), '-o', str(RESULT), *observations, str(NAV)], updates, options


def kml_coordinate(x, y, z):
    """Convert ECEF metres to WGS84 longitude and latitude."""
    a, e2 = 6378137.0, 0.0066943799901413165
    p = hypot(x, y)
    if p < 1e-6:
        return 0, 90 if z >= 0 else -90
    latitude = atan2(z, p * (1 - e2))
    for _ in range(8):
        n = a / sqrt(1 - e2 * sin(latitude)**2)
        latitude = atan2(z + e2 * n * sin(latitude), p)
    return degrees(atan2(y, x)), degrees(latitude)


def export_kml(positions):
    coordinates = ['{:.8f},{:.8f}'.format(*kml_coordinate(*row['ecefM'])) for row in positions]
    geometry = 'Point' if len(coordinates) == 1 else 'LineString'
    content = f'<{geometry}><altitudeMode>clampToGround</altitudeMode><coordinates>{" ".join(coordinates)}</coordinates></{geometry}>'
    RESULT.with_name('solution.kml').write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">'
        '<Placemark>' + content + '</Placemark></kml>\n')


def worker():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for which, limit in ((resource.RLIMIT_AS,as_limit),(resource.RLIMIT_CPU,LIMITS['cpuSeconds']),
                         (resource.RLIMIT_FSIZE,LIMITS['maxResultBytes']),(resource.RLIMIT_CORE,0)):
        resource.setrlimit(which,(limit,limit))
    require(sha256(CONFIG.read_bytes()).hexdigest() == PROFILE['configSha256'],'BACKEND_UNAVAILABLE')
    identity = {'python':'.'.join(str(part) for part in sys.version_info[:3]),'version':PROFILE['version']}
    if sys.argv[1:] == ['--probe']:
        run = subprocess.run([SOLVER,'-?'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,check=False)
        require(run.returncode == 0 and b'usage: rnx2rtkp' in run.stderr,'BACKEND_UNAVAILABLE')
        return {'status':'ready',**identity}
    operation, values, recipe = resolve_recipe(json.load(sys.stdin).get('recipe'))
    argv, updates, options = solver_plan(operation, values)
    differential = bool(updates)
    station, epochs = observation_epochs(differential=differential)
    nav = navigation_records()
    if differential:
        base_station, base_epochs = observation_epochs(BASE, differential=True)
        require(base_station != station and any(usable >= 4 and base_epochs.get(epoch, 0) >= 4
                                                for epoch, usable in epochs.items()), 'INVALID_RINEX')
        original = dict(line.split('=', 1) for line in CONFIG.read_text().splitlines())
        original.update(updates)
        Path(argv[2]).write_text(''.join(f'{key}={value}\n' for key, value in original.items()))
    run = subprocess.run(argv, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=False)
    require(run.returncode == 0,'BACKEND_FAILED')
    stats, positions = read_positions(station, epochs, nav, options, {1, 2} if differential else {5}, differential)
    if operation == 'quality_summary':
        summary = {'statistics': stats,
                   'solutionFraction': stats['solvedEpochs'] / stats['observedEpochs'],
                   'qualityCounts': {'5': len(positions)}}
        RESULT.with_name('quality.json').write_text(json.dumps(summary, allow_nan=False) + '\n')
    elif operation == 'kml_export':
        export_kml(positions)
    return {'status':'ok','statistics':stats,'recipe':recipe,**identity}


if __name__ == '__main__':
    try:
        reply = worker()
    except (Rejected, RecipeError) as error:
        reply = {'status':'error','code':str(error)}
    except (OSError,MemoryError,OverflowError,KeyError,TypeError,ValueError):
        reply = {'status':'error','code':'BACKEND_FAILED'}
    print(json.dumps(reply,allow_nan=False))
