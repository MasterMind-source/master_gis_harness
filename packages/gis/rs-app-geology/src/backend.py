"""Measure signed continuum depth on the published AVIRIS-Classic 2014 axis."""

from runpy import run_path
from hashlib import sha256
import json
from pathlib import Path
import re
import resource
import sys


NUMBER = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]{1,3})?')
HEADER = re.compile(r's07_AV14\s+Record=([1-9][0-9]{0,8}):\s*(.+)\s+([A-Za-z0-9]+)\s+AREF')


class Rejected(Exception):
    """A bounded worker rejection exposed by the tool."""


def spectrum(path):
    try:
        with path.open('rb') as stream:
            raw = stream.read(LIMITS['maxInputBytes'] + 1)
        if len(raw) > LIMITS['maxInputBytes']:
            raise Rejected('BUDGET_EXCEEDED')
        header, *lines = raw.decode('ascii').splitlines()
    except (UnicodeError, ValueError, OSError):
        raise Rejected('INPUT_FORMAT') from None
    if len(lines) != PROFILE['channels'] or not all(NUMBER.fullmatch(line.strip()) for line in lines):
        raise Rejected('INPUT_FORMAT')
    return header.strip(), [float(line) for line in lines], sha256(raw).hexdigest()


def measure():
    wave_header, wavelengths, wave_sha = spectrum(Path('/input/wavelength.txt'))
    selected = [wavelengths[index] for index in (PROFILE['left'], *PROFILE['center'], PROFILE['right'])]
    if (wave_header != PROFILE['waveHeader'] or wave_sha != PROFILE['waveSha256']
            or not all(0 < a < b < 3 for a, b in zip(selected, selected[1:]))):
        raise Rejected('GRID_MISMATCH')
    header, reflectances, _ = spectrum(Path('/input/source.txt'))
    match = HEADER.fullmatch(header)
    if not match or any(ord(char) < 32 or ord(char) > 126 for char in header) or len(header) > 180:
        raise Rejected('INPUT_FORMAT')
    if any(value != PROFILE['deleted'] and not 0 <= value <= 2 for value in reflectances):
        raise Rejected('VALUE_OUT_OF_RANGE')

    def sample(index):
        value = reflectances[index]
        return dict(band=index, wavelengthUm=wavelengths[index],
                    reflectance=None if value == PROFILE['deleted'] else value)

    left, right = sample(PROFILE['left']), sample(PROFILE['right'])
    shoulders = (left['reflectance'], right['reflectance'])
    rows = []
    for index in PROFILE['center']:
        row = sample(index)
        continuum = None
        if all(value is not None and value >= PROFILE['minShoulder'] for value in shoulders):
            ratio = (row['wavelengthUm'] - left['wavelengthUm']) / (right['wavelengthUm'] - left['wavelengthUm'])
            continuum = shoulders[0] * (1 - ratio) + shoulders[1] * ratio
        measured = row['reflectance']
        depth = 1 - measured / continuum if continuum is not None and measured is not None else None
        rows.append(dict(**row, continuum=continuum, depth=depth))
    return dict(status='ok', record=int(match[1]), header=header, left=left, right=right, rows=rows)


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
    return measure()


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
