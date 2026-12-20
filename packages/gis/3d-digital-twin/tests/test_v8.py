import json
from pathlib import Path
import runpy
import tempfile
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


class TwinReadback(unittest.TestCase):
    def test_projection_respects_cutoff_and_microsecond_freshness(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            mapping = dict(schema_id='gis-harness/twin-mapping@1.0', mappingVersion='v1',
                           observationProfile=worker['PROFILE']['id'],
                           bindings=[dict(streamId='station', objectId='tank', stateKey='height',
                                          unit='m', datum='NAVD88', maxAgeSeconds=1)])
            def event(event_id, time):
                return {'@iot.id': event_id, 'phenomenonTime': time, 'result': 1,
                        'Datastream': {'@iot.id': 'station'},
                        'parameters': {'unit': 'm', 'datum': 'NAVD88', 'qualityCode': 'VERIFIED'}}
            (root / 'mapping.json').write_text(json.dumps(mapping))
            (root / 'observations.json').write_text(json.dumps({'value': [
                event('future', '2026-01-01T00:00:01.000003Z'), event('selected', '2026-01-01T00:00:00.000001Z'),
            ]}))
            request = dict(asOf='2026-01-01T01:00:01.000002+01:00', mappingVersion='v1')
            result = worker['project'](root, request)
            self.assertEqual(result['asOf'], '2026-01-01T00:00:01.000002Z')
            self.assertEqual(result['counts']['futureEvents'], 1)
            self.assertEqual(result['states'][0]['status'], 'STALE')
            self.assertEqual(result['states'][0]['observation']['ageMicros'], 1000001)
            mapping['bindings'][0]['datum'] = 'unknown'
            (root / 'mapping.json').write_text(json.dumps(mapping))
            with self.assertRaisesRegex(worker['Rejection'], '^INVALID_MAPPING$'):
                worker['project'](root, request)
