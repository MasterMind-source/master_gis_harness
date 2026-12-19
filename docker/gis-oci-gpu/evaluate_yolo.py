"""Single-scene, offline ONNX Runtime scoring on the frozen source pixel grid."""
from hashlib import sha256
import json
from math import dist
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image
from shapely import box
from shapely.geometry import mapping
from gis_geoai_kit.evaluate import evaluate, read_detections
from gis_geoai_kit.projection import Affine, Projection
from gis_geoai_kit.stitch import Detection, stitch
from gis_geoai_kit.tiling import window


def tile(grid, row):
    top, right, bottom, left = row["padding_trbl"]
    return window(grid, row["col"], row["row"], row["width"], row["height"], (left, top, right, bottom))


def controls():
    grid = Affine(500120.75, 1.7, 0.65, 3456000.25, 0.48, -1.25)
    local = tile(grid, dict(col=11, row=23, width=100, height=80, padding_trbl=[5, 7, 9, 3]))
    # Independent source and padded coordinates catch swapped padding and half-pixel shifts.
    pairs = [((11, 23), (3, 5)), ((37.25, 75.5), (29.25, 57.5)), ((111, 103), (103, 85))]
    return max(dist(source, grid.to_pixel(*local.affine.to_map(*padded))) for source, padded in pairs)


def detect(session, grid, rows, size, confidence):
    files = {p.name for p in Path("/test").glob("*.png")}
    for row in rows:
        name = row["file"]
        files.remove(name)
        t = tile(grid, row)
        left, top, right, bottom = t.padding
        if t.width + left + right != size or t.height + top + bottom != size:
            raise ValueError("Invalid tile padding")
        with Image.open(Path("/test") / name, formats=["PNG"]) as image:
            if image.size != (size, size) or image.mode != "RGB":
                raise ValueError("Invalid test tile")
            tensor = np.asarray(image, dtype=np.float32).transpose(2, 0, 1)[None] / 255
        result, = session.run(["boxes"], {"images": tensor})
        if result.shape != (1, 5, 21 * (size // 32)**2) or not np.isfinite(result).all():
            raise ValueError("Invalid detector output")
        boxes = result[0].T
        for index in np.argsort(-boxes[:, 4], kind="stable")[:300]:
            x, y, w, h, score = boxes[index].tolist()
            if score < confidence:
                break
            if w > 0 and h > 0:
                yield Detection("0", score, box(x-w/2, y-h/2, x+w/2, y+h/2), t)
    if files:
        raise ValueError("Missing tile metadata")


def main():
    worker, digest, threshold = sys.argv[1:]
    data = Path("/best.onnx").read_bytes()
    if sha256(Path(__file__).read_bytes()).hexdigest() != worker or sha256(data).hexdigest() != digest:
        sys.exit(78)
    if any(Path(p).exists() for p in ("/train", "/val", "/output", "/opt/approved.py", "/opt/yolo_detect.py")):
        sys.exit(78)
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    session = ort.InferenceSession(data, options, providers=["CPUExecutionProvider"])
    inputs, = session.get_inputs()
    n, c, h, size = inputs.shape
    if [n, c, h] != [1, 3, size] or size not in (128, 256, 512, 640, 1024):
        sys.exit(78)
    scene = json.loads(Path("/test/scene.json").read_bytes())
    grid = Affine(*scene["affine"])
    crs = scene["epsg"]
    if type(crs) is not int:
        raise ValueError("Expected numeric EPSG")
    projector = Projection(grid, crs, crs)
    predictions = stitch(detect(session, grid, scene["tiles"], size, float(threshold)))
    truth = read_detections("/test/truth.json")
    if any(d.label != "0" for d in truth):
        raise ValueError("Expected one class")
    result = evaluate(predictions, truth, affine=grid, crs=crs)
    error = controls()
    p95 = result["center_px"]["P95"]
    passed = (error <= 0.5 and result["mAP@0.50"] >= 0.75 and result["mAP@0.50:0.95"] >= 0.5 and
              p95 is not None and p95 <= 0.5)
    result.update(control_roundtrip_max_px=error, missed=len(truth)-result["matched"], epsg=crs,
                  status="PASS" if passed else "BLOCKED", modelSha256=digest, provider=session.get_providers(),
                  detections=[dict(label=d.label, score=d.score, geometry=mapping(d.geometry),
                                   map_geometry=mapping(projector.forward(d.geometry))) for d in predictions])
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
