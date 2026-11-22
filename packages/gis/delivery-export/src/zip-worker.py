import hashlib
import io
import json
import base64
import sys
import zipfile

def main():
    request = json.load(sys.stdin)
    payload = base64.b64decode(request['payload'], validate=True)
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr('data/source.gpkg', payload)
        archive.writestr('manifest.json', request['manifest'].encode('utf-8'))
    data = output.getvalue()
    with zipfile.ZipFile(io.BytesIO(data), 'r') as archive:
        if archive.namelist() != ['data/source.gpkg', 'manifest.json']:
            raise ValueError('unexpected ZIP members')
        if archive.read('data/source.gpkg') != payload:
            raise ValueError('ZIP readback mismatch')
        if archive.testzip() is not None:
            raise ValueError('ZIP CRC mismatch')
    sys.stdout.write(json.dumps({'zip': data.hex(), 'sha256': hashlib.sha256(data).hexdigest()}))

if __name__ == '__main__':
    main()
