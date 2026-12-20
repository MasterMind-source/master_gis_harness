"""Phase 3 fixture codec and data adapters for the unmodified numerical algorithms."""
import json
from pathlib import Path

import numpy as np
import xarray as xr


def decode(request):
    """Decode the CF time axis and summarize each time plane over the regional grid."""
    with xr.open_dataset(request["inputs"]["source"], engine="scipy") as cube:
        series = cube[request["params"]["variable"]].mean(dim=("lon", "lat"))
        rows = [{"timestamp": np.datetime_as_string(time, unit="s") + "Z", "value": float(value)}
                for time, value in zip(series.time.values, series.values, strict=True)]
    return publish(request, {"observations": rows}, len(rows))


def collocate(request):
    """Format observed and climatology series for the validation operator."""
    rows = json.loads(Path(request["inputs"]["source"]).read_text(encoding="utf-8"))
    targets = [{"timestamp": row["timestamp"], "lat": 0, "lon": 0, "value": row["value"]} for row in rows]
    reference = [{**target, "value": row["climatology_mean"], "station_id": "regional-climatology"}
                 for target, row in zip(targets, rows, strict=True)]
    return publish(request, {"target": targets, "reference": reference}, len(rows))


def publish(request, data, count):
    name = "observations.json"
    with (Path(request["output_dir"]) / name).open("x", encoding="utf-8") as output:
        json.dump(data, output, allow_nan=False)
    return {"value": {"observations": count}, "files": [name]}
