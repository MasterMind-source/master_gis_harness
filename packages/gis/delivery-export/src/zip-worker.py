"""Build and reopen a ZIP_STORED archive from numbered, sealed inputs."""
import codecs
import csv
import io
import hashlib
import json
import os
import re
import resource
import stat
import struct
import sys
import time
import zipfile
import zlib
from xml.parsers import expat
from pathlib import Path

CHUNK, FILE, OP, SESSION = 65536, 256 << 20, 512 << 20, 1 << 30
ORDER = {
    'bundle-mixed-v1': (['data/source.gpkg', 'map/map.png'],),
    'single-v1': (['data/source.gpkg'], ['map/map.png']),
    'png-multi-v1': (['map/map.png', 'data/zones.gpkg', 'data/zonal-statistics.json', 'map/style.json'],),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def signature(s):
    return ':'.join(map(str, (s.st_dev, s.st_ino, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns)))


def transfer(source, size, tick, target=None, counters=None):
    digest = hashlib.sha256()
    while size:
        tick()
        n = min(size, CHUNK)
        data = source.read(n)
        require(len(data) == n, 'short read')
        digest.update(data)
        if counters is not None:
            counters['chunks'] += 1
            counters['maxRead'] = max(counters['maxRead'], len(data))
        if target is not None:
            require(target.write(data) == n, 'short write')
        size -= n
    require(not source.read(1), 'growth')
    return digest.hexdigest()


TYPED = 'bundle-typed-v2'
REPORTS = (TYPED, 'bundle-mixed-v1')
ENGINEERING = 'engineering-v1'
ENGINEERING_REPORT = 'reports/receipt-verification.json'
RO_CRATE = 'ro-crate-v1'
CRATE_META = 'ro-crate-metadata.json'
CRATE_RECEIPTS = 'receipts/dag-receipts.json'
CRATE_CONTEXT = 'https://w3id.org/ro/crate/1.1/context'
CRATE_BATCH = ['tables/batch-summary.json', 'tables/batch-summary.csv']
CRATE_FILE, CRATE_ARCHIVE, CRATE_DOC = 8 << 20, 32 << 20, 512 << 10
CRATE_FORMATS = {'charts': {'png', 'svg', 'pdf'}, 'tables': {'csv', 'tsv', 'json'}, 'reports': {'json', 'md', 'txt'}}
VISUAL = {'png', 'svg', 'pdf'}
DATA = {'gpkg', 'tif', 'tiff', 'geojson', 'parquet', 'csv', 'tsv', 'json', 'md', 'txt', 'xml'}
ENGINEERING_FORMATS = {
    'results': DATA, 'maps': VISUAL | {'json', 'tif', 'tiff'}, 'charts': VISUAL, 'reports': DATA | VISUAL,
}


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'duplicate JSON key')
    return result


def validate_typed(meta, report):
    require(set(meta) == {'schemaId', 'schemaVersion', 'version', 'qc', 'completeness', 'entries',
                          'provenance', 'limitations'} and meta['completeness'] == 'COMPLETE'
            and meta['provenance'] == dict(independentQc='NOT_VERIFIED', scientificCertification='NOT_VERIFIED')
            and meta['limitations'] == ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'], 'schema')
    origins, paths, calls = [], set(), set()
    for entry in meta['entries'][:-1]:
        vector = entry['packagePath'].endswith('.gpkg')
        require(set(entry) == {'packagePath', 'sha256', 'sizeBytes', 'role', 'mediaType', 'source', 'crs'}
                and entry['role'] == ('spatial-data' if vector else 'map-image')
                and entry['mediaType'] == ('application/geopackage+sqlite3' if vector else 'image/png')
                and type(entry['sizeBytes']) is int, 'artifact type')
        crs = entry['crs']
        require(isinstance(crs, str) and len(crs.encode()) <= 4096 and not re.search(r'[\x00-\x1f]', crs)
                and re.fullmatch(r'EPSG:[1-9][0-9]{0,5}|(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS)\[.+\]', crs), 'CRS')
        source = entry['source']
        require(set(source) == {'recordedPath', 'state', 'sha256', 'sessionId', 'callId', 'tool', 'version',
                                'schema', 'producerQc'} and source['state'] == 'VERIFIED'
                and source['sha256'] == entry['sha256'] and type(source['schema']) is int and source['schema'] == 1
                and all(isinstance(source[k], str) and source[k].strip() for k in
                        ('sessionId', 'callId', 'tool', 'version', 'recordedPath')), 'source')
        qc = source['producerQc']
        require(set(qc) == {'status', 'readbackPassed'} and isinstance(qc['status'], str)
                and type(qc['readbackPassed']) in (bool, type(None)), 'producer QC')
        path = source['recordedPath']
        require(path.lower().endswith('.gpkg' if vector else '.png') and not re.search(r'[\\:%|\x00-\x1f]', path)
                and all(part and part == part.strip() and not part.endswith('.') for part in path.split('/'))
                and path not in paths and source['callId'] not in calls
                and source['sessionId'] == meta['entries'][0]['source']['sessionId'], 'recorded path or identity')
        paths.add(path)
        calls.add(source['callId'])
        producer = {k: v for k, v in source.items() if k not in ('recordedPath', 'state', 'sha256')}
        origins.append(dict(member=entry['packagePath'], sha256=entry['sha256'], producer=producer))
    require(report == dict(schema='gis-delivery-report-v2', independentQc='NOT_VERIFIED', artifacts=origins),
            'report schema')


def validate_engineering(meta, entries, extras):
    recorded = meta['entries']
    verification = meta['verification']
    checks = ('runId', 'workflowId', 'revision', 'state', 'dagDigest', 'receiptCount',
              'orderedReceiptDigestsSha256', 'artifactCount', 'byteIntegrity', 'independentQc')
    require(set(verification) == set(checks) and verification['state'] == 'completed'
            and verification['byteIntegrity'] == 'VERIFIED' and verification['independentQc'] == 'NOT_VERIFIED'
            and verification['artifactCount'] == len(entries) and verification['receiptCount'] > 0
            and all(re.fullmatch('[a-f0-9]{64}', verification[key])
                    for key in ('dagDigest', 'orderedReceiptDigestsSha256')), 'engineering verification')
    require(len(recorded) == len(entries) + 1, 'engineering entries')
    for item in recorded[:-1]:
        folder, _ = item['packagePath'].split('/', 1)
        source = item['source']
        require(item['category'] == folder and re.fullmatch('[a-f0-9]{64}', source['receiptDigest'])
                and source['publicationState'] in ('published', 'reported'), 'engineering lineage')
    [(name, payload)] = extras
    report = recorded[-1]
    require(report == dict(packagePath=name, mediaType='application/json', role='receipt-verification', category='reports',
                           sizeBytes=len(payload), sha256=hashlib.sha256(payload).hexdigest())
            and verification == json.loads(payload, object_pairs_hook=unique), 'engineering report')
    return recorded[:-1]


def numbered_name(name, index, formats):
    match = re.fullmatch(r'([a-z]+)/artifact-([0-9]{3})\.([a-z]+)', name)
    return (match is not None and int(match[2]) == index
            and match[3] in formats.get(match[1], ()))


def crate_properties(entity):
    pairs = [(prop['name'], prop['value']) for prop in entity.get('additionalProperty', [])]
    return unique(pairs)


def validate_batch(extras, bundle):
    report = json.loads(extras[0][1].decode('utf8'), object_pairs_hook=unique)
    identity = ['runId', 'workflowId', 'revision', 'state']
    require(all(report[k] == bundle[k] for k in identity), 'batch run')
    receipts = {step['receiptDigest']: step for step in bundle['receipts']}
    for row in report['rows']:
        output_rows = []
        for item in row['steps']:
            digest = item['receiptDigest']
            if digest is None:
                require(item['status'] not in ('completed', 'reused') and not item['outputs'], 'batch step')
                continue
            step = receipts[digest]
            require(item['status'] in ('completed', 'reused') and step['stepId'] == item['nodeId']
                    and step['itemKey'] == row['itemKey']
                    and item['outputs'] == [dict(path=artifact['path'], receiptDigest=digest)
                                           for artifact in step['outputArtifacts']], 'batch step receipt')
            output_rows.extend(item['outputs'])
        require(row['outputs'] == output_rows, 'batch output receipts')

    csv.field_size_limit(CRATE_DOC)
    table = csv.DictReader(io.StringIO(extras[1][1].decode('utf8'), newline=''), strict=True)
    require(table.fieldnames == ['rowType', 'runId', 'workflowId', 'revision', 'runState', 'itemKey', 'dimensions',
                                 'status', 'inputDigest', 'errorCode', 'errorSummary', 'outputs', 'steps', 'counts'],
            'batch CSV columns')
    rows = list(table)
    require(len(rows) == len(report['rows']) + 1 and all(
        None not in row and None not in row.values() and
        [row[k] for k in identity[:3] + ['runState']] == [str(report[k]) for k in identity]
        for row in rows), 'batch CSV run')
    for row, record in zip(rows[:-1], report['rows'], strict=True):
        error = record['error'] or {}
        require(row['rowType'] == 'sample' and all(row[k] == record[k] for k in ('itemKey', 'status', 'inputDigest'))
                and row['errorCode'] == error.get('code', '') and row['errorSummary'] == error.get('summary', '')
                and all(json.loads(row[k], object_pairs_hook=unique) == record[k] for k in ('dimensions', 'outputs', 'steps'))
                and row['counts'] == '', 'batch CSV sample')
    require(rows[-1]['rowType'] == 'totals' and json.loads(rows[-1]['counts'], object_pairs_hook=unique) == report['counts']
            and all(not rows[-1][k] for k in ('itemKey', 'dimensions', 'status', 'inputDigest', 'errorCode',
                                             'errorSummary', 'outputs', 'steps')), 'batch CSV totals')


def validate_crate(entries, meta, extras, manifest):
    require(meta['@context'] == CRATE_CONTEXT, 'RO-Crate context')
    graph = unique([(row['@id'], row) for row in meta['@graph']])
    require(graph[CRATE_META] == {'@id': CRATE_META, '@type': 'CreativeWork', 'about': {'@id': './'},
                                  'conformsTo': {'@id': 'https://w3id.org/ro/crate/1.1'}}, 'RO-Crate descriptor')
    root = graph['./']
    parts = [row['@id'] for row in root['hasPart']]
    require(root['@type'] == 'Dataset' and len(parts) == len(set(parts)), 'RO-Crate root')
    expected = entries + [dict(packagePath=name, sizeBytes=len(payload), sha256=hashlib.sha256(payload).hexdigest())
                          for name, payload in extras]
    physical = [row['packagePath'] for row in expected]
    require(parts[:len(physical)] == physical, 'RO-Crate members')
    for row in expected:
        entity = graph[row['packagePath']]
        require(entity['@type'] == 'File' and entity['contentSize'] == str(row['sizeBytes'])
                and crate_properties(entity)['sha256'] == row['sha256'], 'RO-Crate member binding')
    bundle = json.loads(extras[-1][1].decode('utf8'), object_pairs_hook=unique)
    fields = crate_properties(root)
    require(bundle['state'] == 'completed'
            and all(fields[k] == bundle[k] for k in ('runId', 'workflowId', 'revision', 'dagDigest', 'state')),
            'RO-Crate run')
    steps = ['#step-' + row['receiptDigest'] for row in bundle['receipts']]
    require(steps and len(set(steps)) == len(steps) and [row['@id'] for row in root['mentions']] == steps,
            'RO-Crate steps')
    for step, step_id in zip(bundle['receipts'], steps, strict=True):
        entity = graph[step_id]
        require(entity['@type'] == 'CreateAction' and entity['subjectOf'] == {'@id': CRATE_RECEIPTS}
                and all(crate_properties(entity)[k] == step[k] for k in ('receiptDigest', 'executionSeq', 'upstreamReceiptDigests'))
                and all(ref['@id'] in graph for key in ('instrument', 'object', 'result', 'isBasedOn') for ref in entity[key]),
                'RO-Crate action')
    for name in parts[len(physical):]:
        entity = graph[name]
        props = crate_properties(entity)
        require(name.startswith('urn:dsh:workspace-data:') and entity['@type'] == 'File' and entity['encodingFormat']
                and entity['contentSize'].isdigit() and int(entity['contentSize']) > 0
                and re.fullmatch('[a-f0-9]{64}', props['sha256']) and props['workspacePath']
                and all('#step-' + digest in graph for digest in props['receiptDigest']), 'RO-Crate external data')
    if len(extras) != 1:
        validate_batch(extras, bundle)
    zipped = expected + [dict(packagePath=CRATE_META, sizeBytes=len(manifest))]
    require(22 + sum(row['sizeBytes'] + 76 + 2 * len(row['packagePath']) for row in zipped) <= CRATE_ARCHIVE,
            'RO-Crate archive quota')


def validate(job):
    entries = job['entries']
    names = [e['packagePath'] for e in entries]
    typed = job['version'] == TYPED
    engineering = job['version'] == ENGINEERING
    crate = job['version'] == RO_CRATE
    if crate:
        require(len(names) <= 64 and all(numbered_name(name, i, CRATE_FORMATS) for i, name in enumerate(names, 1)),
                'unexpected research member set')
    elif engineering:
        require(1 <= len(names) <= 128 and all(numbered_name(name, i, ENGINEERING_FORMATS) for i, name in enumerate(names, 1)),
                'unexpected payload member set')
    elif typed:
        require(2 <= len(names) <= 8 and all(name in (f'data/layer-{i}.gpkg', f'map/image-{i}.png')
                for i, name in enumerate(names)), 'unexpected payload member set')
    else:
        require(names in ORDER.get(job['version'], ()), 'unexpected payload member set')
    sizes = [e['sizeBytes'] for e in entries]
    require(all(type(n) is int and 0 < n <= (CRATE_FILE if crate else FILE) for n in sizes), 'single')
    cap, used = job['limit'], job['used']
    require(type(cap) is int and sum(sizes) <= cap <= (CRATE_ARCHIVE if crate else OP), 'operation')
    require(type(used) is int and 0 <= used <= SESSION - sum(sizes), 'session')
    manifest = job['manifest'].encode('utf8')
    require(len(manifest) <= (CRATE_DOC if crate else CHUNK), 'manifest')
    meta = json.loads(manifest, object_pairs_hook=unique)
    extras = generated_documents(job)
    if crate:
        require(all(re.fullmatch('[a-f0-9]{64}', item['sha256']) for item in entries), 'digest')
        validate_crate(entries, meta, extras, manifest)
        return names, sum(sizes), manifest
    require(meta['schemaId'] == 'gis-harness/delivery-manifest' and type(meta['schemaVersion']) is int
            and meta['schemaVersion'] == (3 if engineering else 2 if typed else 1)
            and meta['version'] == job['version'] and meta['qc'] == 'unverified', 'schema')
    recorded_entries = meta['entries']
    if engineering:
        recorded_entries = validate_engineering(meta, entries, extras)
    elif job['version'] in REPORTS:
        [(_, report)] = extras
        require(0 < len(report) <= CHUNK and len(recorded_entries) == len(entries) + 1, 'report')
        item = recorded_entries[-1]
        require(item['packagePath'] == 'report.json' and item['sizeBytes'] == len(report)
                and item['sha256'] == hashlib.sha256(report).hexdigest(), 'report binding')
        parsed = json.loads(report, object_pairs_hook=unique)
        if typed:
            require(set(item) == {'packagePath', 'mediaType', 'role', 'sizeBytes', 'sha256'}
                    and item['mediaType'] == 'application/json' and item['role'] == 'generated-report'
                    and type(item['sizeBytes']) is int, 'report type')
            validate_typed(meta, parsed)
        else:
            require(parsed['schema'] == 'gis-delivery-report-v1', 'report schema')
        recorded_entries = recorded_entries[:-1]
    for entry, recorded in zip(entries, recorded_entries, strict=True):
        require(all(entry[k] == recorded[k] for k in ('packagePath', 'sizeBytes', 'sha256')), 'binding')
        require(re.fullmatch('[a-f0-9]{64}', entry['sha256']), 'digest')
    return names, sum(sizes), manifest


def generated_documents(job):
    version = job['version']
    allowed = [ENGINEERING_REPORT] if version == ENGINEERING else ['report.json'] if version in REPORTS else []
    rows = job.get('documents')
    if rows is None:
        rows = [dict(packagePath='report.json', payload=job['report'])] if version in REPORTS else []
    names = [row['packagePath'] for row in rows]
    if version == RO_CRATE:
        require(names in ([CRATE_RECEIPTS], CRATE_BATCH + [CRATE_RECEIPTS]), 'generated research member set')
    else:
        require(names == allowed, 'generated member set')
    docs = [(row['packagePath'], row['payload'].encode('utf8')) for row in rows]
    require(all(0 < len(payload) <= (CRATE_DOC if version == RO_CRATE else CHUNK) for _, payload in docs), 'document size')
    return docs


def documents(job, manifest):
    version = job['version']
    name = CRATE_META if version == RO_CRATE else 'MANIFEST_SHA256.json' if version in REPORTS else 'manifest.json'
    return generated_documents(job) + [(name, manifest)]


def archive_cap(job, total):
    if job['version'] == RO_CRATE:
        return min(total + 4 * CRATE_DOC + CHUNK, CRATE_ARCHIVE)
    return total + 2 * CHUNK


def png(source, head, size, tick):
    require(len(head) >= 33 and head[:16] == b'\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR', 'PNG header')
    width, height, depth, color, compression, filtering, interlace = struct.unpack('>IIBBBBB', head[16:29])
    depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
    require(width > 0 and height > 0 and depth in depths.get(color, ())
            and compression == filtering == 0 and interlace in (0, 1), 'PNG dimensions or mode')
    source.seek(8)
    image_bytes = 0
    while source.tell() + 12 <= size:
        tick()
        length, kind = struct.unpack('>I4s', source.read(8))
        require(re.fullmatch(b'[A-Za-z]{4}', kind) and length <= size - source.tell() - 4, 'PNG chunk')
        checksum = zlib.crc32(kind)
        if kind == b'IDAT':
            image_bytes += length
        for offset in range(0, length, CHUNK):
            tick()
            data = source.read(min(length - offset, CHUNK))
            checksum = zlib.crc32(data, checksum)
        require(source.read(4) == struct.pack('>I', checksum), 'PNG CRC')
        if kind == b'IEND':
            require(length == 0 and image_bytes > 0 and source.tell() == size, 'PNG end')
            return
    raise ValueError('PNG end')


def xml(source, svg, tick):
    parser = expat.ParserCreate(namespace_separator=' ')
    root = False

    def doctype(name, system, public, subset):
        require(svg and (name, system, public, subset) == (
            'svg', 'http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd', '-//W3C//DTD SVG 1.1//EN', 0), 'XML doctype')

    def element(name, _attrs):
        nonlocal root
        if not root:
            require(not svg or name == 'http://www.w3.org/2000/svg svg', 'SVG root')
            root = True

    parser.StartDoctypeDeclHandler = doctype
    parser.StartElementHandler = element
    source.seek(0)
    for block in iter(lambda: source.read(CHUNK), b''):
        tick()
        parser.Parse(block, False)
    parser.Parse(b'', True)


def reject_json_constant(value):
    raise ValueError('invalid JSON constant: ' + value)


def text(source, extension, tick):
    decoder = codecs.getincrementaldecoder('utf-8-sig')()
    first, last = '', ''
    source.seek(0)
    for block in iter(lambda: source.read(CHUNK), b''):
        tick()
        part = decoder.decode(block)
        require(not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', part), 'text controls')
        stripped = part.strip()
        if stripped:
            first = first or stripped[0]
            last = stripped[-1]
    decoder.decode(b'', final=True)
    require(first, 'empty text')
    if extension in ('json', 'geojson'):
        require((first, last) in (('{', '}'), ('[', ']')), 'structured JSON')
        source.seek(0)
        value = json.load(source, object_pairs_hook=unique, parse_constant=reject_json_constant)
        require(isinstance(value, (dict, list)), 'structured JSON')


def check_artifact(source, extension, size, tick):
    head = source.read(min(size, 100))
    if extension == 'png':
        png(source, head, size, tick)
    elif extension in ('svg', 'xml'):
        xml(source, extension == 'svg', tick)
    elif extension == 'pdf':
        source.seek(max(0, size - CHUNK))
        tail = source.read(CHUNK)
        end = re.search(rb'startxref\s+([0-9]{1,10})\s+%%EOF[\x00\t\n\f\r ]*\Z', tail)
        require(re.match(rb'%PDF-[12]\.[0-9][\r\n]', head) and end and 0 < int(end[1]) < size, 'PDF header or trailer')
        source.seek(int(end[1]))
        require(re.match(rb'(xref[\r\n ]|[0-9]+\s+[0-9]+\s+obj\b)', source.read(CHUNK)), 'PDF cross-reference')
    elif extension == 'gpkg':
        require(len(head) == 100 and head.startswith(b'SQLite format 3\0')
                and head[68:72] in (b'GPKG', b'GP10', b'GP11'), 'GeoPackage header')
    elif extension in ('tif', 'tiff'):
        signatures = (b'II*\0', b'MM\0*', b'II+\0', b'MM\0+')
        require(size >= 8 and head[:4] in signatures, 'TIFF header')
        order = 'little' if head.startswith(b'II') else 'big'
        big = head[:4] in signatures[2:]
        require((not big or (size >= 16 and int.from_bytes(head[4:6], order) == 8 and head[6:8] == bytes(2)))
                and (16 if big else 8) <= int.from_bytes(head[8:16] if big else head[4:8], order) < size, 'TIFF directory')
    elif extension == 'parquet':
        require(size >= 12 and head[:4] == b'PAR1', 'Parquet header')
        source.seek(-8, 2)
        length, magic = struct.unpack('<I4s', source.read(8))
        require(magic == b'PAR1' and 0 < length <= size - 12, 'Parquet footer')
    else:
        text(source, extension, tick)
    source.seek(0)


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'regular file required')
    file = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb', buffering=0)
    if signature(info) != signature(os.fstat(file.fileno())):
        file.close()
        raise ValueError('changed')
    return file


def build(job, tick, source_dir, output_path):
    _, total, manifest = validate(job)
    extras = documents(job, manifest)
    counters = dict(chunks=0, maxRead=0)
    cap = archive_cap(job, total)
    with output_path.open('x+b', buffering=0) as file:
        dest = os.fstat(file.fileno())
        require(stat.S_ISREG(dest.st_mode) and dest.st_nlink == 1 and dest.st_size == 0, 'stage')
        with zipfile.ZipFile(file, 'w', compression=zipfile.ZIP_STORED, allowZip64=False) as archive:
            for index, item in enumerate(job['entries']):
                with regular(source_dir / f'member-{index}') as source:
                    info = os.fstat(source.fileno())
                    require(stat.S_ISREG(info.st_mode) and info.st_size == item['sizeBytes'], 'source')
                    if job['version'] in (ENGINEERING, RO_CRATE):
                        check_artifact(source, item['packagePath'].rsplit('.', 1)[1], info.st_size, tick)
                    with archive.open(zipfile.ZipInfo(item['packagePath']), 'w') as member:
                        digest = transfer(source, info.st_size, tick, member, counters)
                    require(digest == item['sha256'], 'source SHA-256 mismatch')
                    require(signature(os.fstat(source.fileno())) == signature(info), 'changed')
            for name, payload in extras:
                archive.writestr(zipfile.ZipInfo(name), payload)
        os.fsync(file.fileno())
        info = os.fstat(file.fileno())
        require(22 <= info.st_size <= cap, 'size')
        file.seek(0)
        digest = transfer(file, info.st_size, tick)
        require(signature(info) == signature(os.fstat(file.fileno())), 'stage changed')
        tick()
        return dict(**counters, sha256=digest, size=info.st_size, identity=signature(info), chunk=CHUNK,
                    rssKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)


def readback(job, tick, output_path):
    names, total, manifest = validate(job)
    extras = documents(job, manifest)
    measured = []
    with regular(output_path) as file:
        info = os.fstat(file.fileno())
        require(22 <= info.st_size <= archive_cap(job, total), 'size')
        digest = transfer(file, info.st_size, tick)
        file.seek(-22, 2)
        end = file.read(22)
        require(end[:4] == b'PK\x05\x06' and end[20:] == bytes(2)
                and int.from_bytes(end[12:16], 'little') <= CHUNK
                and int.from_bytes(end[10:12], 'little') == len(names) + len(extras), 'directory')
        with zipfile.ZipFile(file, metadata_encoding='ascii') as archive:
            require(archive.namelist() == names + [name for name, _ in extras], 'order')
            expected = job['entries'] + [dict(packagePath=name, sizeBytes=len(data),
                                              sha256=hashlib.sha256(data).hexdigest()) for name, data in extras]
            for item, meta in zip(expected, archive.infolist(), strict=True):
                require(meta.file_size == meta.compress_size == item['sizeBytes']
                        and meta.compress_type == zipfile.ZIP_STORED and not meta.flag_bits
                        and meta.orig_filename == meta.filename and not meta.extra and not meta.comment
                        and stat.S_IFMT(meta.external_attr >> 16) in (0, stat.S_IFREG), 'metadata')
                with archive.open(meta) as member:
                    actual = transfer(member, meta.file_size, tick)
                    require(actual == item['sha256'], 'CRC or digest')
                    measured.append(dict(packagePath=meta.filename, sizeBytes=meta.file_size, sha256=actual))
            recovered = dict(job, manifest=archive.read(extras[-1][0]).decode('utf8'))
            recovered['documents'] = [
                dict(packagePath=name, payload=archive.read(name).decode('utf8')) for name, _ in extras[:-1]
            ]
            validate(recovered)
        require(signature(info) == signature(os.fstat(file.fileno())), 'stage changed')
        tick()
        return dict(sha256=digest, size=info.st_size, members=measured)


def main():
    raw = sys.stdin.buffer.read((8 << 20) + 1)
    require(len(raw) <= 8 << 20, 'request')
    job = json.loads(raw)
    require(job['version'] == RO_CRATE or len(raw) <= 4 * CHUNK, 'request')
    require(0 < job['seconds'] <= 120, 'deadline')
    end = time.monotonic() + job['seconds']

    def tick():
        require(time.monotonic() < end, 'timeout')

    tick()
    cap = archive_cap(job, sum(item['sizeBytes'] for item in job['entries']))
    resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
    archive = Path('/output/archive.zip')
    result = readback(job, tick, archive) if job.get('verify') is True else build(job, tick, Path('/input'), archive)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
