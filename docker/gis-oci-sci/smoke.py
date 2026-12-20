"""Exercise the scientific stack in a non-root, read-only container."""

from importlib.metadata import version
import json
import os
from pathlib import Path
from platform import python_version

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


samples = np.arange(8, dtype=float)
features = pd.DataFrame({"sample": samples})
cube = xr.DataArray(da.from_array(samples, chunks=2), dims=["time"])
assert cube.mean().compute(scheduler="synchronous").item() == 3.5

points = gpd.GeoSeries(gpd.points_from_xy([1], [0]), crs="EPSG:4326")
np.testing.assert_allclose(points.to_crs("EPSG:3857").x, [111319.49], atol=0.01)
np.testing.assert_allclose(LinearRegression().fit(features, samples).predict(features), samples, atol=1e-12)
np.testing.assert_allclose(sm.OLS(samples, features).fit().params, [1.0])

for model in (
    lgb.LGBMRegressor(n_estimators=2, n_jobs=1, min_child_samples=1, verbosity=-1),
    xgb.XGBRegressor(n_estimators=2, n_jobs=1, device="cpu"),
):
    model.fit(features, samples)
    predictions = model.predict(features)
    assert np.isfinite(predictions).all() and predictions[-1] > predictions[0]

assert (os.getuid(), os.getgid()) == (1000, 1000)
assert plt.get_backend().lower() == "agg"
figure, axes = plt.subplots()
axes.plot(samples)
png = Path("/tmp/gis-sci-smoke.png")
figure.savefig(png)
plt.close(figure)
with png.open("rb") as stream:
    assert stream.read(8) == b"\x89PNG\r\n\x1a\n"

versions = {
    name: version(name)
    for name in ("xarray", "dask", "geopandas", "scikit-learn", "lightgbm", "statsmodels", "matplotlib")
}
versions["xgboost"] = version("xgboost-cpu")
print(json.dumps(dict(python=python_version(), versions=versions, pngBytes=png.stat().st_size)))
