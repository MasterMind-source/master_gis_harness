import base64
import hashlib
import io
import json
import sys
import zipfile


def main():
    request = json.load(sys.stdin)
    member = request['packagePath']
    if member not in ('data/source.gpkg', 'map/map.png'):
        raise ValueError('unexpected payload member')
    payload = base64.b64decode(request['payload'], validate=True)
    source_hash = request['sourceHash']
    if hashlib.sha256(payload).hexdigest() != source_hash:
        raise ValueError('source SHA-256 mismatch')
    manifest = request['manifest'].encode('utf-8')
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr(member, payload)
        archive.writestr('manifest.json', manifest)
    data = output.getvalue()
    with zipfile.ZipFile(io.BytesIO(data), 'r') as archive:
        if archive.namelist() != [member, 'manifest.json']:
            raise ValueError('unexpected ZIP members')
        if hashlib.sha256(archive.read(member)).hexdigest() != source_hash or archive.read('manifest.json') != manifest:
            raise ValueError('ZIP readback mismatch')
        if archive.testzip() is not None:
            raise ValueError('ZIP CRC mismatch')
    sys.stdout.write(json.dumps({'zip': data.hex(), 'sha256': hashlib.sha256(data).hexdigest()}))


if __name__ == '__main__':
    main()
