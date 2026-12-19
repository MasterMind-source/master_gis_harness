"""Pair coastal acquisition times with eligible NOAA six-minute gauge records."""

from runpy import run_path
from bisect import bisect_left
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys


QUANTUM = Decimal('0.000001')
DATE = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}')
NUMERIC = re.compile(r'[+-]?[0-9]{1,4}(?:\.[0-9]{1,6})?')
FLAGS = re.compile(r'(?:[01],){3}[01]')


class Rejected(Exception):
    """A bounded worker error visible to the host."""


def plain(value):
    rounded = value.quantize(QUANTUM, rounding=ROUND_HALF_EVEN)
    return format(rounded.copy_abs() if not rounded else rounded, 'f')


def parse_time(value):
    if not isinstance(value, str) or not DATE.fullmatch(value):
        raise Rejected('SERIES_TIME_INVALID')
    try:
        result = datetime.fromisoformat(value)
    except ValueError:
        raise Rejected('SERIES_TIME_INVALID') from None
    if result.minute % MINUTES:
        raise Rejected('SERIES_TIME_INVALID')
    return result


def number(value):
    if not isinstance(value, str) or not NUMERIC.fullmatch(value):
        raise Rejected('WATER_LEVEL_INVALID')
    return Decimal(value)


def distinct_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise Rejected('SOURCE_FORMAT')
    return result


def read_gauge(station_id):
    try:
        document = json.loads(Path('/input/gauge.json').read_text(encoding='utf-8-sig'), object_pairs_hook=distinct_fields)
    except (UnicodeError, ValueError, RecursionError):
        raise Rejected('SOURCE_FORMAT') from None
    if not isinstance(document, dict) or not isinstance(document.get('metadata'), dict) or not isinstance(document.get('data'), list):
        raise Rejected('SOURCE_FORMAT')
    metadata = document['metadata']
    if metadata.get('id') != station_id:
        raise Rejected('STATION_MISMATCH')
    name = metadata.get('name')
    if not isinstance(name, str) or not 1 <= len(name) <= 120 or any(not char.isprintable() for char in name):
        raise Rejected('SOURCE_FORMAT')
    latitude, longitude = number(metadata.get('lat')), number(metadata.get('lon'))
    if abs(latitude) > 90 or abs(longitude) > 180:
        raise Rejected('SOURCE_FORMAT')
    data = document['data']
    if not 1 <= len(data) <= LIMITS['maxRows']:
        raise Rejected('BUDGET_EXCEEDED' if data else 'SOURCE_FORMAT')
    times, records = [], []
    for row in data:
        if not isinstance(row, dict) or not {'t', 'v', 'f', 'q'} <= row.keys():
            raise Rejected('SOURCE_FORMAT')
        time = parse_time(row['t'])
        if times and time <= times[-1]:
            raise Rejected('SERIES_TIME_INVALID')
        quality, flags = row['q'], row['f']
        if quality not in ('v', 'p', '') or not isinstance(flags, str) or flags and not FLAGS.fullmatch(flags):
            raise Rejected('QUALITY_FORMAT')
        value = None if row['v'] == '' else number(row['v'])
        if value is not None and abs(value) > 1000:
            raise Rejected('WATER_LEVEL_INVALID')
        times.append(time)
        records.append(dict(utc=time.isoformat(timespec='seconds') + 'Z', levelM=None if value is None else plain(value),
                            quality=quality, flags=flags))
    return dict(id=station_id, name=name, latitude=plain(latitude), longitude=plain(longitude)), times, records


def eligible(row):
    return row['levelM'] is not None and row['quality'] == 'v' and row['flags'] == '0,0,0,0'


def match(value, times, records):
    target = datetime.fromisoformat(value[:-1])
    index = bisect_left(times, target)
    exact = index < len(times) and times[index] == target
    before = records[index] if exact else records[index - 1] if index else None
    after = records[index] if index < len(times) else None
    result = dict(utc=value, before=before, after=after, levelM=None)
    if before is None or after is None:
        return result | dict(state='OUTSIDE_SERIES'), None
    if not exact and times[index] - times[index - 1] != INTERVAL:
        return result | dict(state='GAP'), None
    if not (eligible(before) and eligible(after)):
        return result | dict(state='QUALITY_REJECTED'), None
    if exact:
        weighted = Decimal(before['levelM']) * SPAN_US
    else:
        delta = target - times[index - 1]
        elapsed = delta.seconds * 1_000_000 + delta.microseconds
        weighted = Decimal(before['levelM']) * (SPAN_US - elapsed) + Decimal(after['levelM']) * elapsed
    return result | dict(state='EXACT' if exact else 'INTERPOLATED', levelM=plain(weighted / SPAN_US)), weighted


def calculate():
    request = json.loads(Path('/input/request.json').read_text())
    station, times, records = read_gauge(request['stationId'])
    first, first_weighted = match(request['firstUtc'], times, records)
    second, second_weighted = match(request['secondUtc'], times, records)
    pair = dict(status='UNAVAILABLE', signedDeltaM=None, absoluteDeltaM=None)
    if first_weighted is not None and second_weighted is not None:
        delta_weighted = second_weighted - first_weighted
        within = abs(delta_weighted) * 1000 <= request['maxDeltaMm'] * SPAN_US
        delta = delta_weighted / SPAN_US
        pair = dict(status='WITHIN_TOLERANCE' if within else 'ABOVE_TOLERANCE',
                    signedDeltaM=plain(delta), absoluteDeltaM=plain(abs(delta)))
    payload = dict(station=station, observations=len(times), first=first, second=second, **pair)
    path = Path('/output/tide-match.json')
    data = (json.dumps(payload, ensure_ascii=True, indent=2) + '\n').encode('ascii')
    with path.open('xb') as stream:
        stream.write(data)
    checked = path.read_bytes()
    if checked != data or json.loads(checked) != payload:
        raise Rejected('OUTPUT_QC_FAILED')
    return dict(status='ok', sha256=sha256(checked).hexdigest(), bytes=len(checked))


def main():
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', build='CPython ' + PROFILE['python'] + ' standard library')
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxProductBytes'], LIMITS['maxProductBytes']))
    os.umask(0o077)
    with localcontext(prec=50):
        return calculate()


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']
    MINUTES = PROFILE['intervalMinutes']
    INTERVAL = timedelta(minutes=MINUTES)
    SPAN_US = MINUTES * 60 * 1_000_000

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    print(json.dumps(reply, separators=(',', ':')))
