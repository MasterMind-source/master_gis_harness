"""Exercise the scalar IDW reference and explicit NoData semantics."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from interpolate import read_samples, verify_idw
from files import Refusal
from request import NODATA


class InterpolationReadbackTest(unittest.TestCase):
    def test_reference_rejects_changed_prediction_and_missing_support(self):
        rows = [(0., 0., 1.), (2., 0., 5.), (0., 2., 3.)]
        options = {"neighbors": 2, "maxPoints": 3, "radius": 4, "power": 2}
        verify_idw(1., 1., rows, options, 3.)
        verify_idw(0., 0., rows, options, 1.)
        with self.assertRaises(Refusal) as wrong:
            verify_idw(1., 1., rows, options, 3.01)
        self.assertEqual(wrong.exception.code, "OUTPUT_QC")
        options["radius"] = 1
        verify_idw(1., 1., rows, options, NODATA)
        with self.assertRaises(Refusal) as unsupported:
            verify_idw(1., 1., rows, options, 0.)
        self.assertEqual(unsupported.exception.code, "OUTPUT_QC")

    def test_numeric_column_with_text_storage_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "measurements.gpkg"
            with closing(sqlite3.connect(source)) as db:
                db.executescript("""
                    PRAGMA application_id=1196444487;
                    CREATE TABLE observations (value REAL);
                    INSERT INTO observations VALUES ('not a measurement');
                """)
            with self.assertRaises(Refusal) as error:
                read_samples(source, {"layer": "observations", "valueField": "value"}, {"maxSamples": 4})
            self.assertEqual(error.exception.code, "VALUE_FIELD")
