#!/usr/bin/env python3
"""Fixed PDAL LAS/LAZ recipes with conservative path, resource and publication checks."""
import argparse, hashlib, json, math, os, re, shutil, subprocess, tempfile
from pathlib import Path

OPS = {"inspect", "convert", "clip", "tile"}
FORMATS = {"las": ".las", "laz": ".laz"}
class Refusal(Exception):
    def __init__(self, code, message): self.code, self.message = code, message
def refuse(code, message): raise Refusal(code, message)
def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""): h.update(chunk)
    return h.hexdigest()
def safe_rel(value):
    if not isinstance(value, str) or not value or len(value) > 1024 or value.startswith("/") or "\\" in value or "\x00" in value or ":" in value: refuse("PATH_DENIED", "Use a bounded workspace-relative POSIX path")
    parts = value.split("/")
    if any(p in {"", ".", ".."} or p.startswith(".gis-pointcloud-io-") for p in parts): refuse("PATH_DENIED", "Path traversal and private staging components are forbidden")
    return parts
def safe_path(root, value, *, output=False):
    parts = safe_rel(value); cur = root
    for part in parts[:-1]:
        cur = cur / part
        if cur.is_symlink() or not cur.is_dir(): refuse("PATH_DENIED", "Path parents must be existing nonsymlink directories")
    target = cur / parts[-1]
    if target.is_symlink(): refuse("PATH_DENIED", "Symlinks are not accepted")
    if output and target.exists(): refuse("OUTPUT_EXISTS", "Output path already exists")
    return target
def run_pdal(binary, args, *, stdin=None, timeout=120):
    try: p = subprocess.run([binary, *args], input=stdin, text=True, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as e: refuse("BACKEND_UNAVAILABLE", f"PDAL could not complete: {e}")
    if p.returncode: refuse("PROCESS_FAILED", (p.stderr or p.stdout or "PDAL failed")[-2000:])
    return p.stdout
def info(binary, path):
    fmt = path.suffix.lower()[1:]
    if fmt not in FORMATS: refuse("FORMAT_UNSUPPORTED", "Use a LAS or LAZ point-cloud file")
    raw = run_pdal(binary, ["info", "--all", str(path)])
    try: data = json.loads(raw)
    except json.JSONDecodeError: refuse("FORMAT_UNSUPPORTED", "PDAL did not return JSON metadata")
    meta = data.get("metadata") or {}
    count = int(meta.get("count", 0)); bounds = [meta.get("minx"), meta.get("miny"), meta.get("maxx"), meta.get("maxy")]
    if count < 0 or len(bounds) != 4 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in bounds): refuse("FORMAT_UNSUPPORTED", "Point-cloud extent is missing or nonfinite")
    crs = meta.get("spatialreference") or ((meta.get("srs") or {}).get("wkt"))
    reader = str(data.get("reader") or meta.get("reader") or "").lower()
    if reader not in {"readers.las", "readers.laszip", "readers.copc"}: refuse("FORMAT_UNSUPPORTED", "Only LAS/LAZ readers are enabled")
    return {"path": str(path), "sha256": digest(path), "size_bytes": path.stat().st_size, "format": fmt, "point_count": count, "bounds": bounds, "crs": crs, "scale_offset": [meta.get("scale_x"), meta.get("scale_y"), meta.get("scale_z"), meta.get("offset_x"), meta.get("offset_y"), meta.get("offset_z")]}
def validate(req, limits):
    if not isinstance(req, dict) or set(req) - {"operation", "input", "output_dir", "target_format", "bounds", "bounds_crs", "tile_size", "origin", "max_points_per_tile"}: refuse("INVALID_ARGUMENT", "Unknown pointcloud.io property")
    op = req.get("operation");
    if op not in OPS or not isinstance(req.get("input"), str) or not isinstance(req.get("output_dir"), str): refuse("INVALID_ARGUMENT", "operation, input and output_dir are required")
    safe_rel(req["input"]); safe_rel(req["output_dir"])
    if op == "convert" and req.get("target_format") not in FORMATS: refuse("INVALID_ARGUMENT", "convert requires target_format las or laz")
    if op == "clip":
        b = req.get("bounds")
        if not isinstance(b, list) or len(b) != 4 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in b) or not b[0] < b[2] or not b[1] < b[3] or not isinstance(req.get("bounds_crs"), str) or not req["bounds_crs"]: refuse("INVALID_ARGUMENT", "clip requires finite increasing bounds and bounds_crs")
    if op == "tile":
        if not isinstance(req.get("tile_size"), (int, float)) or not math.isfinite(req["tile_size"]) or req["tile_size"] <= 0: refuse("INVALID_ARGUMENT", "tile_size must be positive")
        o = req.get("origin")
        if not isinstance(o, list) or len(o) != 2 or not all(isinstance(x, (int, float)) and math.isfinite(x) for x in o): refuse("INVALID_ARGUMENT", "tile requires finite two-dimensional origin")
        if req.get("max_points_per_tile", limits["maxPoints"]) > limits["maxPoints"]: refuse("RESOURCE_LIMIT", "max_points_per_tile exceeds host budget")
def pipeline(binary, spec, timeout): run_pdal(binary, ["pipeline", "--stdin"], stdin=json.dumps({"pipeline": spec}), timeout=timeout)
def public_file(record): return {k: record[k] for k in ("path", "sha256", "size_bytes", "format", "point_count", "bounds", "crs")}
def qc_file(binary, path, expected_format=None, max_points=5000000):
    out = info(binary, path)
    if out["point_count"] > max_points: refuse("RESOURCE_LIMIT", "point count exceeds host budget")
    if expected_format and out["format"] != expected_format: refuse("OUTPUT_QC_FAILED", "output format mismatch")
    return out

def verify_clip_crs(declared, embedded):
    """Check the horizontal crop coordinates against the staged LAS metadata."""
    from osgeo import osr

    if not isinstance(embedded, str) or not embedded or len(embedded) > 8192 or len(declared) > 8192:
        refuse("CRS_UNVERIFIED", "Clipping requires a readable embedded CRS and explicit bounds CRS")
    epsg = re.fullmatch(r"EPSG:([1-9][0-9]{0,5})", declared, re.IGNORECASE)
    with osr.ExceptionMgr(useExceptions=False):
        source, bounds = osr.SpatialReference(), osr.SpatialReference()
        osr.SetPROJEnableNetwork(False)
        if source.ImportFromWkt(embedded) != 0:
            refuse("CRS_UNVERIFIED", "Embedded point-cloud CRS could not be read")
        status = bounds.ImportFromEPSG(int(epsg[1])) if epsg else bounds.ImportFromWkt(declared)
        if status != 0 or source.DemoteTo2D() != 0 or bounds.DemoteTo2D() != 0:
            refuse("CRS_UNVERIFIED", "Use a valid EPSG code or WKT for the horizontal bounds CRS")
        source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        bounds.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        if not source.IsSame(bounds):
            refuse("CRS_MISMATCH", "Clip bounds must use the point cloud's embedded horizontal CRS")

def main(job):
    req, root, binary, limits = job["request"], Path(job["root"]).resolve(), job["pdalBinary"], job["limits"]; validate(req, limits)
    source = safe_path(root, req["input"])
    if not source.is_file() or source.stat().st_size > limits["maxFileBytes"]: refuse("BUDGET_EXCEEDED", "input missing or exceeds file budget")
    before = info(binary, source); before["path"] = req["input"]
    if req["operation"] == "clip":
        verify_clip_crs(req["bounds_crs"], before["crs"])
    if req["operation"] == "inspect": outputs = []
    else:
        output_root = safe_path(root, req["output_dir"], output=True); stage = Path(tempfile.mkdtemp(prefix=".gis-pointcloud-io-", dir=str(root)))
        try:
            if req["operation"] == "convert":
                fmt = req["target_format"]; output = stage / (Path(req["input"]).stem + FORMATS[fmt]); spec = [{"type": "readers.las", "filename": str(source)}, {"type": f"writers.{fmt}", "filename": str(output)}]
                try: pipeline(binary, spec, limits.get("timeoutMs", 120))
                except Refusal as e:
                    if fmt == "laz" and e.code == "PROCESS_FAILED": refuse("FORMAT_UNSUPPORTED", "This PDAL build has no approved LAZ writer")
                    raise
                staged = [output]
            elif req["operation"] == "clip":
                fmt = before["format"]; output = stage / (Path(req["input"]).stem + "-clip" + FORMATS[fmt]); spec = [{"type": "readers.las", "filename": str(source)}, {"type": "filters.crop", "bounds": f"([{req['bounds'][0]},{req['bounds'][2]}],[{req['bounds'][1]},{req['bounds'][3]}])"}, {"type": f"writers.{fmt}", "filename": str(output)}]; pipeline(binary, spec, limits.get("timeoutMs", 120)); staged = [output]
            else:
                fmt = before["format"]; tile_dir = stage / "tiles"; tile_dir.mkdir(); split = {"type": "filters.splitter", "length": req["tile_size"], "origin_x": req["origin"][0], "origin_y": req["origin"][1]}; spec = [{"type": "readers.las", "filename": str(source)}, split, {"type": f"writers.{fmt}", "filename": str(tile_dir / ("tile-#." + fmt))}]; pipeline(binary, spec, limits.get("timeoutMs", 120)); staged = sorted(tile_dir.glob("*." + fmt));
                if not staged: refuse("OUTPUT_QC_FAILED", "tile operation produced no tiles")
                if len(staged) > 200: refuse("RESOURCE_LIMIT", "tile count exceeds host budget")
            outputs = [qc_file(binary, p, fmt, limits["maxPoints"]) for p in staged]
            if req["operation"] == "tile" and any(x["point_count"] > req.get("max_points_per_tile", limits["maxPoints"]) for x in outputs): refuse("RESOURCE_LIMIT", "tile point count exceeds max_points_per_tile")
            if sum(x["size_bytes"] for x in outputs) > limits["maxOutputBytes"]: refuse("RESOURCE_LIMIT", "output bytes exceed host budget")
            if source.stat().st_size != before["size_bytes"] or digest(source) != before["sha256"]: refuse("INPUT_CHANGED", "input changed during operation")
            output_root.mkdir()
            published = []
            for record, staged_file in zip(outputs, staged):
                rel = Path(req["output_dir"]) / staged_file.relative_to(stage / "tiles" if req["operation"] == "tile" else stage); destination = root / rel; destination.parent.mkdir(parents=True, exist_ok=True); shutil.copyfile(staged_file, destination); record["path"] = str(rel); published.append(public_file(record))
            manifest = {"tool": "pointcloud.io", "operation": req["operation"], "outputs": published}; (output_root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
            outputs = published
        finally:
            shutil.rmtree(stage, ignore_errors=True)
    req_hash = hashlib.sha256(json.dumps(req, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"success": True, "tool": "pointcloud.io", "operation": req["operation"], "input": {k: before[k] for k in ("path", "sha256", "size_bytes", "format", "point_count", "bounds", "crs")}, "outputs": outputs, "qc": {"status": "PASS", "checks": ["source_hash", "pdal_readback", "point_count", "bounds", "crs"], "warnings": ["scientific accuracy and classification are unverified"]}, "provenance": {"session_id": job["sessionId"], "call_id": job["callId"], "backend": {"name": "PDAL", "version": "2.9.3", "binary": binary}, "parameters_hash": req_hash}, "limitations": ["No reprojection, classification, filtering or surface generation", "COPC and remote inputs are not enabled", "Scientific and business validation is UNVERIFIED"]}
if __name__ == "__main__":
    parser = argparse.ArgumentParser(); parser.add_argument("--job", required=True); args = parser.parse_args()
    try: print(json.dumps(main(json.loads(Path(args.job).read_text())), ensure_ascii=False, separators=(",", ":")))
    except Refusal as e: print(json.dumps({"success": False, "code": e.code, "message": e.message}))
    except Exception as e: print(json.dumps({"success": False, "code": "PROCESS_FAILED", "message": type(e).__name__}))
