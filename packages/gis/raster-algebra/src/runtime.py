"""Use the installed raster IO runtime's network denial; inventory remains peer-owned."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path


def deny_network(io_backend):
    """Activate the existing peer's fail-closed Linux syscall policy."""
    spec = spec_from_file_location('algebra_peer_runtime', Path(io_backend).with_name('runtime.py'))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    module.deny_network()
