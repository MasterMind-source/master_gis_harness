"""Read uv distribution pins and SHA-256 pins for pure offline wheels."""
from pathlib import Path
import re


def read_lock():
    """Return uv RECORD digests (optional for existing pins) and whole-wheel digests."""
    records, wheels = {}, {}
    for row in Path(__file__).with_name("wheels.txt").read_text().splitlines():
        name, *hashes = row.split()
        digest = hashes[0] if hashes else None
        if len(hashes) > 1 or (digest and not re.fullmatch(r"[0-9a-f]{64}", digest)):
            raise SystemExit("Invalid SHA-256 for " + name)
        if name.endswith(".whl"):
            if not digest or not re.fullmatch(r"\w+-[\w.]+-py3-none-any\.whl", name) or name in wheels:
                raise SystemExit("Invalid pure wheel pin: " + name)
            wheels[name] = digest
        else:
            if not re.fullmatch(r"\w+-[\w.+]+", name) or name in records:
                raise SystemExit("Invalid uv pin: " + name)
            records[name] = digest
    return records, wheels
