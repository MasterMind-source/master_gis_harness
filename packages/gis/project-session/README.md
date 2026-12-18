---
description: "Link authorized native Sessions and existing GIS dataset or artifact results to a Workspace. The deployment must provide trusted Session, Workspace and root grants."
kind: package-bundle
---

# GIS project Session

English | [中文](README.zh.md)

## Summary

A thin local adapter that associates authorized existing Sessions and their recorded file references with a native Workspace. The Workspace ID is the lightweight project ID; no second Session or project identity is created. QGS/QGZ files are ordinary existing artifact references; this package does not load QGIS or run algorithms.

## Table of Contents

- [Usage](#usage)
- [Deployment](#deployment)
- [Tools](#tools)
- [Durability and lifecycle](#durability-and-lifecycle)
- [Verification](#verification)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

The following reference includes deployment and verification details.

## Deployment

The disabled bundle entry requires `tools`, `sessions`, `sessionPersistence`, `workspaceRegistry`, `storageDomain`, `workspaceFiles`, `sandboxPolicy` and the native local filesystem provider. Use a single Host owner for the metadata domain. Native Workspace membership is not authorization. DSH has no native user ACL here: trusted deployment configuration must explicitly grant each initiating native Session allowed target Session IDs, Workspace IDs and root keys. No grant means denial. Model arguments cannot supply credentials or root paths. `project.create` returns the actual Workspace ID; deployment must grant that ID before subsequent access. Configuration reload is the revocation mechanism.

Required configuration example (replace IDs with actual native IDs):

```yaml
roots: { data: /absolute/trusted/project }
grants:
  - initiator: native-initiating-session
    sessions: [native-initiating-session, native-second-session]
    workspaces: [native-workspace-id]
    roots: [data]
maxResultBytes: 32768
maxSessionBytes: 4194304
maxEvents: 10000
maxFileBytes: 1048576
maxAssociations: 64
maxProjects: 64
pageSize: 8
```

Roots must be existing canonical local directories. Remote filesystem providers fail activation. File access also passes through native workspace-files; the adapter adds containment and symlink checks because native file previews alone permit reads outside a Workspace. Trusted roots and their directory entries must be protected from hostile concurrent rename/symlink mutation by the deployment; Node path checks cannot provide descriptor-relative race isolation. Do not enable this adapter for attacker-controlled shared directories.

## Tools

- `project.create(root,title)`: create/retrieve native Workspace at a configured root.
- `project.query(project,offset?)`: read metadata, authorized Session associations and one bounded page of refreshed outcomes. Repeat with `nextOffset`; grants and sources are rechecked on every page. This is also restart recovery: it only reads persisted records and files.
- `project.update(project,description,revision)`: optimistic description update; query supplies the expected revision. Native Workspace title is set at creation, with later title management remaining with the native Workspace owner.
- `project.session(project,session,action)`: native attach/detach of an existing Session with matching cwd. Detach refuses while plugin associations reference the Session.
- `project.associate(project,session,call,kind,pointer)`: retain a dataset/artifact reference at a JSON pointer in the original successful Tool result, or `kind=result,pointer=""` for the whole result. Example file pointers: `/input`, `/output`, `/datasets/0`. File objects require `path`, may contain `sha256` and opaque `version`. Caller hashes are never accepted. Original call/result pairs must each exist exactly once. Ref identities preserve original Session/call/kind/pointer/path/hash/version.

Available means a recorded successful result exists and, for a hashed file, the current bounded bytes match. Missing means a contained file is absent. Stale means recorded reference, opaque version or content hash differs. Unverified means no recorded content hash, even if an opaque version matches. Unknown means file verification exceeds the budget. Unauthorized associations redact source identifiers and paths. Corrupt stores, missing Sessions, invalid links and unavailable services fail the operation; they do not masquerade as an empty project. None of these states certifies scientific validity.

## Durability and lifecycle

Only bounded descriptions and compound reference keys persist in native storage-domain `gis_project_session` version 1. Native Workspace owns titles and Session membership. Association never modifies membership, and membership mutation never writes plugin metadata, avoiding cross-store half-links. Metadata uses one serialized operation chain and an atomic domain write; description revisions reject conflicting updates. Failures with uncertain durability are quarantined by native domain storage. Cancellation is checked before irreversible writes; cancellation during a native commit may leave the commit durable, so query before retrying. Unload rejects new work, drains admitted operations and closes the domain; Tool registrations unwind with their Cordis scope. Underlying Session events are never appended, copied or replayed by the adapter.

## Verification

Run `/usr/bin/python3 packages/gis/project-session/scripts/verify.py --host /absolute/built/native/host --output /task/output/verification` with task-owned `TMPDIR`. It builds TypeScript and runtime artifacts, checks types again, packs the candidate, then runs native tests against the extracted archive using read-only Host peers. No installs or upgrades occur. `tests/test_contract.py` exposes the same check to `/usr/bin/python3 -m pytest` with `GIS_PROJECT_HOST` and `GIS_PROJECT_OUTPUT` set. See [DEVELOPMENT.md](DEVELOPMENT.md) for actual evidence and scope.

## Dev Note

Local and cross-session associations require a unique, audited producer receipt, including links to a whole result. Cross-session output grants also recheck workspace membership, revision and file bytes.

## Model Experience

### Explicit project Tools

#### What the model sees

Five bounded Tools contribute schemas only; no system prompt section, model calls, background jobs or persistent context injection. Each output is one JSON text block backed by a native structured value. Complete JSON including wrappers must fit `maxResultBytes`; source windows, metadata, associations and file reads have independent caps. Failed validation returns a native Tool error with a stable `GIS_PROJECT_` code and no raw paths. Session scans are bounded but repeated for correctness; no cached permission decision survives a call.

#### Token effect

The complete native success envelope, including both structured value and rendered JSON text, is capped by the configured byte limit. Tool schema tokens are added only when the native Agent admits the Tools.

#### KV Cache effect

Tool schemas remain stable until registration changes. Results append to the caller-owned Session history through the native loop; this package does not replace prompt prefixes or independently request a model.

## Known Limitations and Deferred Work

- Local trusted single-Host deployment only; no native user ACL, hostile concurrent directory mutation isolation, cross-process metadata writers, UI, Windows validation, production profile enablement, QGIS parsing, job control, deep cross-plugin adapters or scientific validation. The native SessionPersistence reader supports plain JSONL and the default Zstandard JSONL. The Host checks both physical and decoded byte budgets before reading compressed history, then checks the logical events and recorded Session revision. Workspace file hashes use bounded byte ranges through Workspace Files. Producers with non-JSON or multiple-text-block results require a future explicit adapter; arbitrary text is not interpreted as a file reference. File deletion during an operation may fail the query and is retried explicitly. Formal native Acceptance and integration remain Main-owned.
