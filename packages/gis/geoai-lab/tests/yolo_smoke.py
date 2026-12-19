"""Serial RTX 4060 smoke with a frozen synthetic scene and asymmetric padding."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import uuid

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sandbox-runner/host"))
import gpu


def digest(directory):
    return sha256("".join(f"{f.name}\0{sha256(f.read_bytes()).hexdigest()}\n"
                          for f in sorted(directory.iterdir())).encode()).hexdigest()


def fixture(root, size=128):
    for k, split in enumerate(("train", "val", "test")):
        folder = root / split
        folder.mkdir()
        image = Image.new("RGB", (size, size), (10+k, 30, 40))
        ImageDraw.Draw(image).rectangle([48, 48, 79, 79], fill=(250, 255, 230))
        image.save(folder / "tile.png")
        if split != "test":
            (folder / "tile.txt").write_text(f"0 {64/size} {64/size} {32/size} {32/size}\n")
        else:
            row = dict(file="tile.png", col=11, row=23, width=size-10, height=size-14, padding_trbl=[5, 7, 9, 3])
            scene = dict(tiles=[row], affine=[500120.75, 1.7, 0.65, 3456000.25, 0.48, -1.25], epsg=32650)
            (folder / "scene.json").write_text(json.dumps(scene))
            ring = [[56, 66], [88, 66], [88, 98], [56, 98], [56, 66]]
            truth = [dict(label="0", score=1, geometry=dict(type="Polygon", coordinates=[ring]))]
            (folder / "truth.json").write_text(json.dumps(truth))
    return dict(size=size, epochs=1, confidence=0.001, pretrained=False,
                trainSha256=digest(root / "train"), valSha256=digest(root / "val"))


def smoke(root):
    config = fixture(root)
    job = dict(status=gpu.POLICY, mode="yolo_detect", directory=str(root), image=gpu.GPU_IMAGE,
               trainerSha256=gpu.YOLO_SHA, cgroupRamBytes=4 * 1024**3, timeoutMs=180000,
               allocatorFraction=.75, nvmlLimitBytes=7680 * gpu.MIB, nvmlPollMs=20, detection=config)
    events = []

    def notify(event):
        if event["event"] != "sample":
            events.append(event)
            print(json.dumps(event), flush=True)

    frozen = digest(root / "test")
    gpu.supervise(job, notify, lambda: False)
    assert events[-1]["pids"] and not events[-1]["after"]["pids"] and not events[-1]["failure"]
    output = root / "published"
    manifest = json.loads((output / "result.json").read_bytes())
    metric = json.loads((output / "metrics.jsonl").read_bytes())
    assert metric["epoch"] == manifest["bestEpoch"] == 1 and metric["mAP"] == manifest["bestMap"]
    score = gpu.evaluate_yolo(output / "best.onnx", manifest["sha256"]["best.onnx"], root / "test",
                              frozen, manifest["confidence"])
    assert score["control_roundtrip_max_px"] <= 0.5 and score["matched"] + score["missed"] == 1
    assert score["provider"] == ["CPUExecutionProvider"] and not list(root.glob(".gpu-*"))
    print(json.dumps(dict(config=config, manifest=manifest, metric=metric, score=score)), flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="gis-yolo-") as temp:
        path = Path(temp) / str(uuid.uuid4())
        path.mkdir(mode=0o700)
        smoke(path)
