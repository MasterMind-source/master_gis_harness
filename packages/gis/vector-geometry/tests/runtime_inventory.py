"""Record actual loaded native-library/RPM/license identities without changing the runtime."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['OMP_NUM_THREADS'] = '1'
from osgeo import gdal, ogr, osr
import osgeo
import qgis.core
from qgis.core import Qgis, QgsGeometry


def identity(path):
    p = Path(path)
    return {'path': str(p), 'resolved': str(p.resolve()), 'bytes': p.stat().st_size, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()}


def main():
    # Exercise the exact used driver and native operations before sampling loaded libraries.
    ds = ogr.GetDriverByName('GPKG').CreateDataSource('/vsimem/inventory.gpkg')
    ds = None
    gdal.Unlink('/vsimem/inventory.gpkg')
    g = QgsGeometry.fromWkt('LINESTRING (0 0,1 0.1,2 0)')
    g.simplify(.2); g.makeValid(); g.area(); g.length()
    paths = sorted({line.split()[-1] for line in Path('/proc/self/maps').read_text().splitlines() if line.split()[-1].startswith('/') and '.so' in line.split()[-1]})
    files = [identity(p) for p in paths]
    rpm = subprocess.run(['rpm', '-qf', '--qf', '%{NAME}\n', *paths], text=True, capture_output=True, timeout=40)
    package_names = sorted({name for name in rpm.stdout.splitlines() if name and ' ' not in name})
    packages = subprocess.run(['rpm', '-q', '--qf', '%{NAME}\t%{VERSION}-%{RELEASE}.%{ARCH}\t%{LICENSE}\t%{SOURCERPM}\n', *package_names], text=True, capture_output=True, timeout=40)
    result = {'platform': platform.platform(), 'machine': platform.machine(), 'python': identity(sys.executable), 'pythonVersion': sys.version,
              'qgis': Qgis.QGIS_VERSION, 'gdal': gdal.VersionInfo('BUILD_INFO'), 'geos': '.'.join(str(v) for v in (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())),
              'proj': '.'.join(str(v) for v in (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())),
              'projDatabase': identity('/usr/share/proj/proj.db'), 'pythonModules': [str(Path(qgis.core.__file__)), str(Path(osgeo.__file__))],
              'loadedLibraries': files, 'rpmQuery': {'returncode': rpm.returncode, 'stderr': rpm.stderr}, 'rpmLicenses': packages.stdout.splitlines(), 'rpmLicenseReturncode': packages.returncode,
              'licenseClosureScope': 'Observed loaded ELF libraries and installed RPM license/source-package declarations, not legal review or complete optional-driver closure; no native redistribution',
              'networkEnabled': False}
    Path(sys.argv[1]).write_text(json.dumps(result, indent=2)+'\n')


if __name__ == '__main__':
    main()
