"""Validate the exact Census State Gazetteer ZIP and read its published attributes."""
import csv
from hashlib import file_digest
from io import StringIO
import json
from pathlib import Path
import re
import resource
import sys
from zipfile import BadZipFile, ZipFile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
SOURCE = PROFILE['source']
HEADER = ['USPS', 'GEOID', 'NAME', 'ALAND', 'AWATER', 'ALAND_SQMI', 'AWATER_SQMI', 'INTPTLAT', 'INTPTLONG']
GEOID = re.compile(r'[0-9]{2}')
USPS = re.compile(r'[A-Z]{2}')
NAME = re.compile(r"[A-Za-z][A-Za-z '.-]{0,59}")
AREA = re.compile(r'[0-9]{1,13}')


class Rejected(Exception):
    """A bounded reader failure reported to the host."""


def area_m2(text):
    if not AREA.fullmatch(text) or int(text) > LIMITS['maxAreaM2']:
        raise Rejected('INPUT_FORMAT')
    return int(text)


def parse_table(data):
    with StringIO(data.decode('utf-8-sig'), newline='') as stream:
        records = csv.reader(stream, delimiter='\t', strict=True)
        if [item.strip() for item in next(records, [])] != HEADER:
            raise Rejected('INPUT_FORMAT')
        ids = set()
        postal = set()
        rows = []
        for row in records:
            if len(rows) >= SOURCE['count']:
                raise Rejected('BUDGET_EXCEEDED')
            if len(row) != len(HEADER):
                raise Rejected('INPUT_FORMAT')
            abbreviation, geoid, name = row[:3]
            if (not GEOID.fullmatch(geoid) or geoid in ids or not USPS.fullmatch(abbreviation)
                    or abbreviation in postal or not NAME.fullmatch(name)):
                raise Rejected('INPUT_FORMAT')
            ids.add(geoid)
            postal.add(abbreviation)
            rows.append(dict(geoid=geoid, usps=abbreviation, name=name, ALAND=area_m2(row[3]), AWATER=area_m2(row[4])))
    if len(rows) != SOURCE['count']:
        raise Rejected('INPUT_FORMAT')
    return sorted(rows, key=lambda row: row['geoid'])


def read_table(archive):
    with ZipFile(archive) as bundle:
        entries = bundle.infolist()
        if len(entries) != 1 or entries[0].filename != SOURCE['member'] or entries[0].is_dir():
            raise Rejected('INPUT_FORMAT')
        member = entries[0]
        if not 0 < member.file_size <= LIMITS['maxTextBytes']:
            raise Rejected('BUDGET_EXCEEDED')
        with bundle.open(member) as table:
            data = table.read(LIMITS['maxTextBytes']+1)
        if len(data) != member.file_size:
            raise Rejected('INPUT_FORMAT')
    return parse_table(data)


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
    source = Path('/input/gazetteer.zip')
    with source.open('rb') as file:
        if source.stat().st_size != SOURCE['bytes'] or file_digest(file, 'sha256').hexdigest() != SOURCE['sha256']:
            raise Rejected('INPUT_FORMAT')
    rows = read_table(source)
    with Path('/output/records.json').open('x', encoding='utf-8') as file:
        json.dump(dict(rows=rows), file, separators=(',', ':'))
    return dict(status='ok', matched=len(rows))


if __name__ == '__main__':
    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    except (BadZipFile, UnicodeError, csv.Error, ValueError):
        reply = dict(status='error', code='INPUT_FORMAT')
    except (RuntimeError, OSError):
        reply = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(reply, separators=(',', ':'), allow_nan=False))
