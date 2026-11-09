"""System GDAL deployment evidence and Linux network syscall denial (libseccomp dependency)."""
import ctypes
import ctypes.util
import errno
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import sys


def deny_network():
    """Fail closed unless this process can block network sockets before parsing datasets."""
    library = ctypes.util.find_library('seccomp')
    if not library:
        raise RuntimeError('libseccomp is required for the Linux runtime')
    lib = ctypes.CDLL(library, use_errno=True)
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_syscall_resolve_name.restype = ctypes.c_int
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    ctx = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW; deny socket creation/connect below.
    if not ctx:
        raise RuntimeError('Cannot create network restriction')
    try:
        for name in (b'socket', b'connect', b'socketpair'):
            syscall = lib.seccomp_syscall_resolve_name(name)
            if syscall < 0 or lib.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, syscall, 0) != 0:
                raise RuntimeError('Cannot configure network restriction')
        if lib.seccomp_load(ctx) != 0:
            raise RuntimeError('Cannot activate network restriction')
    finally:
        lib.seccomp_release(ctx)


def record(path):
    path = Path(path).resolve()
    return {'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'sizeBytes': path.stat().st_size}


def inventory():
    """Measure loaded system components and package license records; redistribution is unverified."""
    from osgeo import gdal, osr
    import osgeo
    ref = osr.SpatialReference(); ref.ImportFromEPSG(4326)
    paths = {Path(sys.executable).resolve(), Path(osgeo.__file__)}
    paths.update(Path(osgeo.__file__).parent.glob('*.so'))
    for line in Path('/proc/self/maps').read_text().splitlines():
        path = line.split(maxsplit=5)[-1]
        if path.startswith('/') and '.so' in path and Path(path).is_file():
            paths.add(Path(path))
    records = [record(p) for p in sorted(paths)]
    packages = {}
    for item in records:
        result = subprocess.run(['rpm', '-qf', '--qf', '%{NEVRA}\t%{LICENSE}\t%{URL}\n', item['path']], capture_output=True, text=True)
        if result.returncode:
            continue
        for row in result.stdout.splitlines():
            nevra, license_id, url = row.split('\t', 2)
            if nevra in packages:
                continue
            licenses = subprocess.check_output(['rpm', '-q', '--licensefiles', nevra], text=True).splitlines()
            packages[nevra] = {'declaredLicense': license_id, 'upstream': url, 'licenseFiles': [record(p) for p in licenses if Path(p).is_file()]}
    return {'platform': platform.platform(), 'python': sys.version, 'gdalVersion': gdal.VersionInfo('RELEASE_NAME'), 'projVersion': '.'.join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro)), 'drivers': {name: dict(gdal.GetDriverByName(name).GetMetadata()) for name in ('ENVI', 'GTiff')}, 'files': records, 'systemPackages': packages, 'licenseReview': 'UNVERIFIED', 'distributionReady': False}


if __name__ == '__main__':
    print(json.dumps(inventory(), indent=2))
