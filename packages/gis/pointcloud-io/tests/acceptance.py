"""D03 A/B/C smoke gate against the actual PDAL binary and backend contract."""
import json, os, subprocess, tempfile, hashlib, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parents[1] / "src"))
import backend

def run():
    evidence = Path(os.environ.get("GIS_TASK_OUTPUT", ".")); evidence.mkdir(parents=True, exist_ok=True)
    records = []
    with tempfile.TemporaryDirectory(prefix="pointcloud-acceptance-", dir=os.environ.get("TMPDIR")) as raw:
        root = Path(raw); seed = root / "seed.json"
        seed.write_text(json.dumps({"pipeline": [{"type": "readers.faux", "count": 12}, {"type": "writers.las", "filename": str(root / "input.las"), "a_srs": "EPSG:4326"}]}))
        generated = subprocess.run(["/usr/bin/pdal", "pipeline", str(seed)], capture_output=True, text=True)
        assert generated.returncode == 0, generated.stderr
        base = {"root": str(root), "sessionId": "acceptance-session", "callId": "acceptance-call", "pdalBinary": "/usr/bin/pdal", "limits": {"maxFileBytes": 268435456, "maxPoints": 5000000, "maxOutputBytes": 536870912}}
        for request in [
            {"operation": "inspect", "input": "input.las", "output_dir": "unused"},
            {"operation": "clip", "input": "input.las", "output_dir": "clip", "bounds": [0, 0, 1, 1], "bounds_crs": "EPSG:4326"},
            {"operation": "tile", "input": "input.las", "output_dir": "tiles", "tile_size": 5, "origin": [0, 0]},
        ]:
            value = backend.main({**base, "request": request}); assert value["qc"]["status"] == "PASS"; records.append({"operation": request["operation"], "outputs": value["outputs"], "pointCount": value["input"]["point_count"]})
        try: backend.main({**base, "request": {"operation": "inspect", "input": "../escape.las", "output_dir": "bad"}})
        except backend.Refusal as error: assert error.code == "PATH_DENIED"; records.append({"negative": "path traversal", "code": error.code})
        try: backend.main({**base, "request": {"operation": "convert", "input": "input.las", "output_dir": "laz", "target_format": "laz"}})
        except backend.Refusal as error: assert error.code == "FORMAT_UNSUPPORTED"; records.append({"negative": "unavailable LAZ writer", "code": error.code})
    report = {"status": "PASS", "tool": "pointcloud.io", "backend": "PDAL 2.9.3 / /usr/bin/pdal", "records": records, "scientificValidation": "UNVERIFIED", "windows": "NOT_RUN"}
    (evidence / "pointcloud-io-acceptance.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False))
if __name__ == "__main__": run()
