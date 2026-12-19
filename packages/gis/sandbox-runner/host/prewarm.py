"""Build a private CPython prefix cache from trusted Linux deployment sources."""
import argparse
from importlib.util import cache_from_source, find_spec
from pathlib import Path
import py_compile
import shutil
import sys
import sysconfig


def prewarm(cache, modules, app):
    """Compile stdlib, named installed packages and optional /app sibling modules."""
    stdlib = Path(sysconfig.get_path('stdlib'))
    sources = {
        path: path for path in stdlib.rglob('*.py')
        if not {'site-packages', 'dist-packages', 'test', 'tests'}.intersection(path.relative_to(stdlib).parts)
        and not path.is_symlink()
    }
    for name in modules:
        spec = find_spec(name)
        if spec is None or spec.origin is None:
            raise ValueError(f'Installed Python package required: {name}')
        entry = Path(spec.origin)
        if not entry.is_relative_to('/usr') or entry.suffix != '.py':
            raise ValueError(f'Python package source must be under /usr: {name}')
        paths = entry.parent.rglob('*.py') if spec.submodule_search_locations else [entry]
        sources.update((path, path) for path in paths if not path.is_symlink()
                       and not {'test', 'tests'}.intersection(path.relative_to(entry.parent).parts))
    for source in app:
        # backend.py and consumer.py are executed as scripts, so CPython never reads their .pyc.
        if source.suffix != '.py' or source.name in ('backend.py', 'consumer.py') or source.is_symlink():
            raise ValueError(f'Expected a packaged /app sibling module: {source}')
        target = Path('/app') / source.name
        if target in sources:
            raise ValueError(f'Duplicate Python module: {target}')
        sources[target] = source
    if not cache.is_absolute() or cache.parent.resolve(strict=True) != cache.parent:
        raise ValueError('Use an absolute cache path under a canonical trusted directory')
    cache.mkdir(mode=0o700)
    previous = sys.pycache_prefix
    sys.pycache_prefix = str(cache)
    try:
        for target, source in sorted(sources.items()):
            py_compile.compile(str(source), cfile=cache_from_source(str(target)), dfile=str(target),
                               doraise=True, invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
    except Exception:
        shutil.rmtree(cache)
        raise
    finally:
        sys.pycache_prefix = previous


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cache', type=Path, help='new absolute cache directory')
    parser.add_argument('--module', action='append', default=[], help='installed top-level Python module or package')
    parser.add_argument('--app', action='append', type=Path, default=[], help='trusted source staged at /app/<basename>')
    args = parser.parse_args()
    if any(not name.isidentifier() for name in args.module):
        parser.error('--module requires a top-level module name')
    prewarm(args.cache, args.module, args.app)


if __name__ == '__main__':
    main()
