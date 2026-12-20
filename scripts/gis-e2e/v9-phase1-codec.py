"""Materialize one explicitly selected plane from a synthetic NetCDF cube."""

import json
from pathlib import Path

import numpy as np
import xarray as xr


def run(request):
    assert request["kind"] == "codec"
    assert Path(__file__).resolve() == Path("/extension/worker.py")
    selectors = request.get("decode", request["params"])
    source = next(iter(request["inputs"].values()))
    with xr.open_dataset(source, engine="scipy") as cube:
        assert selectors["crs"] == cube.attrs["crs"]
        assert selectors["target_grid"] == "native"
        plane = cube[selectors["variable"]].isel(time=selectors["time_slice"]).sel(level=selectors["level"])
        values = np.asarray(plane.values, dtype=int)
        result = {
            "variable": plane.name,
            "time_slice": selectors["time_slice"],
            "level": int(plane.level.item()),
            "crs": cube.attrs["crs"],
            "target_grid": selectors["target_grid"],
            "shape": list(values.shape),
            "values": values.tolist(),
        }
    target = Path(request["output_dir"]) / "plane.json"
    target.write_text(json.dumps(result, sort_keys=True, separators=(",", ":")), encoding="utf-8")
    return {"value": result, "files": [target.name]}
