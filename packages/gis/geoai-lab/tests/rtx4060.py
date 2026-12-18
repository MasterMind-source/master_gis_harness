"""Run serially on an idle RTX 4060. Monitor loss intentionally requires an operator unlock."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sandbox-runner/host"))
import gpu


def expect(code, call):
    try:
        call()
    except gpu.Stop as exc:
        assert str(exc) == code, exc
        return code
    raise AssertionError("Expected " + code)


def test(job, root):
    data = json.dumps([[1, 2, 3, 4, 1], [-1, -2, -3, -4, 0]])
    (root / "train.json").write_text(data)
    (root / "test").write_text(data)
    events = []

    def notify(event):
        if event["event"] == "lease":
            assert expect("GPU_BUSY", gpu.reserve)
        if event["event"] != "sample":
            events.append(event)
            print(json.dumps(event), flush=True)

    def run(**override):
        gpu.supervise(job | override, notify, lambda: False)

    def clean():
        assert not (root / "published").exists()
        assert not list(root.glob(".gpu-*"))
        assert not gpu.docker("ps", "-aq", "--filter", "label=gis.reviewed.gpu=0")

    nv = gpu.Nvidia()
    before = nv.sample()
    assert not before["pids"]
    denied = expect("BLOCKED_NO_HW_VRAM_ISOLATION", lambda: run(script="import torch; torch.zeros(1,device='cuda')"))
    clean()
    assert not events and not nv.sample()["pids"]
    proof = dict(freeCode=dict(code=denied, leases=0, containers=0, computePids=[]))
    assert expect("OOM", lambda: run(mode="oom"))
    clean()
    lease, oom = events
    assert lease["budget"] == min(7680 * gpu.MIB, lease["baseline"]["free"] - 512 * gpu.MIB)
    assert oom["failure"] == "OOM" and oom["pids"] and oom["exitCode"] == 137 and not oom["after"]["pids"]
    assert oom["oom"]["type"] == "OutOfMemoryError" and "CUDA" in oom["oom"]["message"]
    assert not (gpu.STATE / "quarantine").exists()
    proof.update(oom=oom, lease=lease, concurrent="GPU_BUSY", partialPublications=0)
    events.clear()
    assert expect("VRAM", lambda: run(nvmlLimitBytes=64 * gpu.MIB))
    clean()
    threshold = events[-1]
    assert threshold["exitCode"] == 137 and threshold["peak"] >= 64 * gpu.MIB
    proof.update(threshold=threshold)
    events.clear()
    run()
    dest = root / "published"
    model = dest / "model.safetensors"
    fp32 = json.loads((dest / "result.json").read_text())
    assert not fp32["testVisible"] and not fp32["matmulTF32"] and not fp32["cudnnTF32"]
    assert fp32["dtype"] == "torch.float32" and fp32["maxAbs"] < 1e-4 and fp32["maxRel"] < 1e-5
    assert events[-1]["pids"] and events[-1]["exitCode"] == 0
    proof.update(fp32=fp32, training=events[-1])
    def evaluate(path, loader):
        return gpu.evaluate(job["image"], job["trainerSha256"], path, root / "test", loader)
    score = evaluate(model, "safetensors")
    assert score == dict(accuracy=1, samples=2)
    payload = root / "payload.safetensors"
    # A pickle GLOBAL/REDUCE would create a canary in the evaluator's sole writable output directory.
    payload.write_bytes(b"cbuiltins\nexec\n(S'open(\"/output/executed\",\"w\").close()'\ntR.")
    script = root / "custom.py"
    script.write_text('open("/output/executed","w").close()')
    denied = {}
    for loader, path in [("safetensors", payload), ("pickle", payload),
                         ("torch.load(weights_only=False)", payload), ("custom.py", script)]:
        denied[loader] = expect("UNSAFE_DESERIALIZATION", lambda: evaluate(path, loader))
    proof.update(evaluation=dict(score=score, rejected=denied, canaryExecuted=False,
                                 payloadSha256=hashlib.sha256(payload.read_bytes()).hexdigest()))
    return proof


class Disconnected(gpu.Nvidia):
    def sample(self):
        sample = super().sample()
        if sample["pids"]:
            # Lose the real NVML handle while the CUDA context is live.
            while self.lib.nvmlShutdown() == 0:
                pass
            return super().sample()
        return sample


def loss(job, root):
    (root / "train.json").write_text("[[1,2,3,4,1]]")
    def run():
        gpu.supervise(job, lambda event: None, lambda: False, Disconnected)
    lost = expect("MONITOR_LOST", run)
    denied = expect("QUARANTINED", run)
    assert not (root / "published").exists()
    assert not gpu.docker("ps", "-aq", "--filter", "label=gis.reviewed.gpu=0")
    return dict(reason=lost, renewal=denied, marker=str(gpu.STATE / "quarantine"))


if __name__ == "__main__":
    evidence = Path(sys.argv[1])
    build = json.loads((evidence / "gpu_image_build.json").read_text())
    assert build["abi"]["cudaAvailable"] and build["abi"]["gpu"] == "NVIDIA GeForce RTX 4060 Laptop GPU"
    with tempfile.TemporaryDirectory(prefix="gis-rtx4060-") as temp:
        job = dict(status=gpu.POLICY, mode="train", directory=temp, image=build["id"], timeoutMs=60000,
                   trainerSha256=build["staging"]["trainerSha256"], cgroupRamBytes=4 * 1024**3,
                   allocatorFraction=.75, nvmlLimitBytes=7680 * gpu.MIB, nvmlPollMs=20)
        name = sys.argv[2]
        result = {"safety": test, "loss": loss}[name](job, Path(temp))
        (evidence / (name + ".json")).write_text(json.dumps(dict(job=job, result=result), indent=2) + "\n")
