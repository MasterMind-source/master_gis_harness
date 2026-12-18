"""Bounded ZIP_STORED archive over host-pinned descriptors. No caller paths for payloads."""
import hashlib
import json
import os
import re
import resource
import stat
import sys
import time
import zipfile

CHUNK, FILE, OP, SESSION = 65536, 256 << 20, 512 << 20, 1 << 30
ORDER = {
    'bundle-mixed-v1': (['data/source.gpkg', 'map/map.png'],),
    'single-v1': (['data/source.gpkg'], ['map/map.png']),
    'png-multi-v1': (['map/map.png', 'data/zones.gpkg', 'data/zonal-statistics.json', 'map/style.json'],),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def proc(number):
    require(type(number) is int and number > 2, 'descriptor')
    return f'/proc/{os.getppid()}/fd/{number}'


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


def validate(job):
    entries = job['entries']
    names = [e['packagePath'] for e in entries]
    require(names in ORDER.get(job['version'], ()), 'unexpected payload member set')
    sizes = [e['sizeBytes'] for e in entries]
    require(all(type(n) is int and 0 < n <= FILE for n in sizes), 'single')
    cap, used = job['limit'], job['used']
    require(type(cap) is int and sum(sizes) <= cap <= OP, 'operation')
    require(type(used) is int and 0 <= used <= SESSION - sum(sizes), 'session')
    manifest = job['manifest'].encode('utf8')
    require(len(manifest) <= CHUNK, 'manifest')
    meta = json.loads(manifest)
    require(meta['schemaId'] == 'gis-harness/delivery-manifest' and meta['schemaVersion'] == 1
            and meta['version'] == job['version'] and meta['qc'] == 'unverified', 'schema')
    recorded_entries = meta['entries']
    if job['version'] == 'bundle-mixed-v1':
        report = job['report'].encode('utf8')
        require(0 < len(report) <= CHUNK and len(recorded_entries) == 3, 'report')
        item = recorded_entries[-1]
        require(item['packagePath'] == 'report.json' and item['sizeBytes'] == len(report)
                and item['sha256'] == hashlib.sha256(report).hexdigest(), 'report binding')
        require(json.loads(report)['schema'] == 'gis-delivery-report-v1', 'report schema')
        recorded_entries = recorded_entries[:-1]
    for entry, recorded in zip(entries, recorded_entries, strict=True):
        require(all(entry[k] == recorded[k] for k in ('packagePath', 'sizeBytes', 'sha256')), 'binding')
        require(re.fullmatch('[a-f0-9]{64}', entry['sha256']), 'digest')
    return names, sum(sizes), manifest


def build(job, tick):
    names, total, manifest = validate(job)
    mixed = job['version'] == 'bundle-mixed-v1'
    extras = ([('report.json', job['report'].encode('utf8')), ('MANIFEST_SHA256.json', manifest)]
              if mixed else [('manifest.json', manifest)])
    counters = dict(chunks=0, maxRead=0)
    cap = total + 2 * CHUNK
    resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
    with open(proc(job['archive']), 'r+b', buffering=0) as file:
        dest = os.fstat(file.fileno())
        require(stat.S_ISREG(dest.st_mode) and dest.st_nlink == dest.st_size == 0, 'stage')
        with zipfile.ZipFile(file, 'w', compression=zipfile.ZIP_STORED, allowZip64=False) as archive:
            for item in job['entries']:
                with open(proc(item['fd']), 'rb', buffering=0) as source:
                    info = os.fstat(source.fileno())
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_dev == dest.st_dev
                            and signature(info) == item['identity'] and info.st_size == item['sizeBytes'], 'source')
                    with archive.open(zipfile.ZipInfo(item['packagePath']) if mixed else item['packagePath'], 'w') as member:
                        digest = transfer(source, info.st_size, tick, member, counters)
                    require(digest == item['sha256'], 'source SHA-256 mismatch')
                    require(signature(os.fstat(source.fileno())) == item['identity'], 'changed')
            for name, payload in extras:
                archive.writestr(zipfile.ZipInfo(name) if mixed else name, payload)
        os.fsync(file.fileno())
        info = os.fstat(file.fileno())
        require(22 <= info.st_size <= cap, 'size')
        file.seek(0)
        digest = transfer(file, info.st_size, tick)
        file.seek(-22, 2)
        end = file.read(22)
        require(end[:4] == b'PK\x05\x06' and end[20:] == bytes(2)
                and int.from_bytes(end[12:16], 'little') <= CHUNK
                and int.from_bytes(end[10:12], 'little') == len(names) + len(extras), 'directory')
        with zipfile.ZipFile(file) as archive:
            require(archive.namelist() == names + [name for name, _ in extras], 'order')
            for item in job['entries'] + [dict(packagePath=name, sizeBytes=len(data),
                                                sha256=hashlib.sha256(data).hexdigest()) for name, data in extras]:
                meta = archive.getinfo(item['packagePath'])
                require(meta.file_size == meta.compress_size == item['sizeBytes']
                        and meta.compress_type == zipfile.ZIP_STORED, 'metadata')
                with archive.open(meta) as member:
                    require(transfer(member, meta.file_size, tick) == item['sha256'], 'CRC or digest')
        require(signature(info) == signature(os.fstat(file.fileno())), 'stage changed')
        tick()
        return dict(**counters, sha256=digest, size=info.st_size, identity=signature(info), chunk=CHUNK,
                    rssKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)


def publish(job, tick):
    # linkat follows only the private /proc descriptor. The new leaf cannot replace an existing entry.
    root = proc(job['root'])
    archive = proc(job['archive'])
    require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}\.zip', job['output']), 'output')
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        require(os.readlink(root) == job['cwd'] and os.path.samestat(os.fstat(directory),
                os.stat(job['cwd'], follow_symlinks=False)), 'root')
        for source in job['sources']:
            require(signature(os.stat(proc(source['fd']))) == source['identity']
                    and os.readlink(proc(source['fd'])) == job['cwd'] + '/' + source['path'], 'source changed')
            if source['path'].lower().endswith('.gpkg'):
                for suffix in ('-wal', '-shm', '-journal'):
                    try:
                        os.stat(source['path'] + suffix, dir_fd=directory, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    raise ValueError('sidecar')
        info = os.stat(archive)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 0 and signature(info) == job['identity'], 'stage')
        tick()
        os.link(archive, job['output'], dst_dir_fd=directory, follow_symlinks=True)
    finally:
        os.close(directory)
    return dict(published=True)


def main():
    raw = sys.stdin.buffer.read(4 * CHUNK + 1)
    require(len(raw) <= 4 * CHUNK, 'request')
    job = json.loads(raw)
    end = job['end']
    require(isinstance(end, (int, float)) and end <= time.monotonic() + 120, 'deadline')

    def tick():
        require(time.monotonic() < end, 'timeout')

    tick()
    require(job['action'] in ('build', 'publish'), 'action')
    print(json.dumps((build if job['action'] == 'build' else publish)(job, tick)))


if __name__ == '__main__':
    main()
