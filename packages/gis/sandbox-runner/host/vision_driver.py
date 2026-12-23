"""Pinned OCI entry point. Only frozen NPY windows and numeric training parameters enter the models."""
from hashlib import sha256
from importlib import metadata
import json
import os
from pathlib import Path
import platform
import sys
import time

FIT = Path("/fit")
OUT = Path("/output")


def write(name, data):
    tmp = OUT / (name + ".tmp")
    tmp.write_text(data + "\n")
    tmp.replace(OUT / name)


def inventory():
    versions = {"python": platform.python_version()}
    for package in ("torch", "torchvision", "ultralytics", "numpy", "onnx", "onnxruntime", "safetensors"):
        try:
            versions[package] = metadata.version(package)
        except metadata.PackageNotFoundError:
            versions[package] = None
    return versions


def fail(code, **details):
    write("diagnostic.json", json.dumps(dict(code=code, driver=cfg["id"], runtime=runtime, **details)))
    sys.exit(1)


def samples(fit):
    groups = {"train": [], "val": []}
    for scene in fit["scenes"]:
        group = groups[scene["split"]]
        for tile in scene["tiles"]:
            if len(group) >= 4096:
                raise ValueError("Too many tiles")
            group.append((scene, tile))
    if not all(groups.values()):
        raise ValueError("Missing train or validation tiles")
    return groups["train"], groups["val"]


def window(scene, tile, name, mask=False):
    array = np.load(FIT / name, mmap_mode="r", allow_pickle=False)
    if array.dtype.kind not in ("bui" if mask else "buif") or array.shape[-2:] != (scene["height"], scene["width"]):
        raise ValueError("Invalid raster")
    x, y, w, h = (tile[key] for key in ("col", "row", "width", "height"))
    l, t, r, b = tile["padding"]
    if (any(type(i) is not int or i < 0 for i in (x, y, w, h, l, t, r, b)) or min(w, h) < 1 or
            l+w+r != size or t+h+b != size or x+w > scene["width"] or y+h > scene["height"]):
        raise ValueError("Invalid window")
    cut = array[..., y:y+h, x:x+w]
    if mask:
        if cut.ndim != 2 or cut.min() < -1 or cut.max() > 1:
            raise ValueError("Expected a binary mask with -1 ignored")
        return torch.from_numpy(np.pad(cut.astype(np.int64), ((t, b), (l, r)), constant_values=-1))
    if cut.ndim == 2:
        cut = cut[None]
    if cut.shape[:-2] not in ((1,), (3,)):
        raise ValueError("Expected one or three channels")
    pixels = torch.from_numpy(np.array(cut, dtype=np.float32, copy=True))
    if not pixels.isfinite().all():
        raise ValueError("Nonfinite pixels")
    if array.dtype == np.uint8:
        pixels /= 255
    return F.pad(pixels.expand(3, h, w), (l, r, t, b))


def example(sample):
    scene, tile = sample
    pixels = torch.cat([window(scene, tile, path) for path in scene["rasters"]])
    if not detection:
        return pixels, window(scene, tile, scene["mask"], mask=True)
    boxes = []
    if len(tile["objects"]) > 512:
        raise ValueError("Too many objects")
    for obj in tile["objects"]:
        geom = shape(obj["geometry"])
        if obj["label"] != "0" or geom.geom_type not in ("Polygon", "MultiPolygon") or not geom.is_valid:
            raise ValueError("Expected single-class polygons")
        x, y, r, b = geom.bounds
        if not (0 <= x < r <= size and 0 <= y < b <= size):
            raise ValueError("Invalid polygon extent")
        boxes.append([(x+r)/2, (y+b)/2, r-x, b-y])
    return pixels, torch.tensor(boxes, dtype=torch.float32).reshape(-1, 4) / size


def build_model():
    if detection:
        if ONLINE or AUTOINSTALL:
            fail("BACKEND_UNAVAILABLE", missing=["offline_ultralytics"])
        model = DetectionModel("yolo11n.yaml", nc=1, verbose=False)
        model.args = DEFAULT_CFG
        model.cuda()
        model.criterion = model.init_criterion()
        # The upstream assigner retries OOM on CPU. Compute the assignment on CUDA only.
        model.criterion.assigner = GpuAssigner(topk=10, num_classes=1, alpha=.5, beta=6.)
        return model
    if cfg["id"] == "pytorch_segmentation":
        class Segment(nn.Module):
            def __init__(self):
                super().__init__()
                self.net = torchvision.models.segmentation.lraspp_mobilenet_v3_large(
                    weights=None, weights_backbone=None, num_classes=2)

            def forward(self, x):
                return self.net(x)["out"]
        return Segment().cuda()

    class Change(nn.Module):
        """Shared ResNet-18 encoder and a U-Net decoder on absolute feature differences."""
        def __init__(self):
            super().__init__()
            net = torchvision.models.resnet18(weights=None)
            self.encoder = nn.ModuleList([nn.Sequential(net.conv1, net.bn1, net.relu),
                                          nn.Sequential(net.maxpool, net.layer1), net.layer2, net.layer3, net.layer4])
            self.decoder = nn.ModuleList(nn.Sequential(nn.Conv2d(a+b, b, 3, padding=1), nn.ReLU())
                                         for a, b in ((512, 256), (256, 128), (128, 64), (64, 64)))
            self.head = nn.Conv2d(64, 2, 1)

        def forward(self, x):
            before, after = x.chunk(2, dim=1)
            diffs = []
            for layer in self.encoder:
                before, after = layer(before), layer(after)
                diffs.append((after-before).abs())
            y = diffs.pop()
            for layer, skip in zip(self.decoder, reversed(diffs)):
                y = layer(torch.cat((F.interpolate(y, size=skip.shape[-2:]), skip), dim=1))
            return F.interpolate(self.head(y), size=x.shape[-2:], mode="bilinear", align_corners=False)
    return Change().cuda()


def loss_for(model, batch):
    images, labels = zip(*(example(item) for item in batch))
    images = torch.stack(images).cuda()
    if detection:
        boxes = torch.cat(labels)
        indexes = torch.cat([torch.full((len(row),), i) for i, row in enumerate(labels)])
        losses, _ = model(dict(img=images, bboxes=boxes, cls=torch.zeros(len(boxes), 1), batch_idx=indexes))
        return losses.sum() / len(batch), losses.detach() / len(batch)
    target = torch.stack(labels).cuda()
    if not (target != -1).any():
        raise ValueError("Empty mask")
    return F.cross_entropy(model(images), target, ignore_index=-1), None


def validate(model, validation):
    model.eval()
    truth, predictions = [], []
    histogram = torch.zeros((2, 256), dtype=torch.int64)
    for index, sample in enumerate(validation):
        image, labels = example(sample)
        logits = model(image[None].cuda())
        scores = logits[0] if detection else logits
        if not scores.isfinite().all():
            fail("NONFINITE")
        if detection:
            offset = index * size * 2
            for x, y, r, b in (xywh2xyxy(labels)*size).tolist():
                truth.append(Detection("0", 1., box(x+offset, y, r+offset, b)))
            boxes = non_max_suppression(scores, .001, .5, max_det=300)[0]
            for x, y, r, b, score, _ in boxes.tolist():
                x, y, r, b = max(x, 0), max(y, 0), min(r, size), min(b, size)
                if x < r and y < b:
                    predictions.append(Detection("0", score, box(x+offset, y, r+offset, b)))
        else:
            valid = labels != -1
            bins = (scores.softmax(1)[0, 1].cpu()[valid] * 255).round().long()
            histogram += torch.bincount(labels[valid]*256 + bins, minlength=512).reshape(2, 256)
    if detection:
        metrics = evaluate(predictions, truth, affine=Affine(0, 1, 0, 0, 0, -1), crs="EPSG:3857")
        return metrics["mAP@0.50:0.95"], dict(map50=metrics["mAP@0.50"], recall=metrics["matched"] / len(truth))
    if not histogram.sum():
        raise ValueError("No validation pixels")
    # Foreground pixel average precision at 256 score levels, with ties grouped.
    false, true = histogram.flip(1).cumsum(1).double()
    precision = true / (true+false).clamp_min(1)
    ap = (histogram[1].flip(0) * precision).sum() / true[-1].clamp_min(1)
    tp, fp, fn = true[127], false[127], true[-1]-true[127]
    tn = false[-1] - fp
    total = histogram.sum().item()
    iou = (tp / (tp+fp+fn).clamp_min(1)).item()
    dice = (2*tp / (2*tp+fp+fn).clamp_min(1)).item()
    metrics = dict(validPixels=total, iou=iou, dice=dice)
    if cfg["task"] == "change_detection":
        metrics.update(f1=dice, false_alarm_rate=(fp / (tn+fp).clamp_min(1)).item(),
                       no_change_fraction=(tn+fn).item() / total)
    else:
        background_iou = (tn / (tn+fp+fn).clamp_min(1)).item()
        metrics.update(miou=(iou+background_iou) / 2, foreground_fraction=(tp+fp).item() / total)
    return ap.item(), metrics


def export_model(model, sample):
    model.cpu().eval()
    state = model.state_dict()
    if not state or not all(name and value.isfinite().all() for name, value in state.items()):
        fail("NONFINITE")
    if fmt == "safetensors":
        path = OUT / "model.safetensors"
        save_file({name: value.contiguous() for name, value in state.items()}, path)
        saved = load_file(path)
        if saved.keys() != state.keys() or any(not torch.equal(saved[k], v) for k, v in state.items()):
            fail("DRIVER_FAILED", stage="tensor_readback")
    elif fmt == "onnx":
        # The pinned Torch serializer can emit opset 17 without an onnx or onnxscript wheel.
        from torch.onnx._internal.torchscript_exporter import utils
        if detection:
            head = model.model[-1]
            head.export, head.format = True, "onnx"
        reference = model(sample).numpy()
        if cfg["id"] == "pytorch_pixel_regression" and reference.shape != (1, 1, size, size):
            fail("DRIVER_FAILED", stage="output_dimensions")
        utils._trigger_symbolic_function_registration()
        utils.GLOBALS.export_onnx_opset_version = 17
        output = "boxes" if detection else "scores"
        graph, params, _ = utils._model_to_graph(model, (sample,), input_names=["images"], output_names=[output])
        data, external, uses_external, _ = graph._export_onnx(
            params, 17, {}, False, torch.onnx.OperatorExportTypes.ONNX, True, False, {}, True, "", {})
        if external or uses_external or not np.isfinite(reference).all():
            fail("NONFINITE")
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        session = ort.InferenceSession(data, options, providers=["CPUExecutionProvider"])
        actual, = session.run([output], {"images": sample.numpy()})
        np.testing.assert_allclose(actual, reference, rtol=1e-4, atol=1e-3, equal_nan=False)
        (OUT / "model.onnx").write_bytes(data)


def regression_samples(paths):
    """Validate the frozen numeric grids and drop empty windows before batching."""
    def load(role, dtype):
        path = FIT / paths[role]
        array = np.load(path, mmap_mode="r", allow_pickle=False)
        if (not isinstance(array, np.memmap) or array.dtype != np.dtype(dtype) or
                array.offset + array.nbytes != path.stat().st_size or not array.size or
                not array.flags.c_contiguous or not np.isfinite(array).all()):
            raise ValueError("Invalid frozen array")
        return array

    features, labels, mask = load("rasters", "<f4"), load("labels", "<f4"), load("mask", "u1")
    if (features.ndim != 4 or features.shape[2:] != (size, size) or
            labels.shape != (len(features), size, size) or mask.shape != labels.shape or mask.max() > 1):
        raise ValueError("Misaligned regression grids or invalid mask")
    if "windows" in paths:
        from static_eval import unique_pixels

        windows = json.loads((FIT / paths["windows"]).read_bytes())
        if not isinstance(windows, list) or len(windows) != len(mask):
            raise ValueError("Misaligned validation windows")
        # Freeze the first-valid masks once for every validation epoch.
        chosen = np.empty(mask.shape, dtype=bool)
        for index, selected in unique_pixels(windows, labels, mask, None):
            chosen[index] = selected
        mask = chosen
    counts = mask.sum(axis=(1, 2))
    samples = [(features[i], labels[i], mask[i], int(counts[i])) for i in np.flatnonzero(counts)]
    if not samples:
        raise ValueError("No valid labels")
    return samples


def regression_values(model, items):
    features, labels, masks, _ = zip(*items)
    images = torch.from_numpy(np.stack(features)).cuda()
    target = torch.from_numpy(np.stack(labels)).cuda()
    valid = torch.from_numpy(np.stack(masks)).cuda().bool()
    prediction = model(images)[:, 0].float()
    return prediction[valid], target[valid]


def regression_validation(model, validation, criterion):
    model.eval()
    total = loss = 0
    residuals, targets = [], []
    for item in validation:
        predicted, target = regression_values(model, [item])
        loss += criterion(predicted, target, reduction="sum").item()
        total += item[3]
        target = target.double()
        targets.append(target.cpu())
        residuals.append((predicted.double() - target).cpu())
    errors = torch.cat(residuals)
    if not errors.isfinite().all() or not np.isfinite(loss):
        fail("NONFINITE")
    rmse = errors.square().mean().sqrt().item()
    spread = torch.cat(targets).std(correction=0).item()
    metrics = dict(val_loss=loss / total, val_rmse=rmse, mae=errors.abs().mean().item(),
                   val_ubrmse=errors.std(correction=0).item())
    if spread > 0:
        metrics["r2"] = 1 - (rmse / spread)**2
    return metrics


def optimizer_step(model, optimizer, scaler):
    scaler.unscale_(optimizer)
    if not torch.nn.utils.clip_grad_norm_(model.parameters(), 10).isfinite():
        fail("NONFINITE")
    scaler.step(optimizer)
    scaler.update()


def train_regression(fit, dtype, scaler):
    training, validation = (regression_samples(fit[group]) for group in ("train", "val"))
    channels = training[0][0].shape[0]
    if channels != validation[0][0].shape[0]:
        raise ValueError("Inconsistent feature channels")
    model = nn.Sequential(nn.Conv2d(channels, 16, 3, padding=1), nn.ReLU(),
                          nn.Conv2d(16, 16, 3, padding=1), nn.ReLU(), nn.Conv2d(16, 1, 1)).cuda()
    optimizer = torch.optim.SGD(model.parameters(), lr=.001, foreach=False)
    criterion = {"l1": F.l1_loss, "mse": F.mse_loss, "huber": F.huber_loss}[cfg["loss"]]
    batch = cfg["batchSize"]
    stride = batch * cfg["gradAccumSteps"]
    steps, lines = 0, []
    for epoch in range(1, cfg["epochs"]+1):
        model.train()
        order = torch.randperm(len(training)).tolist()
        total = epoch_loss = 0
        for start in range(0, len(order), stride):
            group = [training[j] for j in order[start:start+stride]]
            # Each valid pixel has equal weight, including in the last partial update.
            pixels = sum(item[3] for item in group)
            optimizer.zero_grad(set_to_none=True)
            for i in range(0, len(group), batch):
                with torch.amp.autocast("cuda", dtype=dtype):
                    predicted, target = regression_values(model, group[i:i+batch])
                    loss = criterion(predicted, target, reduction="sum")
                if not loss.isfinite():
                    fail("NONFINITE")
                scaler.scale(loss / pixels).backward()
                epoch_loss += loss.item()
            optimizer_step(model, optimizer, scaler)
            total += pixels
            steps += 1
            if steps == cfg["maxSteps"]:
                break
        with torch.no_grad():
            metrics = regression_validation(model, validation, criterion)
        if cfg["loss"] == "huber":
            metrics["huber"] = metrics["val_loss"]
        row = dict(epoch=epoch, loss=epoch_loss / total, batch_size=batch, tile_size=size, **metrics)
        lines.append(json.dumps(row, allow_nan=False))
        write("metrics.jsonl", "\n".join(lines))
        if steps == cfg["maxSteps"]:
            break
    with torch.no_grad():
        export_model(model, torch.from_numpy(validation[0][0].copy())[None])
    return steps, metrics


def publish(fit, steps, metrics, **details):
    hashes = {p.name: sha256(p.read_bytes()).hexdigest() for p in OUT.iterdir()}
    write("result.json", json.dumps(dict(driver=cfg["id"], uuid=cfg["uuid"], steps=steps, runtime=runtime,
          testVisible=Path("/test").exists(), splitSha256=fit["splitSha256"], sha256=hashes, validation=metrics, **details,
          peakReservedBytes=torch.cuda.max_memory_reserved()), allow_nan=False))


def train():
    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        fail("BACKEND_UNAVAILABLE", missing=["cuda"])
    device = torch.cuda.get_device_properties(torch.cuda.current_device())
    if "GPU-" + str(device.uuid) != cfg["uuid"] or os.environ.get("CUDA_VISIBLE_DEVICES") != cfg["uuid"]:
        fail("BACKEND_UNAVAILABLE", missing=["leased_uuid"])
    if cfg["precision"] == "bf16" and not torch.cuda.is_bf16_supported(including_emulation=False):
        fail("BACKEND_UNAVAILABLE", missing=["bf16"])
    runtime["cuda"] = torch.version.cuda
    torch.cuda.set_per_process_memory_fraction(float(sys.argv[2]))
    torch.manual_seed(cfg["seed"])
    torch.set_num_threads(1)
    torch.backends.cudnn.benchmark = torch.backends.cudnn.allow_tf32 = torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.deterministic = True
    precision = cfg["precision"]
    scaler = torch.amp.GradScaler("cuda", enabled=precision == "fp16", init_scale=128)
    dtype = torch.float16 if precision == "fp16" else torch.bfloat16
    fit = json.loads((FIT / "fit.json").read_bytes())
    if cfg["id"] == "pytorch_pixel_regression":
        sys.path.insert(0, str(FIT))
        steps, metrics = train_regression(fit, dtype, scaler)
        return publish(fit, steps, metrics, opset=17, unit=cfg["unit"])
    training, validation = samples(fit)
    model = build_model()
    optimizer = torch.optim.SGD(model.parameters(), lr=.001, foreach=False)
    steps, lines = 0, []
    batch, accum = cfg["batchSize"], cfg["gradientAccumulation"]
    for epoch in range(1, cfg["epochs"]+1):
        model.train()
        losses, components = [], []
        order = torch.randperm(len(training)).tolist()
        for start in range(0, len(order), batch*accum):
            group = order[start:start+batch*accum]
            optimizer.zero_grad(set_to_none=True)
            for i in range(0, len(group), batch):
                items = [training[j] for j in group[i:i+batch]]
                with torch.autocast("cuda", enabled=precision != "fp32", dtype=dtype):
                    loss, parts = loss_for(model, items)
                if not loss.isfinite():
                    fail("NONFINITE")
                scaler.scale(loss * (len(items)/len(group))).backward()
                losses.append(loss.item())
                if parts is not None:
                    components.append(parts.tolist())
            optimizer_step(model, optimizer, scaler)
            steps += 1
            if steps == cfg["maxSteps"]:
                break
        with torch.no_grad():
            ap, metrics = validate(model, validation)
        row = dict(epoch=epoch, loss=sum(losses)/len(losses), mAP=ap)
        if detection:
            box_loss, cls_loss, dfl_loss = (sum(values) / len(components) for values in zip(*components))
            row.update(mAP50=metrics["map50"], mAP50_95=ap, recall=metrics["recall"],
                       box_loss=box_loss, cls_loss=cls_loss, dfl_loss=dfl_loss, batch_size=batch)
        elif cfg["task"] == "change_detection":
            row.update({key: metrics[key] for key in ("f1", "iou", "false_alarm_rate", "no_change_fraction")})
        else:
            row.update(miou=metrics["miou"], dice=metrics["dice"], foreground_fraction=metrics["foreground_fraction"],
                       batch_size=batch, tile_size=size)
        lines.append(json.dumps(row, allow_nan=False))
        write("metrics.jsonl", "\n".join(lines))
        if steps == cfg["maxSteps"]:
            break
    with torch.no_grad():
        export_model(model, example(validation[0])[0][None])
    publish(fit, steps, metrics, averagePrecision="box_iou_50_95" if detection else "foreground_pixel_256_bins")


if __name__ == "__main__":
    if sha256(Path(__file__).read_bytes()).hexdigest() != sys.argv[1] or Path("/test").exists():
        sys.exit(78)
    cfg = json.loads((FIT / "params.json").read_bytes())
    detection = cfg["id"] == "yolo11"
    fmt, size = cfg["exportFormat"], cfg["tileSize"]
    runtime = inventory()
    needed = ["torch", "torchvision", "numpy"]
    if detection:
        # The pinned YOLO assigner module imports both serializers at module load.
        needed.extend(["ultralytics", "safetensors", "onnxruntime"])
    elif fmt != "json":
        needed.append("onnxruntime" if fmt == "onnx" else "safetensors")
    if missing := [key for key in needed if not runtime[key]]:
        fail("BACKEND_UNAVAILABLE", missing=missing)
    try:
        import numpy as np
        import torch
        import torchvision
        from torch import nn
        import torch.nn.functional as F
        if fmt == "safetensors":
            from safetensors.torch import load_file, save_file
        elif fmt == "onnx":
            import onnxruntime as ort
        if detection:
            from ultralytics.nn.tasks import DetectionModel
            from ultralytics.utils import DEFAULT_CFG, ONLINE, AUTOINSTALL
            from ultralytics.utils.ops import non_max_suppression, xywh2xyxy
            from shapely.geometry import box, shape
            from gis_geoai_kit.stitch import Detection
            from gis_geoai_kit.evaluate import evaluate
            from gis_geoai_kit.projection import Affine
            # Only the image's reviewed module supplies the no-CPU-retry assigner.
            import importlib.util
            spec = importlib.util.spec_from_file_location("reviewed_yolo", "/opt/yolo_detect.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            GpuAssigner = module.GpuAssigner
    except (ImportError, RuntimeError, OSError) as error:
        fail("BACKEND_UNAVAILABLE", exception=type(error).__name__, module=getattr(error, "name", None))
    try:
        train()
    except torch.cuda.OutOfMemoryError:
        write("oom.json", json.dumps({"type": "OutOfMemoryError"}))
        time.sleep(60)
        sys.exit(137)
    except (ValueError, KeyError, TypeError, IndexError) as error:
        fail("INVALID_INPUT", exception=type(error).__name__)
    except Exception as error:
        fail("DRIVER_FAILED", exception=type(error).__name__)
