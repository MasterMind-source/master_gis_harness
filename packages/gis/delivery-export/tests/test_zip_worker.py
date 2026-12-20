"""Exercise numbered immutable ZIP inputs without an application host."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

path = Path(__file__).resolve().parents[1] / 'src' / 'zip-worker.py'
spec = importlib.util.spec_from_file_location('worker', path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def request(items, version='single-v1'):
    entries = [dict(packagePath=name, sizeBytes=size, sha256='0' * 64) for name, size in items]
    manifest = dict(schemaId='gis-harness/delivery-manifest', schemaVersion=1, version=version,
                    entries=entries, qc='unverified')
    return dict(entries=entries, version=version, used=0, limit=worker.OP, manifest=json.dumps(manifest))


class ZipTest(unittest.TestCase):
    def test_boundary(self):
        names = worker.ORDER['png-multi-v1'][0]
        job = request(zip(names, [worker.FILE, worker.FILE - 2, 1, 1]), 'png-multi-v1')
        job['used'] = worker.OP
        self.assertEqual(worker.validate(job)[1], worker.OP)
        for change in [dict(limit=worker.OP - 1), dict(used=worker.OP + 1), dict(version='unknown')]:
            with self.assertRaises(ValueError):
                worker.validate({**job, **change})
        with self.assertRaisesRegex(ValueError, 'single'):
            worker.validate(request([('data/source.gpkg', worker.FILE + 1)]))

    def test_order(self):
        names = worker.ORDER['png-multi-v1'][0]
        for values in [names[::-1], names[:-1], names + ['a'], names[:3] + names[:1]]:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(x, 1) for x in values], 'png-multi-v1'))
        for path in ['../map.png', '/map/map.png', 'map/other.png', 'manifest.json', 'data/source.tif']:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(path, 1)]))

    def test_mixed(self):
        names = ['data/source.gpkg', 'map/map.png']
        for bad in [names[::-1], names + ['extra'], ['../source.gpkg', names[1]], names[:1]]:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(x, 1) for x in bad], 'bundle-mixed-v1'))
        with self.assertRaisesRegex(ValueError, 'single'):
            worker.validate(request([(names[0], worker.FILE + 1), (names[1], 1)], 'bundle-mixed-v1'))
        job = request([(name, 1) for name in names], 'bundle-mixed-v1')
        job['report'] = json.dumps({'schema': 'gis-delivery-report-v1'})
        meta = json.loads(job['manifest'])
        meta['entries'].append(dict(packagePath='report.json', sizeBytes=len(job['report']), sha256='0'*64))
        job['manifest'] = json.dumps(meta)
        with self.assertRaisesRegex(ValueError, 'report binding'):
            worker.validate(job)

    def test_bytes(self):
        for name in ['map/map.png', 'data/source.gpkg']:
            for changed in [True, False]:
                with tempfile.TemporaryDirectory() as tmp:
                    sources = Path(tmp)
                    dest = sources / 'archive.zip'
                    data = bytes(range(256)) * 257
                    (sources / 'member-0').write_bytes(data)
                    job = request([(name, len(data))])
                    m = json.loads(job['manifest'])
                    if not changed:
                        job['entries'][0]['sha256'] = m['entries'][0]['sha256'] = hashlib.sha256(data).hexdigest()
                    job.update(manifest=json.dumps(m))
                    if changed:
                        with self.assertRaisesRegex(ValueError, 'source SHA-256 mismatch'):
                            worker.build(job, lambda: None, sources, dest)
                        continue
                    result = worker.build(job, lambda: None, sources, dest)
                    reopened = worker.readback(job, lambda: None, dest)
                    self.assertEqual(reopened['sha256'], result['sha256'])
                    self.assertEqual(result['sha256'], hashlib.sha256(dest.read_bytes()).hexdigest())
                    with zipfile.ZipFile(dest) as z:
                        self.assertEqual(z.namelist(), [name, 'manifest.json'])
                        self.assertEqual(z.read(name), data)
                        self.assertEqual(z.read('manifest.json'), job['manifest'].encode())
                        self.assertIsNone(z.testzip())


class ReadbackTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / 'archive.zip'
        self.source = self.root / 'member-0'
        self.source.write_bytes(b'fixture')
        self.job = request([('data/source.gpkg', 7)])
        self.job['entries'][0]['sha256'] = hashlib.sha256(b'fixture').hexdigest()
        meta = json.loads(self.job['manifest'])
        meta['entries'] = self.job['entries']
        self.job['manifest'] = json.dumps(meta)

    def test_missing_and_linked_sources(self):
        plain = self.root / 'plain'
        self.source.rename(plain)
        with self.assertRaises(FileNotFoundError):
            worker.build(self.job, lambda: None, self.root, self.dest)
        self.dest.unlink()
        self.source.symlink_to(plain)
        with self.assertRaisesRegex(ValueError, 'regular'):
            worker.build(self.job, lambda: None, self.root, self.dest)
        self.dest.unlink()
        self.source.unlink()
        self.source.hardlink_to(plain)
        with self.assertRaisesRegex(ValueError, 'regular'):
            worker.build(self.job, lambda: None, self.root, self.dest)

    def test_readback_rejects_repacked_content_even_with_fresh_crc(self):
        payload = b'fixture'
        manifest = self.job['manifest'].encode()
        for name, body, doc in [
                ('data/source.gpkg', b'changed', manifest),
                ('data/source.gpkg', payload, manifest.replace(b'unverified', b'UNVERIFIED')),
                ('../source.gpkg', payload, manifest),
                ('data/source.gpkg', payload, None)]:
            with self.subTest(name=name, body=body, doc=doc):
                with zipfile.ZipFile(self.dest, 'w') as z:
                    z.writestr(name, body)
                    if doc:
                        z.writestr('manifest.json', doc)
                with self.assertRaises(ValueError):
                    worker.readback(self.job, lambda: None, self.dest)

    def test_symlink_inside_zip(self):
        with zipfile.ZipFile(self.dest, 'w') as z:
            link = zipfile.ZipInfo('data/source.gpkg')
            link.external_attr = 0o120777 << 16
            z.writestr(link, b'fixture')
            z.writestr('manifest.json', self.job['manifest'])
        with self.assertRaisesRegex(ValueError, 'metadata'):
            worker.readback(self.job, lambda: None, self.dest)

    def test_typed_closed_schema(self):
        job = request([('data/layer-0.gpkg', 7), ('map/image-1.png', 7)], worker.TYPED)
        meta = json.loads(job['manifest'])
        meta.update({
            'schemaVersion': 2,
            'completeness': 'COMPLETE',
            'provenance': {'independentQc': 'NOT_VERIFIED', 'scientificCertification': 'NOT_VERIFIED'},
            'limitations': ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'],
        })
        rows = []
        for i, entry in enumerate(meta['entries']):
            producer = dict(sessionId='s', callId=str(i), tool='producer', version='1', schema=1,
                            producerQc=dict(status='PASSED', readbackPassed=True))
            rows.append(dict(member=entry['packagePath'], sha256=entry['sha256'], producer=producer))
            entry.update(role='map-image' if i else 'spatial-data', crs='EPSG:4326',
                         mediaType='image/png' if i else 'application/geopackage+sqlite3',
                         source=dict(**producer, recordedPath=entry['packagePath'], state='VERIFIED', sha256=entry['sha256']))
        report = json.dumps(dict(schema='gis-delivery-report-v2', independentQc='NOT_VERIFIED', artifacts=rows))
        meta['entries'].append(dict(packagePath='report.json', role='generated-report', mediaType='application/json',
                                    sizeBytes=len(report), sha256=hashlib.sha256(report.encode()).hexdigest()))
        job.update(report=report, manifest=json.dumps(meta))
        worker.validate(job)
        for field, value in [('role', 'other'), ('mediaType', 'image/png'), ('crs', 'unknown'),
                             ('sha256', 'f'*64), ('packagePath', '../data.gpkg'), ('extra', True),
                             ('source.sha256', 'a'*64), ('source.recordedPath', '../data.gpkg'),
                             ('source.callId', '1'), ('source.sessionId', 'other'), ('source.tool', 'altered')]:
            bad = json.loads(job['manifest'])
            target = bad['entries'][0]
            if '.' in field:
                target = target['source']
            target[field.split('.')[-1]] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                worker.validate({**job, 'manifest': json.dumps(bad)})


if __name__ == '__main__':
    unittest.main()
