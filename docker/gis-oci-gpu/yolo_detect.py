"""Fixed single-class YOLO11n, FP32, one image per step, no dataset YAML or checkpoint loader."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import time

import numpy as np
import onnxruntime as ort
from PIL import Image
from safetensors.torch import load_file, save_file
import torch
from ultralytics.nn.tasks import DetectionModel
from ultralytics.utils import DEFAULT_CFG, ONLINE, AUTOINSTALL
from ultralytics.utils.tal import TaskAlignedAssigner
from ultralytics.utils.ops import non_max_suppression, xywh2xyxy
from shapely import box
from gis_geoai_kit.stitch import Detection
from gis_geoai_kit.evaluate import evaluate
from gis_geoai_kit.projection import Affine

OUT = Path("/output")
OPSET = 17


class GpuAssigner(TaskAlignedAssigner):
    """Bypass the upstream CPU retry on CUDA OOM. Empty batches use its allocation-only path."""

    @torch.no_grad()
    def forward(self, scores, boxes, anchors, labels, targets, mask):
        self.bs, self.n_max_boxes = targets.shape[:2]
        if not self.n_max_boxes:
            return super().forward(scores, boxes, anchors, labels, targets, mask)
        return self._forward(scores, boxes, anchors, labels, targets, mask)


def example(path, size):
    with Image.open(path, formats=["PNG"]) as image:
        if image.size != (size, size) or image.mode != "RGB":
            raise ValueError("Invalid tile")
        pixels = torch.from_numpy(np.array(image)).permute(2, 0, 1)[None].float() / 255
    labels = []
    for line in path.with_suffix(".txt").read_text().splitlines():
        label, x, y, w, h = map(float, line.split())
        if not (label == 0 and 0 < w <= 1 and 0 < h <= 1 and
                w/2 - 1e-6 <= x <= 1 - w/2 + 1e-6 and h/2 - 1e-6 <= y <= 1 - h/2 + 1e-6):
            raise ValueError("Invalid YOLO label")
        labels.append([x, y, w, h])
    if len(labels) > 512:
        raise ValueError("Too many objects")
    return pixels, torch.tensor(labels, dtype=torch.float32).reshape(-1, 4)


@torch.no_grad()
def validate(model, paths, size, confidence):
    # Separate validation tiles on disjoint grids, including empty tiles with false positives.
    model.eval()
    predictions, truth = [], []
    for i, path in enumerate(paths):
        image, labels = example(path, size)
        result = model(image.cuda())[0]
        if not torch.isfinite(result).all():
            raise ValueError("Nonfinite validation output")
        boxes = non_max_suppression(result, confidence, 0.5, max_det=300)[0].cpu()
        offset = i * 2 * size
        for x, y, r, b in (xywh2xyxy(labels) * size).tolist():
            truth.append(Detection("0", 1, box(x + offset, y, r + offset, b)))
        for x, y, r, b, score, _ in boxes.tolist():
            x, y, r, b = max(x, 0), max(y, 0), min(r, size), min(b, size)
            if x < r and y < b:
                predictions.append(Detection("0", score, box(x + offset, y, r + offset, b)))
    return evaluate(predictions, truth, affine=Affine(0, 1, 0, 0, 0, -1), crs="EPSG:3857")


@torch.no_grad()
def export(model, sample):
    # Torch 2.11's built-in serializer emits a self-contained graph without onnxscript.
    from torch.onnx._internal.torchscript_exporter import utils
    model.cpu().eval()
    head = model.model[-1]
    head.export, head.format = True, "onnx"
    reference = model(sample).numpy()
    utils._trigger_symbolic_function_registration()
    utils.GLOBALS.export_onnx_opset_version = OPSET
    graph, params, _ = utils._model_to_graph(model, (sample,), input_names=["images"], output_names=["boxes"])
    data, external, uses_external, _ = graph._export_onnx(
        params, OPSET, {}, False, torch.onnx.OperatorExportTypes.ONNX, True, False, {}, True, "", {})
    if external or uses_external:
        raise ValueError("External tensors forbidden")
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    session = ort.InferenceSession(data, options, providers=["CPUExecutionProvider"])
    actual, = session.run(["boxes"], {"images": sample.numpy()})
    np.testing.assert_allclose(actual, reference, rtol=1e-4, atol=1e-3)
    (OUT / "best.onnx").write_bytes(data)
    return float(np.max(np.abs(actual - reference)))


def write(name, data):
    tmp = OUT / (name + ".tmp")
    tmp.write_text(data + "\n")
    tmp.replace(OUT / name)


def train():
    digest, fraction, epochs, size, confidence, pretrained = sys.argv[1:]
    if sha256(Path(__file__).read_bytes()).hexdigest() != digest or ONLINE or AUTOINSTALL or Path("/test").exists():
        sys.exit(78)
    epochs, size, confidence = int(epochs), int(size), float(confidence)
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    torch.cuda.set_per_process_memory_fraction(float(fraction), 0)
    torch.manual_seed(0)
    torch.backends.cuda.matmul.allow_tf32 = torch.backends.cudnn.allow_tf32 = False
    torch.backends.cudnn.benchmark = False
    torch.backends.cudnn.deterministic = True
    model = DetectionModel("yolo11n.yaml", nc=1, verbose=False)
    model.args = DEFAULT_CFG
    if pretrained != "none":
        file = Path("/pretrained.safetensors")
        if sha256(file.read_bytes()).hexdigest() != pretrained:
            sys.exit(78)
        weights = load_file(file)
        backbone = {k: v for k, v in model.state_dict().items() if int(k.split(".")[1]) < len(model.yaml["backbone"])}
        model.load_state_dict({key: weights[key] for key in backbone}, strict=False)
    model.cuda()
    model.criterion = model.init_criterion()
    model.criterion.assigner = GpuAssigner(topk=10, num_classes=1, alpha=0.5, beta=6.0)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.001, weight_decay=0.0005, foreach=False)
    training, validation = [sorted(Path("/" + split).glob("*.png")) for split in ("train", "val")]
    best = -1
    lines = []
    for epoch in range(1, epochs + 1):
        model.train()
        sums = torch.zeros(3, device="cuda")
        for i in torch.randperm(len(training)).tolist():
            pixels, labels = example(training[i], size)
            if torch.rand(1).item() < 0.5:
                pixels = pixels.flip(-1)
                labels[:, 0] = 1 - labels[:, 0]
            optimizer.zero_grad(set_to_none=True)
            loss, components = model(dict(img=pixels.cuda(), bboxes=labels,
                                          cls=torch.zeros(len(labels), 1), batch_idx=torch.zeros(len(labels))))
            loss.sum().backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 10, error_if_nonfinite=True)
            optimizer.step()
            sums += components
        score = validate(model, validation, size, confidence)
        a, b, c = (sums / len(training)).tolist()
        ap = score["mAP@0.50:0.95"]
        point = dict(epoch=epoch, loss=a+b+c, mAP=ap, mAP50=score["mAP@0.50"], mAP50_95=ap,
                     box_loss=a, cls_loss=b, dfl_loss=c, vram_mib=torch.cuda.max_memory_reserved() / 2**20,
                     timestamp=time.time_ns() // 1000000)
        lines.append(json.dumps(point, allow_nan=False))
        write("metrics.jsonl", "\n".join(lines))
        if ap >= best:
            best, best_epoch = ap, epoch
            save_file({k: v.detach().cpu().contiguous() for k, v in model.state_dict().items()}, OUT / "best.safetensors")
    model.load_state_dict(load_file(OUT / "best.safetensors"))
    delta = export(model, example(validation[0], size)[0])
    hashes = {p.name: sha256(p.read_bytes()).hexdigest() for p in OUT.iterdir()}
    write("result.json", json.dumps(dict(sha256=hashes, model="yolo11n", opset=OPSET, size=size,
          confidence=confidence, bestEpoch=best_epoch, bestMap=best, pretrained=pretrained,
          onnxMaxAbs=delta, workers=0, testVisible=False, fraction=float(fraction)), allow_nan=False))


if __name__ == "__main__":
    try:
        train()
    except torch.cuda.OutOfMemoryError as error:
        write("oom.json", json.dumps({"type": type(error).__name__, "message": str(error)[:300]}))
        time.sleep(60)
        sys.exit(137)
