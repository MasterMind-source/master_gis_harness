"""Inspect and stage unchanged, static Maki SVG symbols."""
from hashlib import file_digest, sha256
import json
from pathlib import Path
import re
import resource
import runpy
import sys
import tarfile
from xml.etree import ElementTree


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
SOURCE = PROFILE['source']
SVG_NAMESPACE = '{http://www.w3.org/2000/svg}'
SYMBOL = re.compile(r'[a-z][A-Za-z0-9-]{0,79}')
SVG_PATH = re.compile(r'[Mm][MmZzLlHhVvCcSsQqTtAa0-9.,+eE\-\t\r\n ]+')
SVG_ID = re.compile(r'[A-Za-z_][A-Za-z0-9_.:-]{0,79}')
DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
ICON = re.compile(r'package/icons/([a-z][A-Za-z0-9-]{0,79})\.svg')


class Rejected(Exception):
    """A bounded reader failure reported to the host."""


def validate_svg(name, raw):
    if not 0 < len(raw) <= LIMITS['maxSvgBytes']:
        raise Rejected('BUDGET_EXCEEDED')
    try:
        text = raw.decode('utf-8').strip().removeprefix(DECLARATION)
        if '<!' in text or '<?' in text:
            raise Rejected('UNSAFE_SVG')
        root = ElementTree.fromstring(text)
    except (UnicodeError, ElementTree.ParseError):
        raise Rejected('UNSAFE_SVG') from None
    expected = dict(id=name, width=str(SOURCE['width']), height=str(SOURCE['height']), viewBox='0 0 15 15')
    if root.get('version') is not None:
        expected['version'] = '1.1'
    if (root.tag != SVG_NAMESPACE + 'svg' or root.attrib != expected or len(root) != 1
            or (root.text or '').strip()):
        raise Rejected('UNSAFE_SVG')
    path = root[0]
    if (path.tag != SVG_NAMESPACE + 'path' or set(path.attrib) - {'d', 'id'} or len(path)
            or not SVG_PATH.fullmatch(path.get('d', '').strip()) or not SVG_ID.fullmatch(path.get('id','path'))
            or (path.text or '').strip() or (path.tail or '').strip()):
        raise Rejected('UNSAFE_SVG')


def read_member(bundle, members, name, maximum):
    member = members.get(name)
    if member is None or not member.isfile() or member.size < 1:
        raise Rejected('INPUT_FORMAT')
    if member.size > maximum:
        raise Rejected('BUDGET_EXCEEDED')
    with bundle.extractfile(member) as incoming:
        data = incoming.read(maximum + 1)
    if len(data) != member.size:
        raise Rejected('INPUT_FORMAT')
    return data


def prepare_catalog(archive, selection):
    result = Path('/output')
    with tarfile.open(archive, 'r:gz') as bundle:
        members = {}
        expanded = 0
        symbols = {}
        for member in bundle:
            if member.name in members:
                raise Rejected('INPUT_FORMAT')
            members[member.name] = member
            expanded += member.size
            if len(members) > LIMITS['maxArchiveMembers'] or expanded > LIMITS['maxExpandedBytes']:
                raise Rejected('BUDGET_EXCEEDED')
            match = ICON.fullmatch(member.name)
            if match:
                if not member.isfile():
                    raise Rejected('INPUT_FORMAT')
                symbols[match[1]] = member.name
        if len(symbols) != SOURCE['count']:
            raise Rejected('INPUT_FORMAT')
        package = json.loads(read_member(bundle, members, 'package/package.json', 32768))
        fields = dict(name=SOURCE['package'], version=SOURCE['version'], author=SOURCE['author'], license=SOURCE['license'])
        license_text = read_member(bundle, members, 'package/LICENSE.txt', LIMITS['maxLicenseBytes'])
        if any(package.get(key) != value for key, value in fields.items()) or sha256(license_text).hexdigest() != SOURCE['licenseSha256']:
            raise Rejected('LICENSE_MISMATCH')
        wanted = sorted(symbols) if selection is None else selection
        if any(name not in symbols for name in wanted):
            raise Rejected('UNKNOWN_SYMBOL')
        rows = []
        for name in wanted:
            raw = read_member(bundle, members, symbols[name], LIMITS['maxSvgBytes'])
            validate_svg(name, raw)
            with (result/(name+'.svg')).open('xb') as file:
                file.write(raw)
            rows.append(dict(id=name, bytes=len(raw), sha256=sha256(raw).hexdigest()))
    with (result/'LICENSE.txt').open('xb') as file:
        file.write(license_text)
    with (result/'records.json').open('x', encoding='utf-8') as file:
        json.dump(dict(rows=rows), file, separators=(',', ':'), allow_nan=False)
    return dict(status='ok', matched=len(rows))


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    file_limit = LIMITS['maxSymbolResultBytes'] if sys.argv[1:] == ['--resolve-symbols'] else LIMITS['maxResultBytes']
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit, file_limit))
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', python=PROFILE['python'])
    if sys.argv[1:] == ['--resolve-symbols']:
        worker = runpy.run_path('/app/symbol_worker.py')
        try:
            return worker['prepare_symbols'](json.loads(Path('/input/symbol-request.json').read_bytes()),
                                             PROFILE, Path('/input'), Path('/output'))
        except worker['SymbolError'] as error:
            raise Rejected(str(error)) from error
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    archive = Path('/input/maki.tgz')
    with archive.open('rb') as file:
        if archive.stat().st_size != SOURCE['bytes'] or file_digest(file, 'sha256').hexdigest() != SOURCE['sha256']:
            raise Rejected('INPUT_FORMAT')
    config = json.loads(Path('/input/request.json').read_text())
    if config.keys() != {'symbols'}:
        raise Rejected('INPUT_FORMAT')
    selection = config['symbols']
    if selection is not None and (
        not isinstance(selection, list) or not 0 < len(selection) <= SOURCE['count']
        or any(not isinstance(value, str) or not SYMBOL.fullmatch(value) for value in selection)
        or selection != sorted(set(selection))
    ):
        raise Rejected('INPUT_FORMAT')
    return prepare_catalog(archive, selection)


if __name__ == '__main__':
    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    except (tarfile.TarError, UnicodeError, ValueError):
        reply = dict(status='error', code='INPUT_FORMAT')
    except (RuntimeError, OSError):
        reply = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(reply, separators=(',', ':'), allow_nan=False))
