#!/usr/bin/env python3
"""Generate the R01 component, engine and public sample data inventory."""

import argparse
import json
from pathlib import Path

from probe import document


ENGINES = [
    ("GDAL", "MIT", "https://gdal.org/en/stable/license.html"),
    ("PROJ", "MIT", "https://proj.org/en/stable/about.html#license"),
    ("QGIS", "GPL-2.0-or-later", "https://github.com/qgis/QGIS/blob/master/COPYING"),
    ("GRASS GIS", "GPL-2.0-or-later", "https://grass.osgeo.org/about/license/"),
    ("PySheds", "GPL-3.0-or-later", "https://github.com/mdbartos/pysheds/blob/master/LICENSE"),
    ("Three.js", "MIT", "https://github.com/mrdoob/three.js/blob/dev/LICENSE"),
]

DATA = [
    ("MTA", "Follow the terms for the exact MTA dataset and distributor.",
     "https://www.mta.info/developers"),
    ("NYC DOT", "NYC Open Data terms apply to the selected DOT record. Check its source metadata.",
     "https://opendata.cityofnewyork.us/overview/#termsofuse"),
    ("USGS 3DEP", "USGS-produced 3DEP data are generally public domain. Check the source record for third-party terms.",
     "https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits"),
    ("Copernicus Sentinel-2", "Copernicus Sentinel data terms require an appropriate source acknowledgement.",
     "https://dataspace.copernicus.eu/terms-and-conditions"),
]


def distribution_licenses(root):
    result = {}
    for path in (root / "node_modules").glob("**/package.json"):
        value = json.loads(path.read_bytes())
        if "name" in value and "version" in value:
            key = (value["name"], value["version"])
            result[key] = {"name": key[0], "version": key[1], "license": value.get("license")}
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--installation", type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    packages = json.loads((output / "package-inventory.json").read_bytes())
    software = distribution_licenses(args.installation) if args.installation else {}
    for name, row in packages.items():
        version = row["version"]
        software[name, version] = {"name": name, "version": version, "license": row["license"], "sha256": row["sha256"]}
    (output / "sbom.json").write_bytes(document({
        "schemaVersion": 1,
        "software": [software[key] for key in sorted(software)],
        "engines": [{"name": name, "license": license, "licenseReference": url} for name, license, url in ENGINES],
        "publicSampleDatasets": [{"provider": provider, "terms": terms, "termsReference": url, "bundled": False}
                                 for provider, terms, url in DATA],
    }))
