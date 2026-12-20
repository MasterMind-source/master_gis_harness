"""Frame bounded RINEX 2.11 GPS records and verify their projection through GeoRinex."""
from datetime import datetime
from decimal import Decimal, InvalidOperation
from hashlib import file_digest, sha256
from math import isfinite
from pathlib import Path
import json
import re
import resource
import sys
import warnings

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
RUNTIME = Path('/runtime')
INPUT = Path('/input/source.21o')
FILTERED = Path('/tmp/inspected.21o')
TICKS = 10_000_000
EPOCH = datetime(1970, 1, 1)
NUMERIC = re.compile(r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)',re.ASCII)
SATELLITE = re.compile(r'G\s?[1-9]|G(?:0[1-9]|[12][0-9]|3[012])',re.ASCII)
CODE = re.compile(r'[CLDSP][1-9]',re.ASCII)
STATION = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,31}',re.ASCII)


class Rejected(Exception):
    """Stable refusal code for invalid input, deployment or backend output."""


def require(condition, code='INVALID_RINEX'):
    if not condition:
        raise Rejected(code)


def integer(text, low, high):
    text = text.strip()
    require(text.isascii() and text.isdecimal())
    value = int(text)
    require(low <= value <= high)
    return value


def numeric(text):
    text = text.strip()
    require(NUMERIC.fullmatch(text))
    value = float(text)
    require(isfinite(value))
    return value


def seconds_ticks(text):
    text = text.strip()
    require(NUMERIC.fullmatch(text))
    try:
        number = Decimal(text)*TICKS
        require(number == number.to_integral_value() and 0 <= number <= 86400*TICKS)
        return int(number)
    except InvalidOperation as error:
        raise Rejected('INVALID_RINEX') from error


def timestamp(fields, short=False):
    require(len(fields) == 6)
    year = integer(fields[0],0 if short else 1980,99 if short else 2099)
    if short:
        year += 2000 if year < 80 else 1900
    month = integer(fields[1],1,12)
    day = integer(fields[2],1,31)
    hour = integer(fields[3],0,23)
    minute = integer(fields[4],0,59)
    ticks = seconds_ticks(fields[5])
    require(ticks < 60*TICKS,'UNSUPPORTED_RINEX')
    try:
        anchor = datetime(year,month,day,hour,minute)
    except ValueError as error:
        raise Rejected('INVALID_RINEX') from error
    difference = anchor-EPOCH
    raw = anchor.isoformat()[:-2]+f'{ticks//TICKS:02d}.{ticks%TICKS:07d}'
    return (difference.days*86400+difference.seconds)*TICKS+ticks,raw


def platform_runtime():
    code = 'BACKEND_UNAVAILABLE'
    manifest = RUNTIME/'runtime-manifest.json'
    require(manifest.is_file() and not manifest.is_symlink() and manifest.stat().st_size < 2_000_000,code)
    raw = manifest.read_bytes()
    require(sha256(raw).hexdigest() == PROFILE['runtimeManifestSha256'],code)
    expected = json.loads(raw)['files']
    seen = set()
    total = 0
    for path in RUNTIME.rglob('*'):
        require(not path.is_symlink(),code)
        if path.is_dir() or path == manifest:
            continue
        relative = str(path.relative_to(RUNTIME))
        require(path.is_file() and relative in expected and len(seen)<LIMITS['maxRuntimeFiles'],code)
        total += path.stat().st_size
        require(total <= LIMITS['maxRuntimeBytes'],code)
        with path.open('rb') as stream:
            require(file_digest(stream,'sha256').hexdigest()==expected[relative],code)
        seen.add(relative)
    require(seen == set(expected),code)
    sys.path.insert(0,str(RUNTIME))
    import georinex
    require(georinex.__version__ == PROFILE['version'],code)
    return georinex


def read_header(rows):
    first = rows[0]
    require(len(first)>=61 and first[60:].strip()=='RINEX VERSION / TYPE','UNSUPPORTED_RINEX')
    require(first[:9].strip()=='2.11' and first[20]=='O' and first[40]=='G','UNSUPPORTED_RINEX')
    fields = {}
    code_count = 0
    codes = []
    end = None
    for index,line in enumerate(rows[:128]):
        require(60 <= len(line) <= 80)
        label = line[60:].strip()
        if label == 'END OF HEADER':
            end = index+1
            break
        if label == '# / TYPES OF OBSERV':
            if not codes:
                code_count = integer(line[:6],1,18)
            else:
                require(not line[:6].strip() and len(codes)<code_count)
            codes.extend(line[6:60].split())
        if label in ('INTERVAL','MARKER NAME','TIME OF FIRST OBS'):
            require(label not in fields)
            fields[label] = line[:60]
    require(end is not None and len(codes)==code_count and code_count>0)
    require(len(set(codes))==code_count and all(CODE.fullmatch(code) for code in codes),'UNSUPPORTED_RINEX')
    station = fields.get('MARKER NAME','').strip()
    require(STATION.fullmatch(station))
    start = fields.get('TIME OF FIRST OBS','')
    require(start[48:51]=='GPS','UNSUPPORTED_RINEX')
    first_tick,_ = timestamp(start[:48].split())
    interval = seconds_ticks(fields['INTERVAL'][:10]) if 'INTERVAL' in fields else None
    require(interval is None or interval>0)
    return end,codes,first_tick,station,interval


def read_observations(rows, index, codes):
    header = rows[index]
    require(32 <= len(header) <= 80)
    flag = header[28]
    count = integer(header[29:32],1,32)
    if flag == '4':
        require(not header[:28].strip() and not header[32:].strip(),'UNSUPPORTED_RINEX')
        comments = rows[index+1:index+1+count]
        require(len(comments)==count and all(60<=len(line)<=80 and line[60:].strip()=='COMMENT' for line in comments),
                'UNSUPPORTED_RINEX')
        return None,index+1+count
    require(flag in '01','UNSUPPORTED_RINEX')
    epoch,raw = timestamp(header[:26].split(),True)
    sat_rows = (count+11)//12
    satellites = []
    for offset in range(sat_rows):
        require(index+offset<len(rows))
        line = rows[index+offset]
        length = min(12,count-len(satellites))
        require(32+length*3<=len(line)<=80)
        if offset:
            require(not line[:32].strip() and not line[32+length*3:].strip())
        else:
            require(not line[32+length*3:68].strip())
            if line[68:].strip():
                numeric(line[68:])
        for k in range(32,32+length*3,3):
            label = line[k:k+3]
            require(SATELLITE.fullmatch(label),'UNSUPPORTED_RINEX')
            satellites.append(f'G{int(label[1:]):02d}')
    require(len(set(satellites))==count)
    cursor = index+sat_rows
    present = {}
    lli_present = 0
    bit0 = 0
    for satellite in satellites:
        present[satellite] = set()
        for first_code in range(0,len(codes),5):
            require(cursor<len(rows))
            line = rows[cursor]
            cursor += 1
            used = min(5,len(codes)-first_code)
            require(len(line)<=80 and not line[used*16:].strip())
            for k in range(used):
                field = line[k*16:k*16+16].ljust(16)
                observed = bool(field[:14].strip()) and numeric(field[:14]) != 0
                if observed:
                    present[satellite].add(codes[first_code+k])
                lli,ssi = field[14:]
                require(lli in ' 01234567' and ssi in ' 0123456789')
                if observed and lli!=' ' and codes[first_code+k].startswith('L'):
                    lli_present += 1
                    bit0 += int(int(lli)&1)
    return (epoch,raw,satellites,present,lli_present,bit0,flag),cursor


def scan(maximum):
    with INPUT.open('rb') as file:
        data = file.read(LIMITS['maxInputBytes']+1)
    require(0<len(data)<=LIMITS['maxInputBytes'],'BUDGET_EXCEEDED')
    require(re.fullmatch(rb'[ -~\r\n]+',data))
    rows = data.decode('ascii').splitlines()
    require(rows)
    start,codes,first,station,interval = read_header(rows)
    samples = []
    flags4 = 0
    index = start
    with FILTERED.open('x') as file:
        for line in rows[:start]:
            file.write(line+'\n')
        while index<len(rows) and len(samples)<maximum:
            record,end = read_observations(rows,index,codes)
            if record is None:
                flags4 += 1
            else:
                require(not samples or record[0]>samples[-1][0])
                samples.append(record)
                for line in rows[index:end]:
                    file.write(line+'\n')
            index = end
    require(samples and first==samples[0][0])
    # A trailing comment alone does not turn a complete epoch scan into a prefix.
    while index<len(rows) and len(rows[index])>=29 and rows[index][28]=='4':
        _,index = read_observations(rows,index,codes)
        flags4 += 1
    return codes,station,interval,samples,flags4,index==len(rows)


def project(backend,codes,station,interval,samples,flags4,complete):
    import numpy as np

    with warnings.catch_warnings():
        warnings.filterwarnings('ignore',category=FutureWarning,module=r'georinex\..*')
        decoded = backend.load(FILTERED,fast=False)
    qc = 'OUTPUT_QC_FAILED'
    sat_union = {sat for _,_,sats,*_ in samples for sat in sats}
    require(decoded.attrs.get('time_system')=='GPS' and decoded.sizes.get('time')==len(samples),qc)
    require(set(decoded.sv.values.tolist()) == sat_union,qc)
    ticks = decoded.time.values.astype('datetime64[us]').astype('int64').tolist()
    require(all(abs(parsed*10-raw[0])<=10 for parsed,raw in zip(ticks,samples,strict=True)),qc)
    satellites = decoded.sv.values.tolist()
    accumulated = []
    for code in codes:
        expected_presence = [[code in raw[3].get(sat, ()) for sat in satellites] for raw in samples]
        if code in decoded:
            values = decoded[code].transpose('time', 'sv').values
            require(not np.isinf(values).any(), qc)
            present = (np.isfinite(values) & (values != 0)).tolist()
        else:
            present = [[False] * len(satellites) for _ in samples]
        require(present == expected_presence, qc)
        accumulated.append(sum(sum(row) for row in expected_presence))
    satellite_epochs = sum(len(raw[2]) for raw in samples)
    available = sum(accumulated)
    expected = satellite_epochs*len(codes)
    deltas = [second[0]-first[0] for first,second in zip(samples,samples[1:])]
    irregular = sum(value!=interval for value in deltas) if deltas and interval is not None else None
    lli_present = sum(raw[4] for raw in samples)
    bit0 = sum(raw[5] for raw in samples)
    power = sum(raw[6]=='1' for raw in samples)
    stats = {
        'station':station,'rinexVersion':'2.11','timeScale':'GPS',
        'firstEpochGps':samples[0][1],'lastEpochGps':samples[-1][1],
        'declaredIntervalSeconds':None if interval is None else interval/TICKS,
        'epochsScanned':len(samples),'complete':complete,'totalEpochs':len(samples) if complete else None,
        'stopReason':'EOF' if complete else 'EPOCH_LIMIT','satellitesSeen':len(sat_union),
        'satelliteEpochs':satellite_epochs,'observationsPresent':available,'observationsMissing':expected-available,
        'irregularIntervals':irregular,'phaseLliFields':lli_present,'phaseLossOfLockBit0':bit0,
        'powerFailureEpochs':power,'commentEvents':flags4,
    }
    checks = {
        'headerConsistency':'PASS','epochSequence':'WARN' if power else 'PASS',
        'missingObservations':'PASS' if available==expected else 'WARN',
        'intervalConsistency':'UNKNOWN' if irregular is None else 'WARN' if irregular else 'PASS',
        'lossOfLockIndicators':'WARN' if bit0 else 'PASS' if lli_present else 'UNKNOWN',
    }
    details = {
        'statistics':stats,'checks':checks,
        'observations':[{'code':code,'present':present,'missing':satellite_epochs-present}
                        for code,present in zip(codes,accumulated,strict=True)],
        'minimumIntervalSeconds':min(deltas)/TICKS if deltas else None,
        'maximumIntervalSeconds':max(deltas)/TICKS if deltas else None,
        'satellites':sorted(sat_union),
    }
    return details


def worker():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for which,limit in ((resource.RLIMIT_AS,as_limit),(resource.RLIMIT_CPU,LIMITS['cpuSeconds']),
                        (resource.RLIMIT_FSIZE,LIMITS['maxResultBytes']),(resource.RLIMIT_CORE,0)):
        resource.setrlimit(which,(limit,limit))
    require(sys.version_info[:2]==(3,14),'BACKEND_UNAVAILABLE')
    backend = platform_runtime()
    identity = {'python':'.'.join(str(part) for part in sys.version_info[:3]),'version':backend.__version__}
    if sys.argv[1:] == ['--probe']:
        return {'status':'ready',**identity}
    require(len(sys.argv)==2,'INVALID_REQUEST')
    requested = integer(sys.argv[1],1,LIMITS['maxEpochs'])
    detail = project(backend, *scan(requested))
    Path('/output/inspection.json').write_text(json.dumps(detail, allow_nan=False, separators=(',', ':')) + '\n')
    return {'status': 'ok', 'statistics': detail['statistics'], 'checks': detail['checks'], **identity}


if __name__ == '__main__':
    try:
        reply = worker()
    except Rejected as error:
        reply = {'status':'error','code':str(error)}
    except (OSError,MemoryError,ImportError,ValueError,TypeError):
        reply = {'status':'error','code':'BACKEND_FAILED'}
    print(json.dumps(reply,allow_nan=False))
