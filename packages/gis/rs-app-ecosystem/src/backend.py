"""Summarize a bounded, authorized FLUXNET2015 FULLSET daily NEE series."""

from runpy import run_path
from collections import Counter
import csv
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation, localcontext
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys


COLUMNS = ('TIMESTAMP', 'NEE_VUT_REF', 'NEE_VUT_REF_QC')
HEADER = ('date', 'neeGCarbonPerM2PerDay', 'qualityFraction', 'status')
DECIMAL = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,2})?')
STAMP = re.compile(r'[0-9]{8}')
STATUSES = ('INCLUDED', 'MISSING_DAY', 'MISSING_NEE', 'MISSING_QC', 'LOW_QC')
MISSING = Decimal(-9999)


class Rejected(Exception):
    """A bounded worker error visible to the host."""


def calendar_day(value):
    if STAMP.fullmatch(value) is None:
        raise Rejected('DAILY_SERIES_INVALID')
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise Rejected('DAILY_SERIES_INVALID') from None


def number(value, quality=False):
    code = 'QC_VALUE_INVALID' if quality else 'NEE_VALUE_INVALID'
    if len(value) > 36 or DECIMAL.fullmatch(value) is None:
        raise Rejected(code)
    try:
        result = Decimal(value)
    except InvalidOperation:
        raise Rejected(code) from None
    if result == MISSING:
        return None
    if result.as_tuple().exponent < -18 or abs(result) > 1000000 or quality and not 0 <= result <= 1:
        raise Rejected(code)
    return result


def plain(value):
    if value is None:
        return ''
    if not value:
        return '0'
    text = format(value, 'f')
    return text.rstrip('0').rstrip('.') if '.' in text else text


def parse(start_year, end_year, start, end):
    observations = {}
    previous = None
    try:
        with Path('/input/data.csv').open(encoding='utf-8-sig', newline='') as stream:
            csv.field_size_limit(65536)
            rows = csv.reader(stream, strict=True)
            header = next(rows, [])
            if len(header) > 4096 or not set(COLUMNS) <= set(header) or len(header) != len(set(header)):
                raise Rejected('CSV_FORMAT')
            day_col, nee_col, qc_col = (header.index(key) for key in COLUMNS)
            for line, row in enumerate(rows, 1):
                if line > LIMITS['maxRows']:
                    raise Rejected('BUDGET_EXCEEDED')
                if len(row) != len(header) or any('\x00' in field for field in row):
                    raise Rejected('CSV_FORMAT')
                day = calendar_day(row[day_col])
                if not start_year <= day.year <= end_year or previous is not None and day <= previous:
                    raise Rejected('DAILY_SERIES_INVALID')
                previous = day
                nee, qc = number(row[nee_col]), number(row[qc_col], quality=True)
                if start <= day <= end:
                    observations[day] = nee, qc
            if previous is None:
                raise Rejected('CSV_FORMAT')
    except (csv.Error, UnicodeError):
        raise Rejected('CSV_FORMAT') from None
    return observations


def calculate():
    request = json.loads(Path('/input/request.json').read_text())
    if not PROFILE.get('minQualityPercentFloor', 0) <= request['minQualityPercent'] <= 100:
        raise Rejected('WINDOW_INVALID')
    start, end = (date.fromisoformat(request[key]) for key in ('startDate', 'endDate'))
    expected = (end - start).days + 1
    if not 1 <= expected <= LIMITS['maxDays']:
        raise Rejected('WINDOW_INVALID')
    if not request['startYear'] <= start.year <= end.year <= request['endYear']:
        raise Rejected('WINDOW_OUTSIDE')
    observations = parse(request['startYear'], request['endYear'], start, end)
    threshold = Decimal(request['minQualityPercent']) / 100
    counts = Counter(dict.fromkeys(STATUSES, 0))
    accepted = Decimal(0)
    table = []
    for offset in range(expected):
        day = start + timedelta(days=offset)
        nee, qc = observations.get(day, (None, None))
        if day not in observations:
            status = 'MISSING_DAY'
        elif nee is None:
            status = 'MISSING_NEE'
        elif qc is None:
            status = 'MISSING_QC'
        elif qc < threshold:
            status = 'LOW_QC'
        else:
            status = 'INCLUDED'
            accepted += nee
        counts[status] += 1
        table.append([day.isoformat(), plain(nee), plain(qc), status])
    included = counts['INCLUDED']
    complete = included == expected
    coverage = 'COMPLETE' if complete else 'PARTIAL' if included else 'UNAVAILABLE'
    direction = 'UNDETERMINED'
    if complete:
        direction = 'NET_UPTAKE' if accepted < 0 else 'NET_RELEASE' if accepted > 0 else 'ZERO'
    path = Path('/output/daily-nee.csv')
    with path.open('x', encoding='ascii', newline='') as stream:
        writer = csv.writer(stream, lineterminator='\n')
        writer.writerow(HEADER)
        writer.writerows(table)
    with path.open(encoding='ascii', newline='') as stream:
        if list(csv.reader(stream)) != [list(HEADER), *table]:
            raise Rejected('OUTPUT_QC_FAILED')
    data = path.read_bytes()
    return dict(status='ok', expectedDays=expected, counts=dict(counts), coverage=coverage, direction=direction,
                acceptedDaySumGCarbonPerM2=plain(accepted) if included else None,
                netGCarbonPerM2=plain(accepted) if complete else None,
                table=dict(sha256=sha256(data).hexdigest(), bytes=len(data)))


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
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxTableBytes'], LIMITS['maxTableBytes']))
    os.umask(0o077)
    with localcontext(prec=40):
        return calculate()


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
        reply = dict(status='error', code=str(error))
    print(json.dumps(reply, separators=(',', ':')))
