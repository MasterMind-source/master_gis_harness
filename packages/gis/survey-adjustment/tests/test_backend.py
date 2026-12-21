"""Normalize GKF and check Gama XML equations against detailed rows."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import backend as worker


NETWORK = f'''
<gama-local xmlns="{worker.INPUT_NS}">
  <network>
    <parameters sigma-apr="1" sigma-act="apriori" conf-pr="0.95" tol-abs="5"/>
    <points-observations>
      <point id="A" z="100" fix="z"/>
      <point id="B" adj="z"/>
      <height-differences>
        <dh from="A" to="B" val="0.999" stdev="1"/>
        <dh from="A" to="B" val="1.001" dist="1"/>
      </height-differences>
    </points-observations>
  </network>
</gama-local>
'''
SOLUTION = f'''
<gama-local-adjustment xmlns="{worker.RESULT_NS}">
  <network-general-parameters gama-local-version="2.33" gama-local-algorithm="envelope"/>
  <network-processing-summary>
    <project-equations>
      <equations>2</equations><unknowns>1</unknowns><degrees-of-freedom>1</degrees-of-freedom>
      <defect>0</defect><connected-network/><sum-of-squares>2</sum-of-squares>
    </project-equations>
    <standard-deviation>
      <used>apriori</used><apriori>1</apriori><probability>0.95</probability><passed/>
      <aposteriori>1.414213562</aposteriori><ratio>1.414213562</ratio><lower>0.03</lower><upper>2.24</upper>
    </standard-deviation>
  </network-processing-summary>
  <coordinates>
    <fixed><point><id>A</id><z>100</z></point></fixed>
    <adjusted><point><id>B</id><z>101</z></point></adjusted>
    <cov-mat><dim>1</dim><band>0</band><flt>0.5</flt></cov-mat>
  </coordinates>
  <observations>
    <height-diff><from>A</from><to>B</to><obs>0.999</obs><adj>1</adj><stdev>0.707106781</stdev></height-diff>
    <height-diff><from>A</from><to>B</to><obs>1.001</obs><adj>1</adj><stdev>0.707106781</stdev></height-diff>
  </observations>
</gama-local-adjustment>
'''


class AdjustmentTests(unittest.TestCase):
    def test_three_point_fixture_normalizes_observations(self):
        source = Path(__file__).with_name('fixtures') / 'three-point-leveling.gkf'
        with tempfile.TemporaryDirectory() as directory:
            normalized = Path(directory) / 'normalized.gkf'
            fixed, unknown, observations, _ = worker.normalize(source, normalized)
            self.assertEqual(set(fixed) | unknown, {'A', 'B', 'C'})
            self.assertEqual(len(observations), 3)

    def test_weighted_readback_and_mutation(self):
        with tempfile.TemporaryDirectory() as directory:
            source, normalized, result = (Path(directory) / filename for filename in ('input.gkf', 'norm.gkf', 'gama.xml'))
            source.write_text(NETWORK)
            result.write_text(SOLUTION)
            inputs = worker.normalize(source, normalized)
            detail = worker.read_solution(result, *inputs)
            self.assertEqual(detail['observations'][1]['weightModel'], 'SIGMA0_SQRT_DISTANCE_KM')
            self.assertEqual(detail['heightCovariance']['upperRowsM2'], [[5e-7]])
            self.assertAlmostEqual(detail['statistics']['weightedSumSquares'], 2)
            result.write_text(SOLUTION.replace('<sum-of-squares>2', '<sum-of-squares>1'))
            with self.assertRaisesRegex(worker.Rejected, 'OUTPUT_QC_FAILED'):
                worker.read_solution(result, *inputs)

    def test_conflicting_weight_models_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            source, normalized = (Path(directory) / name for name in ('input.gkf', 'norm.gkf'))
            source.write_text(NETWORK.replace('dist="1"', 'dist="1" stdev="1"'))
            with self.assertRaisesRegex(worker.Rejected, 'INVALID_WEIGHT'):
                worker.normalize(source, normalized)
            self.assertFalse(normalized.exists())


if __name__ == '__main__':
    unittest.main()
