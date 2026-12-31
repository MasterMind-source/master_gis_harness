---
description: "Run isolated GIS computations and publish verified files without overwriting an existing destination."
kind: package-library
---

# @deepseek-ai/dsh-gis-sandbox-runner

English | [中文](README.zh.md)

## Summary

GIS adapters use `withSandbox` to compute from private snapshots. The host verifies source identity, artifact hashes and adapter readback before publication. An existing destination remains intact.

## Table of Contents

- [Usage](#usage)
- [Data integrity](#data-integrity)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="usage"></a>
## Usage

On Linux, `superviseGpu` starts the [fixed trainer supervisor](host/gpu.py) with a local image ID and trainer SHA-256 pinned in both the supervisor and [GeoAI trainer](../geoai-lab/README.md#dev-note). Launched OCI instances use the same recorded CLI and connection for probes, execution and cleanup. A missing binding blocks these operations. The detection evaluator uses a separate pinned CPU image and returns JSON over stdout. Pass `gpuDeviceUuid` to select a physical GPU. Without it, the broker tries discovered UUIDs in driver order. NVML resolves the device node and the offline, read-only container receives the same UUID in `CUDA_VISIBLE_DEVICES`, equal memory and memory-plus-swap limits and a 64-process limit.

Both static inspection and geographic holdout scoring use the pinned local `gis-oci-eval:v7` image with no network or GPU access. `verify.py --eval-only` checks the tag against the pinned image ID and audits forbidden packages in the evaluation entrypoint runtime (`/opt/python/bin/python3.12`). The runner mounts digest-checked private copies read-only. For YOLO11, it checks the publication and single test scene against the frozen split, then mounts only the graph as `/best.onnx` and the scene directory as `/test` for the image’s detector. Other tasks mount the reviewed reader. The CPU evaluator rejects pickle and object arrays. The runner rejects unsafe extensions, symlinks and path traversal before launching the container. See the [GeoAI package](../geoai-lab/README.md#dev-note) for artifact formats and readback results.

Ordinary CPU workers see an empty `CUDA_VISIBLE_DEVICES` and no GPU device mounts. The vision supervisor checks the installed [worker](host/vision_driver.py) digest, the requested UUID and the fit manifest before mounting private copies. For `pytorch_pixel_regression`, the only input data are the fit manifest, six train and validation arrays and the validation window coordinates. The supervisor checks their digests and publishes the frozen split digest alongside the ONNX model digest in the receipt-bound manifest. The final heartbeat records `peakVramBytes` above the NVML baseline. A retained device is identified in `SandboxError.quarantine` with the reason for inspection.

`withSandbox(spec, signal, inspect)` holds a transaction for one trusted GIS adapter. The adapter authorizes a canonical workspace, supplies the packaged Python worker, relative source names, byte budgets, a combined cancellation and deadline signal, and the complete expected output set. A missing destination permits probes and in-memory results only. The host needs Python 3.13+ with SQLite. On Windows, set `GIS_HOST_PYTHON` to the absolute path of the trusted executable. The broker requires a protected NTFS directory DACL with explicit owner-only grants that children inherit. It pins the database, WAL and SHM through close and verifies the rollback journal by handle across the switch to WAL. On Unix the variable overrides the system interpreter.

`GIS_SANDBOX_MODE` selects `L1_BWRAP` on Linux by default and `L1_OCI` elsewhere. OCI uses `GIS_OCI_ENGINE=docker` or `podman` with locally provisioned images. The default image is `gis-oci-cpu:v7`. SAGA uses `gis-oci-saga:v7`. Keep approved runtime trees separate from workspaces. Linux binds them read-only at adapter-specific paths. OCI requires those resources inside the image. The helper verifies exit and removes the network-isolated container before returning worker output. OCI workers for `time-cube`, `stat-pattern` and `stat-regression` use separate interpreters at `/opt/venvs/<package>/bin/python3`. A missing environment fails the task.

The [QGIS desktop supervisor](host/desktop_isolation.py) always uses `L1_BWRAP`. It inspects the project copy read-only, then starts the desktop with a writable private copy. Neither process can access the original workspace or the Host network.

Set `image` to `sci` to select the offline `gis-oci-sci:v9` interpreter. This profile defaults to OCI and rejects explicit BWRAP mode. The host checks the local tag against the fixed image ID before each launch and creates the container by ID with pulls and networking disabled. A successful scientific worker run returns the image ID used by the Host. On `IMAGE_UNAVAILABLE` or `IMAGE_MISMATCH`, check the local build against `SCI_ID` in `host/runner.py`.

For metadata discovery on Linux, `withSandbox` accepts a `scientific-inspection` request with a local image and a deadline signal. The runner reserves memory and one CPU thread, mounts the authorized dataset and reader read-only, disables networking and image pulls, and removes the container before returning bounded stdout. The caller rechecks the source and validates the response before indexing.

On POSIX hosts, the OCI runner uses the GIS host user's UID and primary GID so the worker can access the private task directories. A zero UID or GID returns `OCI_NON_ROOT_REQUIRED` before container creation.

Operators, codecs and workflow planners verify signed manifests against the configured domain without loading the authoring plugin. `RevocationReader.open(path, key, minCheckpoint)` checks the signed log, checkpoint and floor against the separate Host journal in `.gis-revocation-pins`. The optional external checkpoint pins a verified prefix of the same log. Missing or inconsistent state blocks all three modes. `checkSnapshotAccess` requires an enabled selection for execution and a matching approved manifest digest for resume. Revocation blocks both. Historical audit reports revocation without granting execution.

Use `refresh()` to open a new reader that requires the currently pinned log prefix. If callers share one reader, use `refreshCheckpoint()` to adopt the verified checkpoint on that instance. A failed refresh preserves the prior pin.

Pass `extensionSnapshot` to `withSandbox`, `runStaged` or `withWorkspace`. Supply the absolute `snapshotDirectory` ending in the approved `snapshot_id`, that same lowercase ID, and an independently pinned Ed25519 SPKI `publicKeyPem`. An optional `manifest_sha256` pins the exact signed bytes. Match the signed profile to `gis-oci-cpu` or `sci`. Keep the store and signing keys outside task inputs and deployments. Extension tasks omit the shared bytecode cache and reject custom deployments, GRASS and PostGIS.

The host needs Python `cryptography` for extension tasks. It copies `manifest.json`, `signature.json` and `payload/` into private task staging before it verifies the raw manifest signature and checks the snapshot ID, file paths, sizes and SHA-256 values. Verification reads only the staged copy. Each metadata file is limited to 16 MiB. Only the verified payload is mounted at `/extension`, read-only and last on the isolated worker’s import path. A missing verifier or failed check stops the task before worker startup. Cleanup removes the copy.

Workers ignore caller Python settings and deny pickle, shelf and direct marshal loading. The scientific bootstrap names Dask expression classes by module and qualified name for deterministic task identifiers. The Python guard covers the worker interpreter. Keep process isolation enabled and review extension code, including any child processes.

Set `GIS_SANDBOX_PYCACHE` to share trusted CPython bytecode with Linux `L1_BWRAP` workers through a pinned read-only mount. This option needs bubblewrap with `--ro-bind-fd`. Run `host/prewarm.py` with the deployment interpreter to compile the standard library, selected system packages passed as `--module` and sibling modules passed as `--app`. Use a private cache directory owned by the host user outside the workspace and source roots. Python checks source hashes and compiles missing or stale modules in memory. OCI and the separate ODM runtime use their own bytecode.

On Linux, wheel deployments use the packaged profile’s `privateTmpBytes` limit for extraction. The ODM deployment mounts the approved image’s `usr`, `code`, `etc/alternatives` and `etc/fonts` trees read-only and limits `/tmp` and `/tmp/datasets` separately. Invalid limits or linked runtime directories prevent startup.

Use `runStaged` for an adapter's private dataset directory and `publishArtifacts` for its verified final group. After readback, `runStaged` copies files to `output` with a shared 1 MiB buffer and checks each SHA-256. New files require exclusive creation. A `reserved` path must identify the same empty, single-link file throughout admission. Failure removes new files and truncates a partially written reservation. The caller receives stdout and owns the verified scratch paths. Use `withWorkspace` for workers that expect a JSON job file. Declare the input fields and destination. The consumer reconstructs relative paths in disposable storage and exports only the designated result. A second read-only run verifies the staged files before publication.

For network construction, `runStaged` includes the packaged `graph-contract.json` in the hashed worker files. Both the startup probe and the computation require this file.

The 3D conversion probe and worker require the packaged and hash-checked `model-contract.json`. For host-generated directory publications, `publishArtifacts` accepts one subdirectory level for files such as scene resources. The helper pins each directory and verifies the complete file list, bytes and identities before exclusive publication. Worker outputs still require single filenames.

Read frozen inputs through `job.input`, add generated data with `job.prepare`, then call `job.run(request)`. Workers receive JSON on stdin and see read-only `/app` and `/input`, private `/tmp` and empty `/output`. A later run sees the original output read-only for independent checks. Verify the response and use `job.artifact` for host-generated reports. Returning from the callback authorizes the final checks and exclusive same-volume rename. Throw to veto publication. A workflow’s `onInputSnapshot` receives the original file’s SHA-256 and byte count before worker execution. A synchronous `beforePublish` guard can reject the transaction after output validation and before the Host sends the commit request.

The hardware probe reports host inventory, verified sandbox readiness and isolation tiers. The bwrap check starts a CPU worker with the production namespace restrictions. The OCI check uses local images, a networkless container and pull disabled. Both CPU checks require Python 3.13 or newer and its readiness marker. The runner’s `probeOci` rejects a failed helper or malformed report with `OCI_PROBE_FAILED`. CUDA verification runs a fixed computation against a GPU or MIG UUID. A MIG-enabled parent does not establish hardware isolation. Full-device passthrough is shared until an exclusive lease is available. Linux GIS sandboxes currently have no ROCm or MPS worker. Inventory leaves devices without a stable driver UUID out of the device list.

Mount `@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor` as `gis-hardware-advisor` to provide `ctx.gisHardwareAdvisor` and `gis_hardware_advise`. The tool samples live hardware and returns a `gis.receipt.v2` with checked profile facts and workload placement advice. Context may reuse a sample within `guidanceTtlMs`, which defaults to 60 seconds. Advice includes thread budgets and an estimated memory cap. Arbitrary GPU workloads require a verified MIG instance. Placement advice carries no reservation or execution permission.

Pass `memoryTierGiB` of 1, 2 or 4 to `withSandbox`, `runStaged` or `withWorkspace`. The broker caps total grants at the smaller of available RAM and 75% of physical RAM. The workflow and any explicit `memoryBytes` can reduce these tiers. OCI sets both `--memory` and `--memory-swap` to the grant. Tiered native workers get 1 GiB of additional virtual address space for library mappings. Without a tier, the native address limit equals the byte grant, which defaults to 2 GiB. Use `resolveSandboxBudget` to inspect these limits.

For a worker using the `sci` image in `L1_OCI`, explicitly pass `memoryTierGiB: 6`. The workflow ceiling must allow the full 6144 MiB, and an explicit `memoryBytes` must equal 6442450944. The runner rejects a smaller grant. This tier computes a 7 GiB native address-space budget and defaults to 8 GiB of disk scratch. OCI applies the 6 GiB physical grant. Admission requires an empty ledger and 1024 MiB of free headroom beyond the grant, measured against host RAM and the Linux cgroup hierarchy visible to the runner. The default ledger coordinates jobs for the current OS user. The exclusive grant blocks other jobs using that ledger until settlement.

Private disk scratch defaults to twice the RAM grant, up to 8 GiB. Set `stagingBytes` to override it. The host binds a fresh private directory at `/tmp` for each worker and readback. Linux uses disk-backed `/var/tmp` when the task root is on tmpfs. The host checks free space before startup and monitors cumulative file sizes during execution and at exit. `STAGING_LIMIT` stops an over-budget worker. On `DISK_FULL`, free space or request a smaller quota. Final files remain subject to `outputBytes`.

Every job reserves CPU and RAM in `~/.local/state/dsh-gis/resource-broker.sqlite`. The trainer also reserves one GPU by UUID. Set `GIS_RESOURCE_BROKER_DB` to override the shared private path or inject a caller-owned `governance.broker`. Adapter requests for `cpuThreads`, `gdalCacheMiB` and memory must fit the workflow budget. Workers cap the GDAL block cache at the smaller of the backend limit and the `GDAL_CACHEMAX` grant in MiB. BWRAP limits each worker’s address space, including native library mappings. Workers cap both `RLIMIT_AS` values at the inherited hard limit. OCI limits container memory. The scheduler records file hashes before the exclusive rename and confirms publication after it succeeds.

`ResourceBroker.estimate` uses live CPU and RAM measurements. Supply a full hardware profile through the sampler for GPU placement advice. `reserve` samples capacity under the write lock and deducts all unsettled leases. It charges the complete grant or returns `RESOURCE_BUSY` with requested and available capacity. Keep the returned lease ID and generation for `start`, `heartbeat` and `settle`. Close caller-owned connections with `close()`. Closing the database leaves leases intact.

GPU reservations measure the live baseline under the write lock. The third `ResourceBroker` constructor argument accepts a trusted `GpuDeviceTelemetryProbe` and defaults to UUID-scoped `nvidia-smi`. A conflicting `reserve` returns `GPU_BUSY` or `GPU_QUARANTINED` with the blocking lease. Inspect `getBrokerSnapshot().gpuLeases` and hardware advice for occupied, quarantined and verified ready UUIDs. Only verified, available physical devices with an initialized broker qualify for `exclusive_uuid`.

After confirmed exit, `settle` requires zero compute PIDs and at most 16 MiB above baseline on the leased UUID. A failed check or unavailable probe quarantines the UUID and retains CPU and RAM. Neither heartbeat expiry nor owner loss frees capacity. Inspect the container and clean up any remaining processes. If a supervisor marker remains, `python3 -IB host/gpu.py --operator-unlock <UUID>` rechecks containers and NVML before removing it. Only `reconcile(leaseId, generation)` with a fresh passing probe releases a quarantined GPU lease. CPU-only quarantine requires a trusted verifier callback.

Doctor and hardware advice share `readResourceBrokerSummary`, which reads a checked SQLite snapshot without creating or migrating the ledger. The summary reports `ready` for positive available RAM. At zero available RAM, `busy` triggers `BROKER_EXHAUSTED` and `quarantine_blocked` triggers `BROKER_QUARANTINED` in Doctor and the launcher. Both codes block launch. `uninitialized` and `read_error` distinguish a missing ledger from a failed read. Hardware advice exposes `status`, `active`, `quarantined`, `availableRamMiB` and `lockedRamMiB` in `profile.broker`.

A structured `SandboxError` with `code: RESOURCE_BUSY`, `phase: admission` and `retryable: false` means execution never started. The `denial` carries requested and available capacity. The message reports the reason, available and requested RAM in MiB, and the quarantined lease count. The workbench stops further admission-dependent calls for that turn.

`inspectResourceBroker` reads the detailed capacity and outstanding leases for the offline `broker-cli.ts` workflow. Keep the database, WAL and SHM intact. To release quarantined capacity, use the [Linux recovery playbook](../../../docs/gis/operations.md#recover-broker-leases) and verify independent exit and cleanup evidence and the applicable OCI and cgroup targets. Supply `--runtime-evidence` from the launch record when isolation or a recovery target was unrecorded.

<a id="data-integrity"></a>
## Data integrity

The helper pins directory components, rejects links and special files, checks source identity, modification time and either Windows creation time or POSIX status change time, streams SHA-256 and binds Shapefile sidecars. If a Shapefile specifies an expected digest or byte count, staging refuses the group with `APPROVAL_DIGEST_MISMATCH` because the companions lack approval. GeoPackage staging uses SQLite online backup unless exact bytes are required. `sourceSha256` identifies the original file and `sha256` identifies the consumed snapshot, which includes committed WAL data. A staged file has a different inode from its source. Private non-database copies of at least 16 MiB can share storage by digest within the transaction. Each GeoPackage is backed up independently. The consumer verifies the frozen manifest and hashes before invoking the worker.

For archives and signed file references, `exactBytes` rejects a live journal or WAL and verifies the original bytes again after SQLite validation. An authorized catalog can set `sourceRoot` separately from the publication root.

Cancellation, deadlines, worker failure, OCI OOM and rejected QC discard staging before the commit decision. Once the exclusive rename begins the caller waits for settlement. On `CLEANUP_FAILED`, `PUBLICATION_UNKNOWN` or `OUTCOME_UNKNOWN`, inspect the destination, staging ownership and container state before retrying.

On nonzero exit, write a single UTF-8 JSON object such as `{"error":{"code":"INVALID_GEOMETRY","phase":"preflight","reason":"SELF_INTERSECTION","fieldRole":"geometry","featureOrdinal":0}}` to stdout within 4096 bytes and the job’s stdout limit. The first three fields are required. [`sandboxDiagnosticSchema`](src/index.ts) lists allowed values and integer maxima. Extra keys, duplicate keys and invalid values discard the entire diagnostic. Ordinary failures then return `PROCESS_FAILED`. Exit statuses 120 and 121 remain reserved for disk and input checks.

For exit-zero failure replies, pass the decoded diagnostic object to `SandboxError.fromDiagnostic`. The Host derives `retryPolicy` and renders validated fields in the tool message. Session error metadata retains the `SandboxError` name and code. Worker text and stderr stay out of the diagnostic. Only the Host can report admission, cleanup or publication outcomes.

<a id="dev-note"></a>
## Dev Note

Run `node scripts/verify-gis-sandbox-adoption.ts` at the repository root to check production entry points, worker commands, dependencies and project references. The checker needs Node 24, TypeScript and Python 3.

Subscribe to the Node.js diagnostic channel `dsh.gis.coldstart` for first-worker timings covering lease preparation, input snapshotting, sandbox launch, Python initialization, worker execution and readback through settlement. Python initialization ends at consumer dispatch or at the ready marker for an instrumented worker. Run `node scripts/benchmark-gis-coldstart.mjs after 9` to record P50/P95 for raster statistics in a real `L1_BWRAP` sandbox using a fresh Node process and workspace per sample.

Use a private temporary `GIS_RESOURCE_BROKER_DB` for tests. Killing a test process can leave a durable reservation.

The [pilot tests](tests/pilots.test.mjs) use the same approved QGIS and PDAL binaries in both modes. Keep their hashes and the spectral runtime versions aligned with the deployed image.

<a id="model-experience"></a>
## Model Experience

### Adapter execution

#### What the model sees

The model sees the adapter’s tool and receipt. For example, the coordinate adapter reports the verified output of `vector.reproject` after `withSandbox` publishes the GeoPackage.

#### Token effect

Mounting the hardware advisor adds a tool declaration and returns a structured profile, placement advice and receipt facts when called.

#### KV Cache effect

The tool result enters the session history. Context reuse is owned by the context provider.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Disk accounting samples named files. Short-lived writes between checks and open files after unlink can escape the aggregate count. Use a filesystem quota for a strict physical disk ceiling.
- Use a trusted host, local container engine and private workspace supporting reliable inode metadata and atomic no-replace rename. Protect the helper and its staging directories from same-user tampering. Either surviving host process can clean up after loss of its peer. A machine-wide outage requires inspection of abandoned task directories and containers before restart. Windows and macOS need separate platform verification.
