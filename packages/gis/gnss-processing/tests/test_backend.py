"""Check fixed-width records and the GeoRinex projection's satellite alignment."""
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import backend as worker


class ProjectionTests(unittest.TestCase):
    def test_fixed_width_record_preserves_satellite_presence_and_phase_flags(self):
        header = ' 21  2  3  1  0  0.0000000  0  2G01G02'
        field = f'{1234.0:14.3f}'
        record, end = worker.read_observations([header, field + '  ' + field + '1 ', ' ' * 16 + field + '0 '],
                                               0, ['C1', 'L1'])
        self.assertEqual(end, 3)
        self.assertEqual(record[3], {'G01': {'C1', 'L1'}, 'G02': {'L1'}})
        self.assertEqual(record[4:6], (2, 1))

    def test_refuses_satellite_swap_even_when_epoch_counts_match(self):
        ticks, timestamp = worker.timestamp(['2021', '2', '3', '1', '0', '0'])
        values = MagicMock()
        values.transpose.return_value = values
        values.values = np.array([[5., np.nan]])
        dataset = MagicMock()
        dataset.__contains__.side_effect = lambda code: code == 'C1'
        dataset.__getitem__.return_value = values
        dataset.attrs = {'time_system': 'GPS'}
        dataset.sizes = {'time': 1}
        dataset.time = SimpleNamespace(values=np.array([timestamp], dtype='datetime64[us]'))
        dataset.sv = SimpleNamespace(values=np.array(['G01', 'G02']))
        loader = SimpleNamespace(load=lambda *_args, **_kwargs: dataset)
        frame = (ticks, timestamp, ['G01', 'G02'], {'G01': {'C1'}, 'G02': set()}, 0, 0, '0')
        detail = worker.project(loader, ['C1'], 'GPS', None, [frame], 0, True)
        self.assertEqual(detail['observations'], [{'code': 'C1', 'present': 1, 'missing': 1}])
        values.transpose.assert_called_with('time', 'sv')
        values.values = np.array([[np.inf, np.nan]])
        with self.assertRaisesRegex(worker.Rejected, 'OUTPUT_QC_FAILED'):
            worker.project(loader, ['C1'], 'GPS', None, [frame], 0, True)
        values.values = np.array([[5., np.nan]])
        swapped = (*frame[:3], {'G01': set(), 'G02': {'C1'}}, *frame[4:])
        with self.assertRaisesRegex(worker.Rejected, 'OUTPUT_QC_FAILED'):
            worker.project(loader, ['C1'], 'GPS', None, [swapped], 0, True)


if __name__ == '__main__':
    unittest.main()
