"""Check input bytes before staging any derived GIS fixtures."""

from hashlib import file_digest
import json
from pathlib import Path
import sys

manifest, data, region, report = sys.argv[1:]
verified = []
for entry in json.loads(Path(manifest).read_text())["datasets"]:
    if not entry["file"].startswith(region + "/"):
        continue
    path = Path(data) / entry["file"]
    with path.open("rb") as source:
        digest = file_digest(source, "sha256").hexdigest()
    if path.stat().st_size != entry["bytes"] or digest != entry["sha256"]:
        raise ValueError(f"Dataset bytes differ from manifest for {path}: {digest}")
    verified.append(entry)
if not verified:
    raise ValueError(f"Manifest has no datasets for {region}")
Path(report).write_text(
    json.dumps({"status": "PASS", "datasets": verified}, indent=2) + "\n"
)
