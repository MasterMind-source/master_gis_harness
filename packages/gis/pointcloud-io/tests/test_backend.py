import json, subprocess, sys
from pathlib import Path
import pytest

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "src"))
import backend

def make_las(tmp_path):
    src = tmp_path / "seed.json"
    src.write_text(json.dumps({"pipeline": [{"type": "readers.faux", "count": 12, "bounds": "([0,10],[0,10],[0,5])"}, {"type": "writers.las", "filename": str(tmp_path / "input.las"), "a_srs": "EPSG:4326"}]}))
    subprocess.run(["/usr/bin/pdal", "pipeline", str(src)], check=True, capture_output=True)
    return tmp_path / "input.las"

def job(root, request):
    return {"request": request, "root": str(root), "sessionId": "s", "callId": "c", "pdalBinary": "/usr/bin/pdal", "limits": {"maxFileBytes": 256 * 1024 * 1024, "maxPoints": 5_000_000, "maxOutputBytes": 512 * 1024 * 1024}}

def test_inspect_and_convert(tmp_path):
    make_las(tmp_path)
    result = backend.main(job(tmp_path, {"operation": "inspect", "input": "input.las", "output_dir": "unused"}))
    assert result["input"]["path"] == "input.las" and result["input"]["point_count"] == 12 and result["outputs"] == []
    result = backend.main(job(tmp_path, {"operation": "convert", "input": "input.las", "output_dir": "converted", "target_format": "las"}))
    assert result["qc"]["status"] == "PASS" and result["outputs"][0]["path"] == "converted/input.las"
    assert (tmp_path / "converted/manifest.json").exists()

def test_refuses_text_input_before_starting_pdal(tmp_path, monkeypatch):
    (tmp_path / "notes.txt").write_text("点云资料说明", encoding="utf-8")

    def unexpected_pdal(*args, **kwargs):
        pytest.fail("The point-cloud worker started PDAL for a text file")

    monkeypatch.setattr(backend, "run_pdal", unexpected_pdal)
    request = {"operation": "inspect", "input": "notes.txt", "output_dir": "unused"}
    with pytest.raises(backend.Refusal) as err:
        backend.main(job(tmp_path, request))
    assert err.value.code == "FORMAT_UNSUPPORTED"
    assert not (tmp_path / "unused").exists()

def test_clip_and_tile(tmp_path):
    make_las(tmp_path)
    clipped = backend.main(job(tmp_path, {"operation": "clip", "input": "input.las", "output_dir": "clip", "bounds": [0, 0, 5, 5], "bounds_crs": "EPSG:4326"}))
    assert clipped["outputs"][0]["point_count"] <= 12
    tiled = backend.main(job(tmp_path, {"operation": "tile", "input": "input.las", "output_dir": "tiles", "tile_size": 5, "origin": [0, 0]}))
    assert tiled["outputs"] and all(x["path"].startswith("tiles/") for x in tiled["outputs"])

@pytest.mark.parametrize("payload", [
    {"operation": "inspect", "input": "../input.las", "output_dir": "x"},
    {"operation": "convert", "input": "input.las", "output_dir": "x", "target_format": "copc"},
    {"operation": "clip", "input": "input.las", "output_dir": "x", "bounds": [2, 0, 1, 3], "bounds_crs": "EPSG:4326"},
])
def test_rejects_invalid_contract(tmp_path, payload):
    with pytest.raises(backend.Refusal): backend.main(job(tmp_path, payload))

def test_output_collision_and_symlink_are_safe(tmp_path):
    make_las(tmp_path); (tmp_path / "out").mkdir()
    with pytest.raises(backend.Refusal) as err: backend.main(job(tmp_path, {"operation": "convert", "input": "input.las", "output_dir": "out", "target_format": "las"}))
    assert err.value.code == "OUTPUT_EXISTS"
    (tmp_path / "link").symlink_to(tmp_path / "input.las")
    with pytest.raises(backend.Refusal) as err: backend.main(job(tmp_path, {"operation": "inspect", "input": "link", "output_dir": "unused"}))
    assert err.value.code == "PATH_DENIED"
