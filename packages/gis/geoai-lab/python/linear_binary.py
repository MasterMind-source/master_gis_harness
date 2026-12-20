"""Deterministic full-batch binary logistic regression on four bounded features."""
import json
from math import exp, fsum, log1p
from pathlib import Path
import sys

config = json.load(sys.stdin)
rows = json.loads(Path("/input/train.json").read_bytes())
if not isinstance(rows, list) or not 1 <= len(rows) <= 65536 or not all(
    isinstance(row, list) and len(row) == 5 and row[-1] in (0, 1)
    and all(type(v) in (float, int) and abs(v) <= 100 for v in row) for row in rows
):
    raise ValueError("Expected four bounded features and a binary target")

weights = [0.] * 4
output = Path("/output")
with (output / "metrics.jsonl").open("x") as stream:
    for epoch in range(1, config["epochs"] + 1):
        scores = [fsum(x*w for x, w in zip(row, weights)) for row in rows]
        errors = [1 / (1 + exp(-max(-700, min(700, s)))) - row[-1] for row, s in zip(rows, scores)]
        for i in range(4):
            weights[i] -= .05 * fsum(row[i]*e for row, e in zip(rows, errors)) / len(rows)
        loss = fsum(max(0., s) - s*row[-1] + log1p(exp(-abs(s))) for row, s in zip(rows, scores))
        print(json.dumps(dict(epoch=epoch, loss=loss / len(rows)), allow_nan=False), file=stream)
(output / "model.json").write_text(json.dumps(dict(weight=weights), allow_nan=False) + "\n")
