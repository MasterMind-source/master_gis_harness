#!/bin/sh
set -eu
here=$(dirname "$0")
python3 -IB "$here/../build.py" gis-oci-gpu "$@"
python3 -IB "$here/../build.py" gis-oci-eval "$@"
exec python3 -IB "$here/verify.py" "$1"
