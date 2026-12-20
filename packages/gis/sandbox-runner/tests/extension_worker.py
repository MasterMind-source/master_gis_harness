"""Verify the worker's namespace, scientific imports and deserialization policy."""
import io
import json
import os
from pathlib import Path
import sys
import traceback


def check():
    request = json.load(sys.stdin)
    assert all(name not in os.environ for name in request.get('names', []))
    assert '/untrusted' not in sys.path
    assert not os.access('/extension', os.W_OK)
    assert set(os.listdir('/extension')) == {'sample'}
    assert not Path('/app/signature.json').exists()
    from sample.operator import run
    if request.get('science'):
        assert set(os.listdir('/sys/class/net')) == {'lo'}
        import dask.array as da
        import geopandas as gpd
        import lightgbm
        import matplotlib.pyplot as plt
        from sklearn.linear_model import LinearRegression
        import statsmodels.api as sm
        import xarray as xr
        import xgboost

        assert xr.DataArray(da.arange(4, chunks=2)).mean().compute(scheduler='synchronous').item() == 1.5
        assert gpd.points_from_xy([1], [0])[0].x == 1
        assert LinearRegression().fit([[0], [1]], [0, 1]).predict([[2]])[0] > 1.9
        assert sm.OLS([1, 2], [1, 2]).fit().params[0] > 0.99
        assert lightgbm.LGBMRegressor() and xgboost.XGBRegressor()
        plt.plot([0, 1])
        plt.savefig(io.BytesIO(), format='png')

    import _pickle
    import marshal
    import pickle
    import shelve

    for load, arg in [(shelve.open, '/tmp/shelf'), (marshal.loads, marshal.dumps(1)),
                      (pickle._Unpickler, io.BytesIO(b'N.'))] + [
            pair for module in (pickle, _pickle) for pair in (
                (module.loads, b'N.'), (module.load, io.BytesIO(b'N.')), (module.Unpickler, io.BytesIO(b'N.')))]:
        try:
            load(arg)
        except PermissionError as error:
            assert str(error) == 'DESERIALIZATION_DENIED'
        else:
            raise AssertionError(load)
    print(run())


try:
    check()
except Exception:
    traceback.print_exc(file=sys.stdout)
