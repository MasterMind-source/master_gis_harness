"""Build and reopen a ZIP_STORED archive from numbered, sealed inputs."""
import hashlib
import json
import os
import re
import resource
import stat
import sys
import time
import zipfile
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


def validate(job):
    entries = job['entries']
    names = [e['packagePath'] for e in entries]
    typed = job['version'] == TYPED
    if typed:
        require(2 <= len(names) <= 8 and all(name in (f'data/layer-{i}.gpkg', f'map/image-{i}.png')
                for i, name in enumerate(names)), 'unexpected payload member set')
    else:
        require(names in ORDER.get(job['version'], ()), 'unexpected payload member set')
    sizes = [e['sizeBytes'] for e in entries]
    require(all(type(n) is int and 0 < n <= FILE for n in sizes), 'single')
    cap, used = job['limit'], job['used']
    require(type(cap) is int and sum(sizes) <= cap <= OP, 'operation')
    require(type(used) is int and 0 <= used <= SESSION - sum(sizes), 'session')
    manifest = job['manifest'].encode('utf8')
    require(len(manifest) <= CHUNK, 'manifest')
    meta = json.loads(manifest, object_pairs_hook=unique)
    require(meta['schemaId'] == 'gis-harness/delivery-manifest' and type(meta['schemaVersion']) is int
            and meta['schemaVersion'] == (2 if typed else 1)
            and meta['version'] == job['version'] and meta['qc'] == 'unverified', 'schema')
    recorded_entries = meta['entries']
    if job['version'] in REPORTS:
        report = job['report'].encode('utf8')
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


def documents(job, manifest):
    return ([('report.json', job['report'].encode('utf8')), ('MANIFEST_SHA256.json', manifest)]
              if job['version'] in REPORTS else [('manifest.json', manifest)])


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
    cap = total + 2 * CHUNK
    with output_path.open('x+b', buffering=0) as file:
        dest = os.fstat(file.fileno())
        require(stat.S_ISREG(dest.st_mode) and dest.st_nlink == 1 and dest.st_size == 0, 'stage')
        with zipfile.ZipFile(file, 'w', compression=zipfile.ZIP_STORED, allowZip64=False) as archive:
            for index, item in enumerate(job['entries']):
                with regular(source_dir / f'member-{index}') as source:
                    info = os.fstat(source.fileno())
                    require(stat.S_ISREG(info.st_mode) and info.st_size == item['sizeBytes'], 'source')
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
        require(22 <= info.st_size <= total + 2 * CHUNK, 'size')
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
            if len(extras) == 2:
                recovered['report'] = archive.read('report.json').decode('utf8')
            validate(recovered)
        require(signature(info) == signature(os.fstat(file.fileno())), 'stage changed')
        tick()
        return dict(sha256=digest, size=info.st_size, members=measured)


def main():
    raw = sys.stdin.buffer.read(4 * CHUNK + 1)
    require(len(raw) <= 4 * CHUNK, 'request')
    job = json.loads(raw)
    require(0 < job['seconds'] <= 120, 'deadline')
    end = time.monotonic() + job['seconds']

    def tick():
        require(time.monotonic() < end, 'timeout')

    tick()
    cap = sum(item['sizeBytes'] for item in job['entries']) + 2 * CHUNK
    resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
    archive = Path('/output/archive.zip')
    result = readback(job, tick, archive) if job.get('verify') is True else build(job, tick, Path('/input'), archive)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
