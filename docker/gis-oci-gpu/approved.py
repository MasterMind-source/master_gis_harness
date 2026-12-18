"""Reviewed FP32 binary linear classifier. Only numeric JSON and a single tensor cross jobs."""
import hashlib
import json
from pathlib import Path
import sys
import time

import torch
from safetensors.torch import load, save_file

out = Path("/output")
mode, digest, fraction = sys.argv[1:]
if hashlib.sha256(Path(__file__).read_bytes()).hexdigest() != digest:
    sys.exit(78)
torch.backends.cuda.matmul.allow_tf32 = False
torch.backends.cudnn.allow_tf32 = False
torch.set_default_dtype(torch.float32)


def write(name, value):
    tmp = out / (name + ".tmp")
    tmp.write_text(json.dumps(value, allow_nan=False) + "\n")
    tmp.replace(out / name)


def dataset(path):
    data = json.loads(Path(path).read_bytes())
    if not isinstance(data, list) or not 1 <= len(data) <= 65536:
        raise ValueError("Invalid row count")
    if not all(isinstance(row, list) and len(row) == 5 and row[-1] in (0, 1)
               and all(type(v) in (float, int) and abs(v) <= 100 for v in row) for row in data):
        raise ValueError("Expected four bounded features and one binary class")
    rows = torch.tensor(data, dtype=torch.float32)
    return rows[:, :4], rows[:, 4:]


def evaluate():
    if mode != "safetensors":
        write("result.json", {"code": "UNSAFE_DESERIALIZATION"})
        return
    try:
        weights = load(Path("/model.safetensors").read_bytes())
        w = weights["weight"]
        if set(weights) != {"weight"} or w.dtype != torch.float32 or w.shape != (4, 1) or not w.isfinite().all():
            raise ValueError("Invalid tensor")
    except (ValueError, KeyError, RuntimeError, SafeTensorError):
        write("result.json", {"code": "UNSAFE_DESERIALIZATION"})
        return
    x, y = dataset("/test")
    predictions = (x @ w >= 0).float()
    write("result.json", {"accuracy": (predictions == y).float().mean().item(), "samples": len(x)})


def train():
    assert not Path("/test").exists() and " /test " not in Path("/proc/self/mountinfo").read_text()
    torch.cuda.set_per_process_memory_fraction(float(fraction), 0)
    x, y = dataset("/train")
    x, y = x.cuda(), y.cuda()
    if mode == "oom":
        # A request larger than physical memory exercises the CUDA allocator without consuming host RAM.
        torch.empty(torch.cuda.get_device_properties(0).total_memory + 1, dtype=torch.uint8, device="cuda")
        sys.exit(79)
    w = torch.zeros(4, 1, device="cuda")
    lines = []
    for epoch in range(1, 21):
        scores = x @ w
        loss = torch.nn.functional.binary_cross_entropy_with_logits(scores, y)
        w -= 0.05 * x.T @ (scores.sigmoid() - y) / len(y)
        ranked = y[scores.view(-1).argsort(descending=True)].view(-1)
        precision = ranked.cumsum(0) / torch.arange(1, len(y) + 1, device="cuda")
        ap = (precision * ranked).sum() / ranked.sum().clamp_min(1)
        lines.append(json.dumps(dict(epoch=epoch, loss=loss.item(), mAP=ap.item()), allow_nan=False))
        (out / "metrics.tmp").write_text("\n".join(lines) + "\n")
        (out / "metrics.tmp").replace(out / "metrics.jsonl")
    save_file({"weight": w.cpu()}, out / "model.safetensors")
    a = torch.linspace(0.01, 1, 128 * 64).reshape(128, 64)
    ref = a @ a.T
    delta = (ref - (a.cuda() @ a.cuda().T).cpu()).abs()
    write("result.json", dict(testVisible=Path("/test").exists(), dtype=str(ref.dtype),
          matmulTF32=torch.backends.cuda.matmul.allow_tf32, cudnnTF32=torch.backends.cudnn.allow_tf32,
          maxAbs=delta.max().item(), maxRel=(delta/ref.abs()).max().item(), fraction=float(fraction)))


if mode in ("train", "oom"):
    try:
        train()
    except torch.cuda.OutOfMemoryError as error:
        write("oom.json", {"type": type(error).__name__, "message": str(error)[:300]})
        time.sleep(60)  # Keep the context live until the external supervisor terminates the namespace.
        sys.exit(137)
else:
    from safetensors import SafetensorError as SafeTensorError
    evaluate()
