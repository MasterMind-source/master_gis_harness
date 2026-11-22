import base64
import hashlib
import io
import json
import sys
import zipfile

ALLOWED = {
    'single': {'data/source.gpkg', 'map/map.png'},
    'png-multi': {'map/map.png', 'data/zones.gpkg', 'data/zonal-statistics.json', 'map/style.json'},
}
ORDER = {
    'single': None,
    'png-multi': ['map/map.png', 'data/zones.gpkg', 'data/zonal-statistics.json', 'map/style.json', 'manifest.json'],
}

def main():
    request = json.load(sys.stdin)
    mode = request.get('mode', 'single')
    entries = request.get('entries')
    if entries is None:
        entries = [{'packagePath': request['packagePath'], 'payload': request['payload'], 'sha256': request['sourceHash']}]
    allowed = ALLOWED.get(mode)
    if mode == 'single':
        if len(entries) != 1 or entries[0].get('packagePath') not in ALLOWED['single']:
            raise ValueError('unexpected payload member set')
        allowed = {entries[0]['packagePath']}
    if allowed is None or {e.get('packagePath') for e in entries} != allowed:
        raise ValueError('unexpected payload member set')
    if len(entries) != len(allowed) or len({e.get('packagePath') for e in entries}) != len(entries):
        raise ValueError('unexpected payload member set')
    payloads = {}
    for entry in entries:
        member = entry['packagePath']
        if member not in allowed:
            raise ValueError('unexpected payload member')
        payload = base64.b64decode(entry['payload'], validate=True)
        digest = entry['sha256']
        if len(payload) != entry.get('sizeBytes', len(payload)):
            raise ValueError('payload size mismatch')
        if hashlib.sha256(payload).hexdigest() != digest:
            raise ValueError('source SHA-256 mismatch')
        payloads[member] = payload
    manifest = request['manifest'].encode('utf-8')
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for member in (ORDER[mode] or [e['packagePath'] for e in entries] + ['manifest.json']):
            archive.writestr(member, manifest if member == 'manifest.json' else payloads[member])
    data = output.getvalue()
    with zipfile.ZipFile(io.BytesIO(data), 'r') as archive:
        expected = ORDER[mode] or [e['packagePath'] for e in entries] + ['manifest.json']
        if archive.namelist() != expected:
            raise ValueError('unexpected ZIP members')
        if archive.read('manifest.json') != manifest:
            raise ValueError('manifest readback mismatch')
        for member, payload in payloads.items():
            info = archive.getinfo(member)
            if info.file_size != len(payload) or info.CRC != zipfile.crc32(payload):
                raise ValueError('ZIP metadata mismatch')
            if archive.read(member) != payload:
                raise ValueError('ZIP readback mismatch')
        if archive.testzip() is not None:
            raise ValueError('ZIP CRC mismatch')
    sys.stdout.write(json.dumps({'zip': data.hex(), 'sha256': hashlib.sha256(data).hexdigest()}))

if __name__ == '__main__':
    main()
