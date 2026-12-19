"""Fixed worker environment for the GIS libraries and reviewed trainer."""
from files import require


def thread_env(memory, threads=1, cache=None):
    require(type(memory) is int and memory > 0 and type(threads) is int and threads > 0, 'CONFIG')
    limit = max(1, min(99999, ((memory + (1 << 20) - 1) >> 20) // 8))
    if cache is None:
        cache = limit
    require(type(cache) is int and 0 < cache <= limit, 'CONFIG')
    return dict(OMP_NUM_THREADS=str(threads), OPENBLAS_NUM_THREADS=str(threads),
                MKL_NUM_THREADS=str(threads), NUMEXPR_NUM_THREADS=str(threads),
                GDAL_NUM_THREADS=str(threads), RAYON_NUM_THREADS=str(threads), GDAL_CACHEMAX=str(cache))
