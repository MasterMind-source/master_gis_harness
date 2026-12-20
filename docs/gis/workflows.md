# GIS node workflows

English | [中文](workflows.zh.md)

A `gis-workflow.v2.json` file describes a directed acyclic graph (DAG) of typed sources, tool calls and outputs. GIS Web profiles use the Workflow tab to edit a saved run and inspect its status and artifacts.

## Run a reviewed graph

1. Open a GIS Session with the required packs. Create a run through the admitted `gis.workflow.*` tools or the authenticated workflow Host. Connect compatible ports and declare a supported CRS and coordinate unit for each spatial source.
2. Use the node canvas and inspector to edit the graph and parameters. Validate the draft and review the affected nodes before saving the revision. Missing port bindings, cycles, incompatible CRS or units, undeclared tool semantics and disallowed side effects block compilation.
3. Approve the exact graph, parameters, asset snapshot and resource budget digests. Start or dispatch one eligible node from the Workflow tab. The Host waits for an idle Session and rechecks live tool admission and workbench authorization before execution.
4. Inspect node receipts, readback facts and artifact references. Use pause to stop further dispatch after the active call settles. Resume uses the recorded revision and retains completed work that still has verified, matching inputs and execution evidence.

See the [graph compiler](../../packages/gis/agent-planning/README.md#compile-a-workflow) and its [example graph](../../packages/gis/agent-planning/tests/fixtures/gis-workflow.v2.json).

## Run a table-driven batch

Use a CSV table or typed manifest as the source for a batch. Pair sources by a composite key such as region and year, bind columns to input slots, and give each item a distinct output path. Review the preflight before approval. Missing or duplicate keys, mismatched schemas, credential columns used for bindings, and colliding destinations block compilation. See the [batch input format](../../packages/gis/agent-planning/README.md#compile-a-workflow).

Resume reuses completed work for a key when the approved input digest and verified step evidence still match. A changed item needs a new destination if the earlier run published to the original path. The Host can skip explicitly configured item errors before publication. System and security failures or an uncertain publication stop dispatch. Review per-item outcomes and output paths in the JSON or CSV summary before preparing [delivery](operations.md).

## Approval, revisions and recovery

The approval pins `graphDigest`, `paramsDigest`, `assetSnapshotDigest` and `budgetDigest`. Canvas position changes preserve execution fingerprints. Changes to execution inputs invalidate affected nodes and their descendants. The Host fences writes by workflow revision and lease generation, stores runs and node, sample and artifact state in SQLite WAL, and records publication intent before committing outputs. Fan-out processes samples serially.

The bounded parameter monitor checks trusted hard faults first. Each accepted edit creates a `rev+1` successor. A whitelisted edit may retain approval within the original graph, asset snapshot and resource budget. Other valid edits wait for renewed approval. The monitor stops proposing when its configured allowance is exhausted.

The execution bridge reads `verifiedFacts` from both structured value and rendered content, rejects conflicting facts and verifies output files before reuse. After an interruption, reconcile pending publication before retrying. An unresolved, non-idempotent result stops for operator review. See the [workflow Host](../../packages/schedule/schedule/README.md).
