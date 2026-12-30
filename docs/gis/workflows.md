---
description: "Compose and approve node workflows, compare CSV batches, and export engineering ZIP and RO-Crate archives."
---

# Computation Workflows, Batching and Reproducible Delivery

English | [中文](workflows.zh.md)

<a id="what-problems-it-solves"></a>

Use the node canvas to connect geospatial computations, rerun affected nodes after a change, and compare completed CSV batches. Deliver the verified outputs as an engineering ZIP and the run evidence as a RO-Crate.

**Manual map**

- [Operations](operations.md#set-up-the-workbench)
- [Visualization Studio](visualization-studio.md#map-selection-and-visual-review)
- [Creation Mode](creation-mode.md#author-and-trial-extensions)
- **Computation Workflows** (this page)
- [GeoAI](geoai.md#plan-for-available-hardware)
- [Domain Computation Recipes](domain-recipes.md#vector-and-spatial-sql)

**Contents**

- [Prerequisites and integrated packs](#prerequisites-and-packs)
- [Node canvas, four-digest approval, and incremental recompute](#use-the-workbench-and-confirm-the-run)
- [CSV batch execution and cross-run comparison](#run-a-table-driven-batch)
- [Engineering ZIP and RO-Crate delivery](#deliver-engineering-and-ro-crate)
- [Standalone chart delivery](#deliver-a-standalone-chart)
- [Troubleshooting](#recover-from-common-errors)
- [Runtime boundaries and next steps](#honest-boundaries-and-advanced-tips)

<a id="prerequisites-and-packs"></a>

## Prerequisites and integrated packs

The pack composition includes `gis-pack-foundation.dspack` for node workflows and delivery. Have the operator register inputs and approve output paths. Built-in scientific decoding requires `L1_OCI` with the prebuilt local `gis-oci-sci:v9` image. Explicit Native (Bubblewrap) mode returns `SCIENTIFIC_OCI_REQUIRED`. Run local Python operators and custom codecs in a separately authorized instance with `gis-pack-geoai-dev.dspack`. Add `gis-pack-qgis.dspack` for signed QGIS Processing scripts or models. [Pack activation](operations.md#activate-domain-tools)

Prepare the borough GeoParquet for the two-step example. For the four-basin batch, register the Minjiang sub-basin GeoPackage, the Copernicus DEM, and one quality-flagged HDF5 subset per basin. [Scientific format imports](domain-recipes.md#scientific-formats) · [Local extension authoring, trial, and mounting](creation-mode.md#author-and-trial-extensions)

<a id="use-the-workbench-and-confirm-the-run"></a>

## Node canvas, four-digest approval, and incremental recompute

1. **DAG composition.** Connect node outputs to downstream inputs on the ComfyUI-style canvas. Register and pin source inputs. In the two-step DAG, the first node copies the borough GeoParquet. The second node re-reads that first copy and writes a second copy. To use a local extension, mount its approved revision and pin it in the workflow. [Extension approval and activation](creation-mode.md#approve-and-activate-extensions)
2. **Four-digest approval.** Review the graph and dependencies (`graphDigest`), inputs and parameters (`paramsDigest`), pinned assets (`assetSnapshotDigest`), and resource budget (`budgetDigest`). Check the run revision and execution lease generation, then choose **Allow once**. Request fresh approval when any bound value changes. The run still requires approval when monitoring and receipts are available.
3. **Execution and readback.** Track the run in **Workflow**, inspect individual node receipts and outputs for debugging, and compare both copies with the source.

**Workflow panel.** When the host supplies `displayReason`, the workflow panel (`WorkflowPane`) presents the approval reason and the operation's impact in the current language. The card shows the run revision, the execution lease generation, and the four copyable digests as six review fields. During execution, check the queue state, running nodes, completed-node count, and host-reported blockers. Batch nodes show sample progress when available.

**GIS cards in chat.** Depending on the result, `GisToolCard` chips can open a supported output preview, jump to its workflow, inspect a recommended pack, or insert an editable suggestion. Existing draft content is preserved. Stage, elapsed time, and blocker fields appear when the tool receipt supplies them. Use these states and node receipts to decide whether to wait, correct the request, or resolve a policy or host issue.

**Deployment binding.** SQLite stores `deployment-v1:<sha256>:<uuid>` in the existing `approval_id TEXT` column (`SCHEMA_VERSION = 4`). Approval still binds the four workflow digests. The SHA-256 in the ID binds the pack revision, bundle version, and release digest. The source CLI derives its release digest deterministically from checkout files at startup. The host rejects stale or mismatched deployment bindings when recording approval, recovering a lease, carrying approval into a new revision, or executing a run.

> Draft a two-step workflow that copies the borough GeoParquet and then reopens and copies the first output. Show me the saved workflow for approval before submitting it.

**Expected result.** Both completed nodes record receipts, and both copies preserve all fields and borough geometries.

**Parameter editing.** The canvas uses optional `ports[].parameterFields` metadata to show form controls for scalars and enum choices. Use the JSON editor for complex structures. Field descriptors can declare `name`, `type`, `enum`, `const`, `description`, `default`, `required`, `wired`, `frozen`, and `constraints`.

Wired and frozen fields stay locked. Extension bindings lock `snapshot_id`, `expected_manifest_sha256`, and the extension ID. QGIS bindings also lock `algorithmId`.

**Run monitoring.** The panel polls `gisWorkflowDag/getRunSummary(sessionId, runId)` at `refreshIntervalMs` (integer 1–2,147,483,647, default 2,000 ms). The lightweight response includes run state, the four approval digests, `fence` (`expectedRevision` and `expectedLeaseGeneration`), `version`, per-node state, `attempt`, `verified`, optional `fanOutProgress`, and `queued`. The panel calls `getRunSnapshot` on initial load or when `version`, `queued`, or the current `listRuns` entry changes.

**Node evidence.** Select a node in **Workflow** to see its status, attempts, verified facts, receipts, and output artifacts in a structured summary. Expand **Raw JSON** for field-level detail. For API access, `gisWorkflowDag/listNodeEvidence(sessionId, runId, nodeId, page?)` accepts a non-negative `offset` (default 0), a `limit` of 1–100 (default 25), and `scope` of `current` (default) or `history`. History excludes current completed checkpoints and sorts by descending `executionSeq`.

Each entry can include `itemKey`, `executionSeq`, `revision`, `receiptDigest`, `outputPorts`, `outputsDigest`, `verifiedFactsDigest`, `verifiedFacts`, and `outputArtifacts`. Evidence `status` reports `current`, `historical`, `incomplete`, or `verification_failed`. Step status separately records `published` or `completed`. In LiveShare, both monitoring RPCs are `owner-only`.

**Verified native facts.** Built-in native fact extractors compute the facts exposed as `verifiedFacts` in node evidence. Step receipts bind those facts via `metadata.verifiedFactsDigest`. For `dataset.schema_validate`, the extractor computes `checkedFeatures` and `validationPassed` and binds them to `source.path` and `source.sha256`. Execution can complete with `validationPassed` set to `false`.

For native `vector.buffer`, the built-in extractor computes `featureCount` and `areaM2` and binds them to input and output paths and digests when readback, operation, geometry validity, feature count, and field schema checks all pass. These facts are specific to the verified native operation. Custom QGIS scripts require their own output checks.

After changing an input, even a single DEM pixel, refresh the draft and approve the updated digests. During incremental recompute, the run reruns affected nodes and their downstream dependents. Unaffected nodes can reuse outputs backed by valid receipts. Verify the reused and recomputed node receipts in the new run. [Workbench approval cards](operations.md#use-the-workbench-and-review-approvals)

<a id="run-a-table-driven-batch"></a>

## CSV batch execution and cross-run comparison

1. **Batch CSV table.** Identify each sample row by a unique combination of typed `keyFields`, such as product, year, and region or station. Use matching key field types across source tables. File columns must use `path`. Use `resource` for registered resource IDs. Declare output locations. For the four-basin comparison, keep the basins, grids, and quality filters fixed and run thresholds of 900 m and 1,500 m.
2. **Approval and fan-out/reduce.** Approve each revision. Fan-out executes each row independently with pause, checkpoint resume, and skip-on-failure. Reduce aggregates verified row outputs. Verify receipts for reused rows before accepting them.
3. **Baseline and export.** Cross-run comparisons require identical inputs, splits, units, and metric definitions. To compare batch-scoped `metricFacts`, include `dataset` and `split` as non-empty string values in the key. In a threshold experiment, vary only the threshold under study. In **Workflow → Compare runs**, choose completed runs from the same session and a baseline. Inspect completed, reused, skipped, and failed counts, then compare matched keys. Confirm the selected runs and baseline before exporting and check the CSV against the report.

> Compare the four-basin runs at 900 m and 1,500 m. Report retained cells by basin and highlight any differences in row status.

**Expected result.** The comparison matches runs by basin key and reports threshold-dependent retained-cell counts and row states.

The draft preview keeps the first `N` CSV rows, including any anomalous rows among them. `N` can be 1–50 and defaults to 8 when unset or invalid. The preview also keeps any subsequent anomalous rows, rows with formula-like values, or rows identified by host diagnostics. `budget.maxFanOutItems` separately limits execution fan-out.

The batch normalizes composite `keyFields` by field type before matching. A duplicate key within one source raises `DUPLICATE_BATCH_KEY` and flags both conflicting rows for correction.

| Metric | Meaning | Interpretation |
| --- | --- | --- |
| Retained cells | Finite pixels passing quality and threshold rules. | Compare identical basins/grids to isolate threshold effects. |
| Mean retained cells | Average retained cells across included basins. | Confirm both summaries include identical basins before comparing. |
| Completed / reused / skipped / failed | Row outcome counts. | Check skipped/failed rows for gaps and verify receipts before treating reused rows as equivalent. |

![Completed batch runs, the comparison table, and both archives](../assets/showcase/batch-run-comparison.webp)

<a id="deliver-engineering-and-ro-crate"></a>

## Engineering ZIP and RO-Crate delivery

1. **Dual export.** Export both the engineering ZIP and the RO-Crate 1.1 research archive from the verified run record (including the batch summary for comparisons).
2. **Engineering archive check.** Reopen checked rasters/files and match digests against `manifest.json` and workflow receipts.
3. **RO-Crate check.** Verify tables, workflow receipts, and `ro-crate-metadata.json` links to inputs and processing steps while keeping large external datasets accessible separately.

> Locate the engineering ZIP and RO-Crate for these runs. List their paths and the results or run records each contains.

**Expected result.** The engineering ZIP delivers verified outputs. The RO-Crate traces those outputs back to inputs, parameters, and receipts.

![Batch comparison summary and delivery archive locations](../assets/manual/batch-research-delivery.png)

<a id="deliver-a-standalone-chart"></a>

## Standalone chart delivery

Render a PNG with `map.statistics.chart`. In the same session, pass the completed call ID, the exact PNG path from `outputs`, and a new ZIP path to `gis.delivery.export` from [delivery-export](../../packages/gis/delivery-export/README.md#dev-note). The exporter checks successful readback and the current SHA-256 before packaging the PNG as a non-spatial artifact. The chart needs no CRS.

Scientific charts check label glyphs inside the selected rendering runtime. If the OCI image lacks required CJK fonts, the renderer returns `CHART_FONT_REQUIRED` without publishing files. Use an approved renderer with the required fonts, or use supported equivalent labels and keep the original wording in the report.

<a id="recover-from-common-errors"></a>

## Troubleshooting

When a v2 draft or frozen v1 import returns `INVALID_WORKFLOW`, read each entry in `diagnostic.issues`. A field such as `nodes.0.kind` or `steps.0.tool` uses zero-based positions. The report uses known schema fields and fixed hints, without echoing arbitrary keys or values. An entry without a field gives document-level guidance, such as supplying a JSON object or, in v1, using unique `callId` values and including `$sample` in at least one step’s parameters.

| Symptom / Code | Cause | Resolution |
| --- | --- | --- |
| `DUPLICATE_BATCH_KEY` | Two rows in the same source have the same normalized key. | Review both flagged rows, fix their keys, save a new revision, and request fresh approval. |
| `UNMATCHED_BATCH_KEY` or `OUTPUT_PATH_CONFLICT` | A composite key has no match across sources, or rows resolve to a conflicting output path. | Align the typed keys and assign distinct output paths. |
| `INVALID_BATCH_CSV`, `MISSING_BATCH_FIELD`, `INVALID_BATCH_FIELD`, or `MISSING_WORKSPACE_FILE` | The CSV, a required column or value, or a workspace file reference failed validation. | Check the flagged rows, fix the CSV or field values, and restore missing workspace files. |
| `gis-workflow/refused` with `INVALID_STEP_RECEIPT` | A current step receipt failed verification. | Inspect the affected node and output files before reusing its results. |
| `gis-workflow/refused` with `RUN_NOT_FOUND` or `NODE_NOT_READY` | The run is unavailable to this session, or the requested node is unavailable. | Select an accessible run in the current session and check its node list. |
| `POLICY_DENIED` with `reason: policy-never` | The policy refused to open an approval prompt. | Stop retrying. Wait for the user to switch to `workspace-write / ask`, then request one-time approval. |
| Invalid approval after an edit or pack switch | The revision, one of the four bound digests, or the deployment identity changed. | After a switch that changes the deployment identity, save a new revision even if the four digests still match. Review the saved revision, reapprove, and start the run in **Workflow**. |
| Paused batch run | Operator paused the run. | Click **Resume** and verify newly completed vs. reused row receipts. |
| Partial row completion with run failure | A downstream step (such as an optional chart) failed or was refused. | Inspect completed row receipts and resolve the failing downstream node. |
| Stale approval or comparison | Input or run revision changed. | Review updated inputs, reapprove, and regenerate the comparison before exporting CSV. [Approval recovery](operations.md#recover-from-common-errors) |

<a id="honest-boundaries-and-advanced-tips"></a>

## Runtime boundaries and next steps

- **Workflow storage.** The SQLite workflow store uses `SCHEMA_VERSION = 4`.
- **Archive integrity.** Engineering and RO-Crate checks verify file digests, receipts, and input references. Assess fitness for the intended scientific use independently. See the [scientific format limits](domain-recipes.md#honest-boundaries-and-advanced-tips).
- **Execution trust.** Publisher releases, developer-test integrated packs, and local extensions use separate Ed25519 keys. GPU training uses approved fixed trainers. See [local extension keys](creation-mode.md#isolated-dev-keys) and [GeoAI training](geoai.md#prepare-data-and-train).
- **Output review.** Check spatial outputs against the [data preflight and reprojection](operations.md#data-preflight-and-reprojection) rules, then inspect selections and rendered maps in [Visualization Studio](visualization-studio.md#map-selection-and-visual-review).
