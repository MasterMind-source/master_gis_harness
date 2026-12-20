"""Read-only raster inspection adapter."""
import argparse, errno, json, resource
from pathlib import Path

def require(condition, code, message):
    if not condition: raise Refusal(code, message)
class Refusal(Exception):
    def __init__(self,code,message): self.code=code; super().__init__(message)

def main(job_path, runtime):
    try:
        job = json.loads(job_path.read_text())
        memory = job['limits']['memoryBytes']
        runtime.require(type(memory) is int and 268435456 <= memory <= 4294967296, 'CONTRACT', 'Invalid memory budget')
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = memory
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        runtime.deny_network()
        result = runtime.inspect(job)
        sources = job.get('decodedSources', [])
        if sources:
            raster = result['files'][0]
            runtime.require(result['driver'] == 'GTiff' and all(
                source['artifact_kind'] == 'geotiff' and source['path'] == raster['path']
                and source['sha256'] == raster['sha256'] for source in sources),
                'DECODED_SOURCE_CHANGED', 'Decoded GeoTIFF differs from its supplied SHA-256')
            result['decodedSources'] = sources
    except runtime.Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
        if hasattr(error, 'metrics'):
            result['metrics'] = error.metrics
    except OSError as error:
        code = {errno.ENOENT: 'NOT_FOUND', errno.EACCES: 'PERMISSION', errno.EPERM: 'PERMISSION', errno.ELOOP: 'SYMLINK', errno.ENOTDIR: 'NOT_FILE'}.get(error.errno, 'RASTER_READ_FAILED')
        result = {'success': False, 'code': code, 'message': 'Input could not be safely read'}
    except Exception as error:
        result = {'success': False, 'code': 'RASTER_READ_FAILED', 'message': 'Raster inspection failed: ' + type(error).__name__}
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))
