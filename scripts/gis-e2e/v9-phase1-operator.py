"""Summarize a materialized codec plane with the selected operator version."""

import json
from pathlib import Path


def run(request):
    assert request["kind"] == "operator"
    module = Path(__file__).resolve()
    assert module == Path("/extension/worker.py")
    version = module.with_name("version.txt").read_text(encoding="utf-8")
    plane = json.loads(Path(request["inputs"]["plane.json"]).read_text(encoding="utf-8"))
    values = [cell for row in plane["values"] for cell in row]
    total = sum(values)
    if version == "2":
        import numpy as np
        from sklearn.linear_model import LinearRegression

        samples = np.arange(len(values)).reshape(-1, 1)
        model = LinearRegression().fit(samples, values)
        np.testing.assert_allclose(model.predict(samples), values)
        total = int(np.sum(values))
    result = {"version": version, "total": total * request["params"]["scale"], "cells": len(values)}
    target = Path(request["output_dir"]) / "summary.json"
    target.write_text(json.dumps(result, sort_keys=True, separators=(",", ":")), encoding="utf-8")
    return {"value": result, "files": [target.name]}
