---
kind: upgrade-guide
description: "The GIS developer pack now requires a matching signed runtime and POSIX key storage."
---

# GIS developer pack startup

English | [中文](guide.zh.md)

## Change

Previous launchers started the authorized GIS developer pack without an instance signing store. The launcher now requires a signed runtime whose compiler accepts the instance extension settings, and a Host filesystem on which it can verify POSIX ownership and modes. Native Windows cannot meet the key custody check.

## Migration

1. Follow the [release procedure](../../../../scripts/gis-pack/README.md) to stage with `--include-dev`, sign and install the matching runtime. Set `directory` in the launcher's `policy.json` to the path returned by `install`.
2. Start the developer pack from a POSIX Host with `--authorize-geoai-dev` or IPC `authorizeGeoaiDev: true`. Confirm startup and the private `dev-extensions` directory under the instance. See [Host policy](../../../../packages/gis/launcher-core/README.md#host-policy) for storage requirements.
