"""Isolated worker bootstrap. Refuse deserialization before importing any payload."""
import _pickle
import marshal
import pickle
import runpy
import shelve
import sys


def denied(*args, **kwargs):
    raise PermissionError('DESERIALIZATION_DENIED')


class BlockedUnpickler:
    __init__ = load = denied


# Joblib subclasses the Python implementation and copies its opcode table.
pickle._Unpickler.__init__ = pickle._Unpickler.load = denied
pickle._load = pickle._loads = denied
for module in (pickle, _pickle):
    module.load = module.loads = denied
    module.Unpickler = BlockedUnpickler
shelve.Unpickler = BlockedUnpickler
shelve.open = denied


def restricted_loads(loads):
    def load_bytecode(*args, **kwargs):
        if sys._getframe(1).f_globals is not sys.modules['_frozen_importlib_external'].__dict__:
            denied()
        return loads(*args, **kwargs)
    return load_bytecode


marshal.load = denied
marshal.loads = restricted_loads(marshal.loads)
if 'gis_sci' in sys._xoptions:
    # Dask normally unpickles expression classes to test deterministic task names.
    from dask.base import normalize_token

    normalize_type = normalize_token.dispatch(type)

    @normalize_token.register(type)
    def class_token(cls):
        if cls.__module__.startswith('dask.'):
            return cls.__module__, cls.__qualname__
        return normalize_type(cls)


sys.argv.pop(0)
if sys.argv[0] == '/extension':
    sys.path.append(sys.argv.pop(0))
runpy.run_path(sys.argv[0], run_name='__main__')
