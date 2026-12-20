"""Entry inside the runner namespace. Packaged modules are pinned flat /app assets."""
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import resource
import runpy
import sys

limits = json.load(sys.stdin)
_, as_hard = resource.getrlimit(resource.RLIMIT_AS)
as_limit = limits["memoryBytes"]
if as_hard != resource.RLIM_INFINITY:
    as_limit = min(as_limit, as_hard)
resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
sys.path.insert(0, "/deps")
for source in limits.get("decodedSources", []):
    path = Path("/input") / source["path"]
    kind = source["artifact_kind"]
    if kind == "geotiff":
        with path.open("rb") as stream:
            if stream.read(4) not in (b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+"):
                raise ValueError("Decoded input is not a TIFF")
    else:
        from pyarrow.parquet import ParquetFile

        with ParquetFile(path) as table:
            has_geo = b"geo" in (table.schema_arrow.metadata or {})
            if has_geo != (kind == "geoparquet"):
                raise ValueError("Decoded Parquet kind differs from its geometry metadata")
spec = spec_from_file_location("gis_geoai_kit", "/app/__init__.py", submodule_search_locations=["/app"])
kit = module_from_spec(spec)
sys.modules[spec.name] = kit
spec.loader.exec_module(kit)
runpy.run_path("/input/experiment.py", run_name="__main__")
