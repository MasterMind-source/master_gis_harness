# Scientific computing image

English | [中文](README.zh.md)

Run `python3 -IB docker/build.py gis-oci-sci OUTPUT_DIRECTORY` from the repository root. The build uses the pinned Python 3.12 base on Linux x86_64 and installs the hashed wheels and pinned Debian runtime libraries over the network. The build is serialized and limited to one CPU and 3 GiB of memory with no build-container swap.

`requirements.in` lists the direct requirements. `requirements.lock` also pins their transitive dependencies and the SHA-256 of each selected wheel. To refresh the lock, run `pip install --dry-run --ignore-installed --only-binary=:all: --report resolution.json -r requirements.in` in the pinned base and use the `archive_info.hashes.sha256` from each selected wheel. `xgboost-cpu` provides the `xgboost` import with CPU support.

After building `gis-oci-sci:v9`, the script runs the smoke check as UID/GID 1000 with networking disabled, a read-only root filesystem, and a writable non-executable `/tmp`. Matplotlib uses the Agg backend and stores its cache in `/tmp`. Droid Sans Fallback provides glyphs for Chinese chart labels. The build report `OUTPUT_DIRECTORY/gis-oci-sci.json` records the image ID, size, and installed versions observed in the container.

```sh
docker run --rm --network none --read-only --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  gis-oci-sci:v9 python3 -c "$(cat docker/gis-oci-sci/smoke.py)"
```
