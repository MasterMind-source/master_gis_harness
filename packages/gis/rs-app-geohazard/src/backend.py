"""Read the pinned NASA land-movement inventory in an isolated local process."""

from runpy import run_path
import csv
from datetime import date
from hashlib import file_digest
import json
from math import isfinite
from pathlib import Path
import re
import resource
import sys


EVENT_DATE = re.compile(r'(\d{2})/(\d{2})/(\d{4}) (?:0[1-9]|1[0-2]):[0-5]\d:[0-5]\d [AP]M', re.ASCII)
LABEL = re.compile(r'[a-z0-9_]{1,36}')
HEADER = (
    'source_name', 'source_link', 'event_id', 'event_date', 'event_time', 'event_title', 'event_description',
    'location_description', 'location_accuracy', 'landslide_category', 'landslide_trigger', 'landslide_size',
    'landslide_setting', 'fatality_count', 'injury_count', 'storm_name', 'photo_link', 'notes', 'event_import_source',
    'event_import_id', 'country_name', 'country_code', 'admin_division_name', 'admin_division_population',
    'gazeteer_closest_point', 'gazeteer_distance', 'submitted_date', 'created_date', 'last_edited_date', 'longitude', 'latitude',
)


class Rejected(Exception):
    """A bounded reader failure reported to the host."""


def event_date(value):
    match = EVENT_DATE.fullmatch(value)
    if not match:
        raise Rejected('INPUT_FORMAT')
    month, day, year = map(int, match.groups())
    return date(year, month, day).isoformat()


def label(value):
    if value and not LABEL.fullmatch(value):
        raise Rejected('INPUT_FORMAT')
    return value or None


def contains(bounds, day, longitude, latitude):
    west, east = bounds['west'], bounds['east']
    if west < east:
        in_longitude = west <= longitude <= east
    else:
        in_longitude = longitude >= west or longitude <= east
    return (in_longitude and bounds['south'] <= latitude <= bounds['north']
            and bounds['startDate'] <= day <= bounds['endDate'])


def read_catalog(source, bounds):
    csv.field_size_limit(LIMITS['maxFieldChars'])
    records, ids = [], set()
    with source.open(encoding='utf-8-sig', newline='') as text:
        reader = csv.DictReader(text, strict=True)
        if tuple(reader.fieldnames or ()) != HEADER:
            raise Rejected('INPUT_FORMAT')
        for row in reader:
            if len(ids) >= LIMITS['maxRecords']:
                raise Rejected('BUDGET_EXCEEDED')
            if None in row or any(value is None for value in row.values()):
                raise Rejected('INPUT_FORMAT')
            event_id = int(row['event_id'])
            lon = float(row['longitude'])
            lat = float(row['latitude'])
            if (event_id <= 0 or event_id in ids or not isfinite(lon) or not isfinite(lat)
                    or not -180 <= lon <= 180 or not -90 <= lat <= 90):
                raise Rejected('INPUT_FORMAT')
            ids.add(event_id)
            day = event_date(row['event_date'])
            category = label(row['landslide_category'])
            trigger = label(row['landslide_trigger'])
            accuracy = label(row['location_accuracy'])
            if contains(bounds, day, lon, lat):
                records.append(dict(id=event_id, date=day, lon=lon, lat=lat,
                                    category=category, trigger=trigger, locationAccuracy=accuracy))
    if len(ids) != SOURCE['rows']:
        raise Rejected('INPUT_FORMAT')
    records.sort(key=lambda entry: entry['id'])

    with Path('/output/records.json').open('x', encoding='utf-8') as output:
        json.dump(dict(sourceRows=len(ids), rows=records), output, separators=(',', ':'), allow_nan=False)
    return dict(status='ok', matched=len(records))


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxResultBytes'], LIMITS['maxResultBytes']))
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', python=PROFILE['python'])
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    source = Path('/input/catalog.csv')
    with source.open('rb') as file:
        if source.stat().st_size != SOURCE['bytes'] or file_digest(file, 'sha256').hexdigest() != SOURCE['sha256']:
            raise Rejected('INPUT_FORMAT')
    bounds = json.loads(Path('/input/request.json').read_text())
    return read_catalog(source, bounds)


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']
    SOURCE = PROFILE['source']

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    except (UnicodeError, csv.Error, ValueError):
        reply = dict(status='error', code='INPUT_FORMAT')
    except (RuntimeError, OSError):
        reply = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(reply, separators=(',', ':'), allow_nan=False))
