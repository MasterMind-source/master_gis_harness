---
description: "Session-authorized GIS workspace discovery, references and directory initialization."
kind: package-bundle
---

# GIS data workspace

English | [中文](README.zh.md)

## Summary

Session-authorized GIS workspace discovery, references and directory initialization.

## Table of Contents

- [Usage](#usage)
- [Native tools](#native-tools)
- [Authority and lifecycle](#authority-and-lifecycle)
- [Verification and limits](#verification-and-limits)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Usage

Use the workspace tools to list files, resolve references, and initialize a GIS directory within the executing Session.

The tools use the native filesystem provider and Session permissions. Dataset references are scoped to the Session, and these operations require no GIS engine or database.

## Native tools

Mount the bundle alongside native tools, sessions, sandboxPolicy and SandboxedFileSystem. The plugin requires a live executing Session in ctx.sessions, an existing absolute Session header.cwd and the sandboxed local provider. It does not borrow a fallback root or accept Session/root input.

- `workspace.discover({path, offset?, limit?, version?})` lists direct children. Use `.` for the root. Keep the path and page size fixed and pass `nextOffset` and `version` from the immediately preceding page. `maxEntries` defaults to 50 and accepts 1–200. File extensions identify candidates for later inspection.
- workspace.reference({path, layer?, metadata?}): transient DatasetRef projection with canonical native Session URI, relative path, opaque freshness version and optional bytes. Layer (1–256 printable characters) and metadata label/note (1–512 each) remain user annotations. No registry is created.
- workspace.resolve({ref}): pass the complete returned ref. Rechecks Session, URI, path, links, containment, existence and version; returns a canonical absolute path for a native consumer. The consumer reauthorizes its actual read; the URI/result is not a grant.
- workspace.initializeDirectory({path}): atomically create path/README.md with GIS organization guidance through native writeText createIfAbsent and current sandboxPolicy. Creates parents, never overwrites an existing README. Does not create bare empty directories.

maxPathLength defaults to 1024 (64–4096). Paths are relative, without empty/dot/parent components, backslashes, percent encoding, colon, tilde or controls; . alone denotes root. Resolve accepts the exact canonical URI from reference. Intermediate and final symlinks are conservatively refused. All pages/calls recheck live Session and native provider.

## Authority and lifecycle

Native workspace-files permits some outside-file reads. This adapter deliberately confines all actions to the executing Session workspace using native resolve/lstat/stat/contains/processPath and sandboxPolicy.resolve({session}). Discovery opens a Node directory stream only for the authorized canonical local directory and checks child metadata through the sandboxed provider. Reads work in read-only mode; writes follow native current policy. Extra writable roots cannot widen this adapter scope. Native file-address helpers own URI encoding/parsing.

Stable sanitized failure prefixes: WORKSPACE_INPUT, WORKSPACE_CURSOR, WORKSPACE_UNAUTHORIZED, WORKSPACE_ROOT, WORKSPACE_KIND, WORKSPACE_MISSING, WORKSPACE_STALE, WORKSPACE_ALREADY_EXISTS, WORKSPACE_CANCELLED, WORKSPACE_BACKEND, WORKSPACE_IO. Native diagnostic paths are not echoed in errors. After cancelled/failed initialization inspect the target before retrying; newly created parent directories may remain even if atomic file publication fails.

Calls combine caller, disposal and deployment timeout signals (timeoutMs defaults to 15000; 1–60000 milliseconds); disposal removes registrations, aborts and joins owned calls. Native cooperative IO is not a hard deadline. Successful JSON includes native call/Session/task/run receipts and timestamps. Opaque version is not parsed or called a hash; replacement is stale, deletion missing, revoked/cross-Session references unauthorized. Layer and metadata roundtrip without professional validation or persistence.

## Verification and limits

Run `<python> test-isolated.py --host HOST --output OUTPUT` from the package directory. Use the absolute path to Python, a built Host checkout, and an isolated output directory. The runner copies the package, links installed Host peers read-only, checks TypeScript, and builds with the installed tsdown. It checks native workspace access, behavior, and safety, packs with `npm pack`, and calls `Tools.execute` from the unpacked artifact with native Session, sandbox policy, and filesystem services. The runner removes temporary instances and retains logs, package and source hashes, and receipts.

Public GDAL v3.11.5 GeoJSON and TIFF samples and their license are copied byte for byte from public fixtures. `tests/data/sources.json` records upstream URLs, retrieval dates, SHA-256 digests, and sizes. The tests check sample bytes through the native filesystem. Scientific parsing and quality control are outside that scope.

The tests cover Linux. Windows, interactive GUI, profile installation through a package manager, HMR, and recorded model Sessions in shipped profiles remain unverified. The package provides workspace tools and README initialization. UI-only APIs and DataLibrary APIs are outside its scope.

Discovery reads in native directory order. Follow `nextOffset` until null and require `truncated: false` on the last page before relying on the complete inventory. Entry, cumulative stat-byte and elapsed limits terminate with a truncation reason. Omitted entries also make the terminal page incomplete. `maxScanEntries` defaults to 10000 and `maxScanBytes` defaults to the largest safe integer. Signed continuations bind Session, path, page size and position. Restart at the first page after changes to the observed directory or entry prefix.

Host consumers instantiate `WorkspaceDirectoryReader` with a live authorization callback and can enable a bounded recursive scan. Use the same reader, scan options and returned `nextCursor` for each page. Entry versions are stat observations. Automatic pairing requires a complete terminal page.

## Dev Note

None.

## Workflow execution

The workflow declarations in package.json require workspace authorization and identify directory initialization as a write operation. File reference versions are opaque freshness tokens.

## Model Experience

### Session context

#### What the model sees

When admitted, the step receives the schema for `workspace.discover`, `workspace.initializeDirectory`, `workspace.reference`, `workspace.resolve`.

#### Token effect

Tool definitions and returned results occupy request tokens.

#### KV Cache effect

Changes to the active tool set can invalidate the cached prefix.

## Known Limitations and Deferred Work

- Availability depends on the active profile and its workspace permissions.
