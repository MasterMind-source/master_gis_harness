"""Create an offline PySheds venv using unpacked wheels from uv's cache."""

from pathlib import Path
import sys
import sysconfig
import venv

cache, target = map(Path, sys.argv[1:])
venv.EnvBuilder(system_site_packages=True).create(target)
site = Path(sysconfig.get_path("purelib", vars={"base": str(target)}))
python_tag = f"cp{sys.version_info.major}{sys.version_info.minor}"
requirements = {
    "pysheds": "0.5-py3",
    "geojson": "3.3.0-py3",
    "looseversion": "1.3.0-py2",
    "numba": f"0.68.1-{python_tag}",
    "llvmlite": f"0.50.0-{python_tag}",
    "affine": "3.0.1-py3",
    "pyproj": f"3.8.0-{python_tag}",
    "rasterio": f"1.5.2-{python_tag}",
    "scikit-image": f"0.26.0-{python_tag}",
    "imageio": "2.38.2-py3",
    "tifffile": "2026.11.16-py3",
    "lazy-loader": "0.6-py3",
    "networkx": "3.7-py3",
    "click-plugins": "1.1.1.2-py2",
    "cligj": "0.7.2-py3",
    "pandas": f"3.1.1-{python_tag}",
    "python-dateutil": "4.0.0-py3",
    "scipy": f"1.18.1-{python_tag}",
}
paths = []
for package, version in requirements.items():
    matches = sorted(
        path.resolve()
        for path in (cache / package).glob(version + "*")
        if path.is_dir()
    )
    if len(matches) != 1:
        raise ValueError(
            f"Expected one unpacked wheel for {package}/{version} in {cache}; use --flow-python or GIS_UV_WHEEL_CACHE"
        )
    paths.append(str(matches[0]))
(site / "regression-wheels.pth").write_text("\n".join(paths) + "\n")
