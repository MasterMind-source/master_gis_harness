"""Filesystem and process settings for reviewed CPU templates."""
import argparse
import json
import os
import re
from pathlib import Path


def cap_threads(limits):
    """Apply the plan before importing native libraries and preserve tighter runner limits."""
    groups = {
        "OMP_NUM_THREADS": ("OMP_NUM_THREADS", "RAYON_NUM_THREADS", "NUMEXPR_NUM_THREADS"),
        "OPENBLAS_NUM_THREADS": ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "BLIS_NUM_THREADS",
                               "VECLIB_MAXIMUM_THREADS"),
        "GDAL_NUM_THREADS": ("GDAL_NUM_THREADS",),
    }
    for budget, names in groups.items():
        for name in names:
            raw = os.environ.get(name, "")
            inherited = int(raw) if re.fullmatch(r"[1-9][0-9]{0,8}", raw) else 1
            os.environ[name] = str(min(inherited, limits[budget]) if raw else limits[budget])


def roots():
    """Use runner mounts by default or existing disjoint directories in an offline process."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--input-root", default="/input", type=Path)
    parser.add_argument("--output-root", default="/output", type=Path)
    args = parser.parse_args()
    source, output = (path.resolve(strict=True) for path in (args.input_root, args.output_root))
    if not source.is_dir() or not output.is_dir() or source.is_relative_to(output) or output.is_relative_to(source):
        raise ValueError("Provide existing disjoint input and output directories")
    return source, output


def asset(root, path, suffix):
    """Resolve an assets-relative regular file without traversing symlinks."""
    pattern = r"assets/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\." + suffix
    if not isinstance(path, str) or len(path) > 240 or not re.fullmatch(pattern, path):
        raise ValueError(f"Use an assets-relative .{suffix} path")
    candidate = root / path
    if candidate.resolve(strict=True) != candidate or not candidate.is_file():
        raise ValueError("Use a regular asset file with a symlink-free path")
    return candidate


def sample_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", value):
        raise ValueError("Use sample IDs of up to 64 ASCII letters, digits, underscores or hyphens")
    return value


def read_json(path):
    def no_duplicate_keys(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError("Duplicate key in input JSON")
            obj[key] = value
        return obj

    def invalid_constant(_value):
        raise ValueError("Use finite JSON numbers")

    with path.open(encoding="utf-8") as data:
        return json.load(data, object_pairs_hook=no_duplicate_keys, parse_constant=invalid_constant)


def encode_document(value):
    """Encode the exact UTF-8 bytes used for frozen JSON documents and their digests."""
    return (json.dumps(value, allow_nan=False, sort_keys=True) + "\n").encode()


def write_results(output, *, documents, metrics):
    """Validate complete JSON output before exclusively creating result files."""
    encoded = {name: encode_document(value) for name, value in documents.items()}
    encoded["metrics.jsonl"] = b"".join(encode_document(dict(step=0, name=name, value=value))
                                        for name, value in metrics.items())
    for name, data in encoded.items():
        with (output / name).open("xb") as file:
            file.write(data)
