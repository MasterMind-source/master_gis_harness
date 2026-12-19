#!/usr/bin/env bash
set -euo pipefail

mode=$1
shift
script_dir=$(dirname "$(realpath "$0")")
host=$(realpath "$script_dir/../..")
data_dir=${GIS_REGRESSION_DATA_DIR:-}
output_dir=${GIS_REGRESSION_OUTPUT_DIR:-}
flow_python=${GIS_FLOW_PYTHON:-}
wheel_cache=${GIS_UV_WHEEL_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/uv/wheels-v6/pypi}
while (($#)); do
  case "$1" in
    --host) host=$2 ;;
    --data-dir) data_dir=$2 ;;
    --output-dir) output_dir=$2 ;;
    --flow-python) flow_python=$2 ;;
    *) printf 'Unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
  shift 2
done
: "${data_dir:?Specify --data-dir or GIS_REGRESSION_DATA_DIR}"
: "${output_dir:?Specify --output-dir or GIS_REGRESSION_OUTPUT_DIR}"
host=$(realpath -e "$host")
data_dir=$(realpath -e "$data_dir")
output_dir=$(realpath -m "$output_dir")
output_parent="$output_dir"
while [[ ! -d "$output_parent" ]]; do
  output_parent=$(dirname "$output_parent")
done
if git -C "$output_parent" rev-parse --show-toplevel >/dev/null 2>&1 ||
   [[ "$output_dir/" == "$host/"* || "$output_dir/" == "$data_dir/"* ]]; then
  printf 'Use an output directory outside the checkout and dataset directory.\n' >&2
  exit 2
fi
[[ -z "$flow_python" ]] || flow_python=$(realpath -es "$flow_python")
mkdir -p "$output_dir"
mkdir "$output_dir/nyc"
git -C "$host" rev-parse HEAD > "$output_dir/host-revision.txt"
git -C "$host" status --short --untracked-files=no > "$output_dir/host-tracked-status.txt"
cp "$script_dir/datasets.manifest.json" "$output_dir/"
export GIS_REGRESSION_HOST="$host"
export PROJ_NETWORK=OFF GDAL_PAM_ENABLED=NO QT_QPA_PLATFORM=offscreen
export NUMBA_DISABLE_JIT=1 NUMBA_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
export PYTHONDONTWRITEBYTECODE=1
unset NODE_OPTIONS
python=/usr/bin/python3

trace() {
  printf '%q ' "$@" >> "$output_dir/commands.log"
  printf '\n' >> "$output_dir/commands.log"
  "$@"
}

run_isolated() {
  trace bwrap --die-with-parent --unshare-net --ro-bind / / --bind "$lane" "$lane" \
    --proc /proc --dev /dev --setenv HOME "$lane/home" --setenv TMPDIR "$lane/tmp" \
    --setenv MPLCONFIGDIR "$lane/tmp" --chdir "$lane" -- "$@"
}

pack() {
  local package manifest name archive
  for package in "$@"; do
    manifest="$host/packages/$package/package.json"
    name=$(jq -er .name "$manifest")
    archive=$(run_isolated npm pack --ignore-scripts --offline --cache "$lane/npm-cache" \
      --pack-destination "$lane/archives" "$host/packages/$package")
    tar -xzf "$lane/archives/$archive" -C "$lane"
    mv "$lane/package" "$lane/node_modules/$name"
    test -s "$lane/node_modules/$name/lib/index.js"
    (cd "$lane" && sha256sum "archives/$archive") >> "$lane/archives.sha256"
  done
}

prepare_lane() {
  mkdir -p "$lane"/{archives,node_modules/@deepseek-ai,workspace,evidence,home,tmp}
  cp "$script_dir/source-peers.mjs" "$lane/"
}

run_driver() {
  cp "$script_dir/$1" "$lane/"
  run_isolated node --import "$host/node_modules/tsx/dist/esm/index.mjs" \
    --import "$lane/source-peers.mjs" "$lane/$1"
}

lane="$output_dir/nyc"
prepare_lane
run_isolated "$python" -I -B "$script_dir/verify-datasets.py" "$script_dir/datasets.manifest.json" "$data_dir" nyc evidence/datasets.json
pack gis/spatial-join
run_isolated "$python" -I -B "$script_dir/prepare-nyc.py" "$data_dir/nyc" "$script_dir/datasets.manifest.json"
run_driver nyc-native.mjs
font=$(fc-match --format '%{file}' 'sans:lang=zh-cn')
run_isolated "$python" -I -B "$script_dir/verify-nyc.py" "$font"
run_isolated "$python" -I -B "$script_dir/prepare-nyc-preview.py"
[[ "$mode" != nyc ]] || exit 0

lane="$output_dir/raleigh"
mkdir "$lane"
prepare_lane
run_isolated "$python" -I -B "$script_dir/verify-datasets.py" "$script_dir/datasets.manifest.json" "$data_dir" raleigh evidence/datasets.json
cp "$data_dir/raleigh/usgs-3dep.tif" "$lane/workspace/dem.tif"
cp "$output_dir/nyc/workspace/nyc-review-web-layers.gpkg" "$lane/workspace/"
# Delivery export resolves recorded artifact identities through the Session evidence tool.
evidence_packages=("$host"/packages/gis/*-evidence)
if ((${#evidence_packages[@]} != 1)) || [[ ! -f "${evidence_packages[0]}/package.json" ]]; then
  printf 'Expected one GIS Session evidence provider in the host checkout.\n' >&2
  exit 1
fi
GIS_EVIDENCE_PACKAGE=$(jq -er .name "${evidence_packages[0]}/package.json")
export GIS_EVIDENCE_PACKAGE
pack "gis/${evidence_packages[0]##*/}" preset/gis-workbench-policy api/job-controller
run_isolated node "$host/packages/gis/bundle-manifest/compile.mjs" --packs > "$lane/evidence/pack-directory.json"
cartography_plugins=$(jq -er '.packs["gis-pack-cartography-pro"].plugins[] | "gis/" + ltrimstr("gis-")' \
  "$lane/evidence/pack-directory.json")
mapfile -t cartography <<< "$cartography_plugins"
pack gis/terrain-derivatives gis/terrain-surface-model gis/terrain-visibility gis/raster-statistics \
  "${cartography[@]}" gis/asset-registry gis/plugin-catalog gis/sandbox-runner gis/hydro-flood gis/hydro-terrainflow \
  gis/hydro-watershed gis/data-preview gis/delivery-export gis/stat-interpolation gis/ext-gdal-ogr
if [[ -z "$flow_python" ]]; then
  run_isolated "$python" -I -B "$script_dir/prepare-flow-python.py" "$wheel_cache" "$lane/py"
  flow_python="$lane/py/bin/python3"
fi
export GIS_FLOW_PYTHON="$flow_python"
run_isolated "$flow_python" -I -B -c 'from pysheds.grid import Grid; from osgeo import gdal; from importlib.metadata import version; print(version("pysheds"), gdal.VersionInfo())' > "$lane/evidence/pysheds-probe.log"
run_isolated "$python" -I -B "$script_dir/prepare-raleigh-fixtures.py" "$lane/workspace"
run_driver raleigh-workbench.mjs
run_isolated "$python" -I -B "$script_dir/verify-raleigh.py" "$lane" "$data_dir/raleigh/usgs-3dep.tif"
