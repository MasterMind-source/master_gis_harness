"""Project a sealed numeric SensorThings observation batch by phenomenon time."""

from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
import json
from pathlib import Path
import platform
import re
import resource
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}')
UNIT = re.compile(r'[A-Za-z0-9][A-Za-z0-9_./%-]{0,31}')
FLAG = re.compile(r'[0-9](,[0-9]){0,11}')
STAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?'
                   r'(Z|[+-](?:0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)')
QUALITIES = {'VERIFIED', 'PROVISIONAL', 'REJECTED'}
MAPPING_KEYS = {'schema_id', 'mappingVersion', 'observationProfile', 'bindings'}
BINDING_KEYS = {'streamId', 'objectId', 'stateKey', 'unit', 'datum', 'maxAgeSeconds'}
EVENT_KEYS = {'@iot.id', 'phenomenonTime', 'result', 'Datastream', 'parameters'}
PARAMETER_KEYS = {'qualityCode', 'unit', 'datum'}


class Rejection(ValueError):
    """An error code that can be returned without exposing source content."""


def require(condition, code):
    if not condition:
        raise Rejection(code)


def closed_object(value, required, code, optional=()):
    require(isinstance(value, dict) and required <= value.keys() <= required.union(optional), code)
    return value


def identifier(value, pattern=ID, code='INVALID_MAPPING'):
    require(isinstance(value, str) and pattern.fullmatch(value), code)
    return value


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), 'INVALID_JSON')
    return value


def invalid_constant(_):
    raise Rejection('INVALID_JSON')


def read_json(path):
    try:
        return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique_object,
                          parse_float=Decimal, parse_constant=invalid_constant)
    except Rejection:
        raise
    except (UnicodeError, ValueError, ArithmeticError, RecursionError):
        raise Rejection('INVALID_JSON') from None


def instant(value):
    require(isinstance(value, str) and STAMP.fullmatch(value) and not value.endswith('-00:00'), 'INVALID_TIME')
    try:
        parsed = datetime.fromisoformat(value).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise Rejection('INVALID_TIME') from None
    require(1970 <= parsed.year <= 2100, 'INVALID_TIME')
    return parsed


def utc_text(value):
    return value.isoformat(timespec='microseconds').removesuffix('+00:00') + 'Z'


def decimal_value(raw):
    require(type(raw) in (int, Decimal), 'INVALID_VALUE')
    value = Decimal(raw)
    require(value.is_finite() and -LIMITS['maxDecimalPlaces'] <= value.as_tuple().exponent <= LIMITS['maxDecimalPlaces']
            and abs(value) <= LIMITS['maxAbsValue'], 'INVALID_VALUE')
    if value == 0:
        return Decimal(0)
    return value.normalize()


@dataclass(frozen=True)
class Binding:
    streamId: str
    objectId: str
    stateKey: str
    unit: str
    datum: str
    maxAgeSeconds: int


@dataclass(frozen=True)
class Event:
    identifier: str
    stream: str
    at: datetime
    value: Decimal
    quality: str
    source_flags: str | None


def read_mapping(raw, expected_version):
    mapping = closed_object(raw, MAPPING_KEYS, 'INVALID_MAPPING')
    require(mapping['schema_id'] == 'gis-harness/twin-mapping@1.0'
            and mapping['observationProfile'] == PROFILE['id'], 'INVALID_MAPPING')
    version = identifier(mapping['mappingVersion'])
    require(version == expected_version, 'MAPPING_VERSION_MISMATCH')
    rows = mapping['bindings']
    require(isinstance(rows, list) and rows, 'INVALID_MAPPING')
    require(len(rows) <= LIMITS['maxBindings'], 'BUDGET_EXCEEDED')
    streams, targets = {}, set()
    for row in rows:
        row = closed_object(row, BINDING_KEYS, 'INVALID_MAPPING')
        stream = identifier(row['streamId'])
        target = identifier(row['objectId']), identifier(row['stateKey'])
        identifier(row['unit'], UNIT)
        identifier(row['datum'])
        require(row['unit'].lower() not in {'unknown', 'undefined', 'unspecified', 'none', 'null', 'n/a', 'na'}
                and row['datum'].lower() not in {'unknown', 'undefined', 'unspecified', 'null', 'na'}, 'INVALID_MAPPING')
        freshness = row['maxAgeSeconds']
        require(type(freshness) is int and 1 <= freshness <= LIMITS['maxFreshnessSeconds'], 'INVALID_MAPPING')
        require(stream not in streams and target not in targets, 'MAPPING_CONFLICT')
        streams[stream] = Binding(**row)
        targets.add(target)
    return streams


def read_event(raw, streams):
    row = closed_object(raw, EVENT_KEYS, 'INVALID_OBSERVATION')
    event_id = identifier(row['@iot.id'], code='INVALID_OBSERVATION')
    at = instant(row['phenomenonTime'])
    value = decimal_value(row['result'])
    link = closed_object(row['Datastream'], {'@iot.id'}, 'INVALID_OBSERVATION')
    stream = identifier(link['@iot.id'], code='INVALID_OBSERVATION')
    require(stream in streams, 'UNMAPPED_STREAM')
    attributes = closed_object(row['parameters'], PARAMETER_KEYS, 'INVALID_OBSERVATION', ('sourceFlags',))
    binding = streams[stream]
    require(attributes['unit'] == binding.unit and attributes['datum'] == binding.datum, 'OBSERVATION_REFERENCE_MISMATCH')
    quality = attributes['qualityCode']
    require(isinstance(quality, str) and quality in QUALITIES, 'INVALID_QUALITY')
    flags = attributes.get('sourceFlags')
    if 'sourceFlags' in attributes:
        identifier(flags, FLAG, 'INVALID_QUALITY')
    return Event(event_id, stream, at, value, quality, flags)


def elapsed_micros(later, earlier):
    elapsed = later - earlier
    return (elapsed.days * 86400 + elapsed.seconds) * 1_000_000 + elapsed.microseconds


def select_state(binding, candidates, as_of):
    state = dict(objectId=binding.objectId, stateKey=binding.stateKey, streamId=binding.streamId,
                 unit=binding.unit, datum=binding.datum, maxAgeSeconds=binding.maxAgeSeconds,
                 status='MISSING', observation=None, conflict=None)
    if not candidates:
        return state
    ordered = sorted(candidates, key=lambda event: event.identifier)
    selected = ordered[0]
    if any(item.value != selected.value for item in ordered):
        state['status'] = 'CONFLICT'
        state['conflict'] = dict(phenomenonTime=utc_text(selected.at), observationCount=len(ordered),
                                 sampleObservationIds=[item.identifier for item in ordered[:LIMITS['maxConflictSample']]])
        return state
    age = elapsed_micros(as_of, selected.at)
    state['status'] = 'CURRENT' if age <= binding.maxAgeSeconds * 1_000_000 else 'STALE'
    state['observation'] = dict(id=selected.identifier, phenomenonTime=utc_text(selected.at),
                                resultDecimal=format(selected.value, 'f'), qualityCode=selected.quality,
                                sourceFlags=selected.source_flags, ageMicros=age, agreeingObservations=len(ordered))
    return state


def project(root, request):
    streams = read_mapping(read_json(root/'mapping.json'), request['mappingVersion'])
    as_of = instant(request['asOf'])
    batch = closed_object(read_json(root/'observations.json'), {'value'}, 'INVALID_OBSERVATION')
    events = batch['value']
    require(isinstance(events, list), 'INVALID_OBSERVATION')
    require(len(events) <= LIMITS['maxEvents'], 'BUDGET_EXCEEDED')
    seen, latest = {}, {}
    counters = Counter()
    for raw in events:
        event = read_event(raw, streams)
        duplicate = seen.get(event.identifier)
        if duplicate is not None:
            require(duplicate == event, 'OBSERVATION_ID_CONFLICT')
            counters['duplicateEvents'] += 1
            continue
        seen[event.identifier] = event
        if event.at > as_of:
            counters['futureEvents'] += 1
            continue
        if event.quality != 'VERIFIED':
            counters['excludedQualityEvents'] += 1
            continue
        counters['eligibleEvents'] += 1
        current = latest.get(event.stream)
        if current is None or event.at > current[0].at:
            latest[event.stream] = [event]
        elif event.at == current[0].at:
            current.append(event)
    ordered_bindings = sorted(streams.values(), key=lambda item:(item.objectId, item.stateKey))
    states = [select_state(binding, latest.get(binding.streamId), as_of) for binding in ordered_bindings]
    statuses = Counter(row['status'] for row in states)
    counts = dict(objects=len({state['objectId'] for state in states}), states=len(states),
                  current=statuses['CURRENT'], stale=statuses['STALE'], missing=statuses['MISSING'], conflicts=statuses['CONFLICT'],
                  inputEvents=len(events), uniqueEvents=len(seen), duplicateEvents=counters['duplicateEvents'],
                  futureEvents=counters['futureEvents'], excludedQualityEvents=counters['excludedQualityEvents'],
                  eligibleEvents=counters['eligibleEvents'])
    return dict(asOf=utc_text(as_of), mappingVersion=request['mappingVersion'], counts=counts, states=states)


def main():
    require(sys.implementation.name == 'cpython' and sys.version_info[:2] == (3, 14), 'BACKEND_UNAVAILABLE')
    identity = dict(version=PROFILE['version'], python=platform.python_version())
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', **identity)
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, limit in ((resource.RLIMIT_AS, as_limit), (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
                        (resource.RLIMIT_FSIZE, LIMITS['maxOutputBytes'])):
        resource.setrlimit(kind, (limit, limit))
    root = Path('/input')
    report = project(root, read_json(root/'request.json'))
    with Path('/output/projection.json').open('x', encoding='utf-8') as output:
        json.dump(report, output, ensure_ascii=True, allow_nan=False, separators=(',', ':'))
    return dict(status='ok', asOf=report['asOf'], counts=report['counts'], **identity)


if __name__ == '__main__':
    try:
        result = main()
    except Rejection as error:
        result = dict(status='error', code=str(error))
    except (OSError, MemoryError):
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, ensure_ascii=True, allow_nan=False))
