"""Consume installed raster.inspect / raster.prepare_pair Python resources without copying IO."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path


def load_peer(path, name):
    """Load a host-resolved peer resource; request parameters cannot choose modules."""
    target = Path(path)
    if not target.is_absolute() or not target.is_file():
        raise RuntimeError('Installed raster peer resource required')
    spec = spec_from_file_location(name, target)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def peers(job):
    """Return existing inspector and grid snapshot/no-replace implementations."""
    return (load_peer(job['peers']['io'], 'algebra_inspector'),
            load_peer(job['peers']['grid'], 'algebra_grid'))
