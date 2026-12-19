"""Entry inside the runner namespace. Packaged modules are pinned flat /app assets."""
from importlib.util import module_from_spec, spec_from_file_location
import json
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
spec = spec_from_file_location("gis_geoai_kit", "/app/__init__.py", submodule_search_locations=["/app"])
kit = module_from_spec(spec)
sys.modules[spec.name] = kit
spec.loader.exec_module(kit)
runpy.run_path("/input/experiment.py", run_name="__main__")
