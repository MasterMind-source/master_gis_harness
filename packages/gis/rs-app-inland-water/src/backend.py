"""Evaluate the published Funil two-band point model for bounded, authorized Rrs rows."""

from runpy import run_path
from collections import Counter
import csv
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys


ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
NUMBER = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,2})?')
STATUSES = ('ESTIMATED', 'QC_FLAGGED', 'QC_UNKNOWN', 'MISSING_RRS', 'NON_POSITIVE_RRS', 'NEGATIVE_ESTIMATE')


class Rejected(Exception):
    """A bounded worker error visible to the host."""


def reflectance(value):
    if value == '':
        return None
    if len(value) > 36 or NUMBER.fullmatch(value) is None:
        raise Rejected('RRS_VALUE_INVALID')
    result = Decimal(value)
    if result.as_tuple().exponent < -24 or abs(result) > 1:
        raise Rejected('RRS_VALUE_INVALID')
    return result


def scaled(value):
    rounded = value.quantize(ROUNDING, rounding=ROUND_HALF_EVEN)
    return format(rounded.copy_abs() if not rounded else rounded, 'f')


def estimate(sample, raw_red, raw_nir, suspect, flagged):
    red, nir = reflectance(raw_red), reflectance(raw_nir)
    if suspect not in ('0', '1', '') or flagged not in ('0', '1', ''):
        raise Rejected('QC_VALUE_INVALID')
    if '1' in (suspect, flagged):
        return (sample, 'QC_FLAGGED', '', '')
    if '' in (suspect, flagged):
        return (sample, 'QC_UNKNOWN', '', '')
    if red is None or nir is None:
        return (sample, 'MISSING_RRS', '', '')
    if red <= 0 or nir <= 0:
        return (sample, 'NON_POSITIVE_RRS', '', '')
    ratio = nir / red
    numerator = SLOPE * nir + INTERCEPT * red
    if numerator < 0:
        return (sample, 'NEGATIVE_ESTIMATE', scaled(ratio), '')
    return (sample, 'ESTIMATED', scaled(ratio), scaled(numerator / red))


def parse():
    samples = set()
    table = []
    try:
        with Path('/input/data.csv').open(encoding='utf-8-sig', newline='') as stream:
            csv.field_size_limit(65536)
            rows = csv.reader(stream, strict=True)
            if next(rows, None) != list(FIELDS):
                raise Rejected('CSV_FORMAT')
            for row in rows:
                if len(table) >= LIMITS['maxRows']:
                    raise Rejected('BUDGET_EXCEEDED')
                if len(row) != len(FIELDS):
                    raise Rejected('CSV_FORMAT')
                sample = row[0]
                if ID.fullmatch(sample) is None or sample in samples:
                    raise Rejected('SAMPLE_ID_INVALID')
                samples.add(sample)
                table.append(estimate(*row))
    except (csv.Error, UnicodeError):
        raise Rejected('CSV_FORMAT') from None
    if not table:
        raise Rejected('CSV_FORMAT')
    return table


def calculate():
    table = parse()
    counts = Counter(dict.fromkeys(STATUSES, 0))
    counts.update(row[1] for row in table)
    values = [Decimal(row[3]) for row in table if row[1] == 'ESTIMATED']
    path = Path('/output/chlorophyll.csv')
    with path.open('x', encoding='ascii', newline='') as stream:
        writer = csv.writer(stream, lineterminator='\n')
        writer.writerow(HEADER)
        writer.writerows(table)
    with path.open(encoding='ascii', newline='') as stream:
        if list(csv.reader(stream)) != [list(HEADER), *map(list, table)]:
            raise Rejected('OUTPUT_QC_FAILED')
    data = path.read_bytes()
    return dict(status='ok', sampleCount=len(table), counts=dict(counts),
                minEstimatedChlaUgL=scaled(min(values)) if values else None,
                maxEstimatedChlaUgL=scaled(max(values)) if values else None,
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
    with localcontext(prec=80):
        return calculate()


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']
    MODEL = PROFILE['model']
    red_nm, nir_nm = MODEL['wavelengthNm']
    FIELDS = ('sample_id', f'rrs_{red_nm}_sr_inv', f'rrs_{nir_nm}_sr_inv', 'suspect', 'flagged')
    HEADER = ('sample_id', 'status', f'ratio_{nir_nm}_to_{red_nm}', 'estimated_chla_ug_l')
    SLOPE, INTERCEPT = Decimal(MODEL['slope']), Decimal(MODEL['intercept'])
    ROUNDING = Decimal(1).scaleb(-MODEL['roundingPlaces'])

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    print(json.dumps(reply, separators=(',', ':')))
