"""Read one UTC day of quality-assured AERONET V3 500 nm observations."""

from runpy import run_path
import csv
from datetime import date, time
import io
import json
from pathlib import Path
import re
import resource
import sys


COLUMNS = ('AERONET_Site', 'Date(dd:mm:yyyy)', 'Time(hh:mm:ss)', 'Day_of_Year',
           'AOD_500nm', 'Data_Quality_Level', 'AERONET_Instrument_Number', 'AERONET_Site_Name',
           'Day_of_Year(Fraction)')
DECIMAL = re.compile(r'[+-]?[0-9]{1,4}(?:\.[0-9]{0,12})?')
DATE = re.compile(r'[0-9]{2}:[0-9]{2}:[0-9]{4}')
TIME = re.compile(r'[0-9]{2}:[0-9]{2}:[0-9]{2}')
INSTRUMENT = re.compile(r'[0-9]{1,6}')


class Rejected(Exception):
    """A bounded worker failure reported to the native tool."""


def extract():
    request = json.loads(Path('/input/request.json').read_text())
    start, end, day = (date.fromisoformat(request[key]) for key in ('start','end','day'))
    source = Path('/input/aeronet.csv')
    with source.open('rb') as stream:
        raw = stream.read(LIMITS['maxInputBytes'] + 1)
    if len(raw) > LIMITS['maxInputBytes']:
        raise Rejected('BUDGET_EXCEEDED')
    try:
        return read_rows(io.StringIO(raw.decode('utf-8-sig'), newline=''), request['site'], start, end, day)
    except (UnicodeError, csv.Error, ValueError, StopIteration):
        raise Rejected('INPUT_FORMAT') from None


def read_rows(stream, site, start, end, day):
    csv.field_size_limit(4096)
    prefix = [next(stream).strip() for _ in range(5)]
    if prefix[:3] != ['AERONET Data Download (Version 3 Direct Sun)', 'AERONET Version 3', 'Version 3: AOD Level 2.0']:
        raise Rejected('PRODUCT_MISMATCH')
    reader = csv.reader(stream, strict=True)
    header = next(reader)
    if any(header.count(column) != 1 for column in COLUMNS) or 'N[AOD_500nm]' in header:
        raise Rejected('PRODUCT_MISMATCH')
    indexes = [header.index(column) for column in COLUMNS]
    rows = []
    identities = set()
    source_count = 0
    for fields in reader:
        if not fields:
            continue
        if source_count >= LIMITS['maxRecords']:
            raise Rejected('BUDGET_EXCEEDED')
        source_count += 1
        if len(fields) != len(header):
            raise Rejected('INPUT_FORMAT')
        obs_site, date_text, clock, day_index, aod, quality, instrument, site_name, _ = (fields[i] for i in indexes)
        if quality != 'lev20':
            raise Rejected('PRODUCT_MISMATCH')
        if obs_site != site or site_name != site:
            raise Rejected('SITE_MISMATCH')
        if not DATE.fullmatch(date_text) or not TIME.fullmatch(clock) or not INSTRUMENT.fullmatch(instrument):
            raise Rejected('INPUT_FORMAT')
        dd, mm, yyyy = map(int, date_text.split(':'))
        stamp = date(yyyy, mm, dd)
        time.fromisoformat(clock)
        number = int(instrument)
        if number < 1 or day_index != str(stamp.timetuple().tm_yday) or not start <= stamp <= end:
            raise Rejected('INPUT_FORMAT')
        key = (stamp,clock,number)
        if key in identities:
            raise Rejected('DUPLICATE_OBSERVATION')
        identities.add(key)
        if not DECIMAL.fullmatch(aod):
            raise Rejected('VALUE_OUT_OF_RANGE')
        value = float(aod)
        if value == PROFILE['missingAod']:
            value = None
        elif not PROFILE['minAod'] <= value <= PROFILE['maxAod']:
            raise Rejected('VALUE_OUT_OF_RANGE')
        if stamp == day:
            if len(rows) >= LIMITS['maxDailyRecords']:
                raise Rejected('BUDGET_EXCEEDED')
            rows.append([clock,number,value])
    rows.sort(key=lambda row: (row[0],row[1]))
    return dict(status='ok', sourceRecords=source_count, rows=rows)


def main():
    resource.setrlimit(resource.RLIMIT_CPU,(LIMITS['cpuSeconds'],LIMITS['cpuSeconds']+1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    version = '.'.join(map(str,sys.version_info[:3]))
    if sys.implementation.name != 'cpython' or version != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready',python=version)
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    return extract()


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error',code=str(error))
    print(json.dumps(reply,separators=(',', ':'),allow_nan=False))
