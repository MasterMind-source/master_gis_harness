"""Request gates run with the task-supplied pytest interpreter without GDAL imports."""
import importlib.util
from pathlib import Path
import sys
import pytest

SOURCE = Path(__file__).resolve().parents[1] / 'src'
sys.path.insert(0, str(SOURCE))
from request import validate, algorithm, NODATA


def request():
    return {'input':'observations.gpkg','outputDir':'runs/idw-01','layer':'samples','valueField':'value','method':'idw','crs':'EPSG:26910',
        'extent':[0,0,4,4],'cellSize':1,'valueUnit':'mg/L','observationSupport':'one campaign, point samples','duplicatePolicy':'reject',
        'missingPolicy':'reject','missingSentinels':[],'extrapolation':'inside_hull_only',
        'idw':{'power':2,'neighbors':1,'maxPoints':4,'radius':20},
        'validation':{'scheme':'spatial_block','folds':3,'blockSize':2,'seed':0}}


def test_valid_request_and_fixed_algorithm():
    width, height = validate(request(), {'maxCells':64})
    assert (width,height) == (4,4)
    assert algorithm(request()['idw']) == f'invdistnn:power=2:smoothing=0:radius=20:max_points=4:min_points=1:nodata={NODATA}'


@pytest.mark.parametrize('key,value', [('input','../secret.gpkg'),('outputDir','runs/../reused'),('crs','EPSG:4326'),('valueUnit','unknown'),('cellSize',float('nan'))])
def test_invalid_paths_crs_units_and_numbers(key,value):
    item=request(); item[key]=value
    with pytest.raises(Exception): validate(item, {'maxCells':64})


def test_unsupported_and_unbounded_algorithms_fail_closed():
    item=request(); item['idw']['neighbors']=5
    with pytest.raises(Exception): validate(item, {'maxCells':64})
    item=request(); item['idw']['radius']=float('inf')
    with pytest.raises(Exception): validate(item, {'maxCells':64})
    item=request(); item['method']='ordinary_kriging'
    with pytest.raises(Exception): validate(item, {'maxCells':64})


def test_reference_oracle_is_independent_of_gdal():
    # Three synthetic locations at an interior query; manually derived inverse-square weights.
    samples=[(0.,0.,1.),(2.,0.,5.),(0.,2.,3.)]; x,y=1.,1.
    numerator=sum(v/( (x-a)**2+(y-b)**2 ) for a,b,v in samples)
    denominator=sum(1/( (x-a)**2+(y-b)**2 ) for a,b,_ in samples)
    assert numerator/denominator == pytest.approx(3., abs=1e-12)
    assert importlib.util.find_spec('osgeo') is None
