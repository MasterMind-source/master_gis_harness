"""Check the production scientific sandbox and generate its NetCDF input fixture."""

import errno
from importlib.metadata import version
import json
from pathlib import Path
import pickle
import socket
import sys

import dask.array as da
import geopandas as gpd
import lightgbm as lgb
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from sklearn.linear_model import LinearRegression
import statsmodels.api as sm
import xarray as xr
import xgboost as xgb


json.load(sys.stdin)
interfaces = sorted(name for _, name in socket.if_nameindex())
assert interfaces == ["lo"]
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
    # Selecting a route for a datagram socket sends no traffic.
    try:
        probe.connect(("192.0.2.1", 9))
    except OSError as error:
        assert error.errno == errno.ENETUNREACH
    else:
        raise AssertionError("An outbound route is available")

try:
    pickle.loads(b"N.")
except PermissionError as error:
    assert str(error) == "DESERIALIZATION_DENIED"
else:
    raise AssertionError("The worker loaded a pickle")

samples = np.arange(8, dtype=float)
features = pd.DataFrame({"sample": samples})
assert xr.DataArray(da.from_array(samples, chunks=2)).mean().compute(scheduler="synchronous").item() == 3.5
points = gpd.GeoSeries(gpd.points_from_xy([1], [0]), crs="EPSG:4326")
np.testing.assert_allclose(points.to_crs("EPSG:3857").x, [111319.49], atol=0.01)
np.testing.assert_allclose(LinearRegression().fit(features, samples).predict(features), samples, atol=1e-12)
np.testing.assert_allclose(sm.OLS(samples, features).fit().params, [1.0])
for model in (
    lgb.LGBMRegressor(n_estimators=2, n_jobs=1, min_child_samples=1, verbosity=-1),
    xgb.XGBRegressor(n_estimators=2, n_jobs=1, device="cpu"),
):
    predictions = model.fit(features, samples).predict(features)
    assert np.isfinite(predictions).all() and predictions[-1] > predictions[0]

output = Path("/output")
assert plt.get_backend().lower() == "agg"
figure, axes = plt.subplots()
axes.plot(samples)
figure.savefig(output / "science.png")
plt.close(figure)

data = np.arange(24, dtype=np.int32).reshape(2, 2, 2, 3)
dimensions = ("time", "level", "y", "x")
xr.Dataset(
    {"temperature": (dimensions, data), "alternate": (dimensions, data + 100)},
    coords={"time": [0, 1], "level": [1000, 700], "y": [10, 11], "x": [20, 21, 22]},
    attrs={"crs": "EPSG:4326"},
).to_netcdf(output / "cube.nc", engine="scipy")

versions = {
    name: version(name)
    for name in ("xarray", "dask", "geopandas", "scikit-learn", "lightgbm", "statsmodels", "matplotlib")
}
versions["xgboost"] = xgb.__version__
print(json.dumps({"interfaces": interfaces, "outbound": "ENETUNREACH", "pickle": "DESERIALIZATION_DENIED", "versions": versions}))
