# Use the Web UI

English | [中文](index.zh.md)

Use the Master GIS Harness Web workbench to inspect a spatial dataset, approve a workflow, and verify its outputs. Open a deployed workbench, use the Desktop Launcher, or follow the [source quick start](../../../README.md#run). [GIS setup guide](../../gis/operations.md#set-up-the-workbench)

In the Desktop Launcher, choose a workspace in the left sidebar. The main scenario card shows the selected task and capability tags. Use **Quick switch** for another scenario or the **Pack selector** in the bottom launch bar for a specific pack. If launch is blocked, open **Settings → Diagnostics**. Check Doctor's overall badge and each capability's **Ready**, **Limited functionality**, or **Not ready** badge. Follow the reported remediation and rerun **Environment check**. [Desktop Launcher guide](../../../apps/gis-launcher-desktop/README.md#quick-start)

## Configure a model

When using the Desktop Launcher, enter the provider key in the system password dialog if prompted, then select the model in the Web workbench. For a source launch, add the provider in **Settings → Models**, save it, and select a model. [Model configuration](./providers.md)

## Choose a workspace

Select the workspace you launched or use **Choose workspace** to add the configured workspace folder. In a fresh source-launched Web UI, select a workspace to enable the session composer. Use copies of your data and keep inputs separate from outputs within the workspace.

In **Settings → General**, choose **Cartographic Classic**, **Warm Survey**, or **High-Contrast Field** under **Theme preset**. All three palettes meet WCAG AA text contrast requirements in light and dark schemes. **Workbench density** adjusts spacing and text size independently through **Compact** (`compact`), **Default** (`default`), and **Comfortable** (`comfortable`).

## Find and enable capabilities

Browse **Packs & built-in catalog** in **Content center**. Its cards cover 20 signed `.dspack` bundles, five agent presets, and built-in capabilities. Search by task, domain, or tool and filter by health and mount status. Doctor health is **Unknown** when readiness has not been observed. Check current diagnostics before relying on the backend.

- For a deferred `lib` tool, stage it while the session is idle. The staged selection takes effect on the next step without an instance restart.
- For an agent preset available in the deployment, use the preset picker before the first turn. If the session has started, choose the preset in a new session.
- For an unmounted deployment pack, preview and confirm the workspace's pack switch in the Launcher. Confirming a switch on a running workspace restarts its GIS instance. Rerun Doctor for the selected deployment. [Capability discovery and pack selection](../../gis/operations.md#activate-domain-tools)

Describe the result in plain language. If you omit filenames, the agent checks the workspace before asking for missing decisions. For a capability gap, read the result for tool and pack suggestions, missing backend requirements, or policy restrictions. Resolve policy blocks with the operator before trying again.

## Preview data and attach a selection

Preview a workspace file or a GIS tool output to inspect its extent and coordinate reference system (CRS). Select **Add layer** to compare datasets.

- **Vector.** Swipe picks only features drawn on the visible side of the divider. Side-by-side uses two canvases and picks from the layers on the clicked canvas.
- **CRS and units.** The preview reads projected linear units and their conversion to metres from GDAL OSR. Geographic coordinates appear in degrees. If either layer lacks a resolvable CRS or units, view it separately until the source is confirmed.
- **Raster.** Inspect the 32-bin histogram for each sampled band.

Map controls and histograms use the system palette in forced-colors mode (`forced-colors`). [Preview and layer comparison](../../gis/visualization-studio.md#data-preview-and-layer-comparison)

Select map features or attribute rows, then choose **Attach selection**. The selection attaches to the current draft. Choosing a suggested question can also insert editable text into an unchanged empty draft. Review the text and attachment, then send the message yourself. [Preview and map selection](../../gis/visualization-studio.md#map-selection-and-visual-review)

<a id="run-a-task"></a>

## Run a task

Start a session with a vector dataset in the workspace. Give the agent the workspace-relative input path.

> Inspect the CRS and geometry of my vector layer. Draft a workflow to save a separate GeoPackage in EPSG:4326. Show me the workflow before it runs.

1. Open the draft in **Workflow**. Ask the data provider if the source CRS is unclear. When the host supplies `displayReason`, the panel shows the approval reason and impact in the current language. The card shows six review fields. Check the run revision and execution lease generation, then review the four copyable digests for graph and dependencies, inputs and parameters, pinned assets, and resource budget. Check the output path and scope before choosing **Allow once**. Request fresh approval if a bound value changes. [Approval cards](../../gis/operations.md#use-the-workbench-and-review-approvals)
2. Follow the run in **Workflow** and inspect the GIS tool cards in chat. Depending on the result, card chips open a supported preview, jump to a workflow, inspect a recommended pack, or fill an empty draft for you to edit and send. Read the reported stage and blocker when present, and check node receipts before retrying or treating an output as complete. When the run finishes, open the GeoPackage in an independent GIS reader and verify feature counts, attributes, CRS, and geometry validity. [Workflow monitoring and readback](../../gis/workflows.md#use-the-workbench-and-confirm-the-run)
3. Export the checked outputs as an engineering ZIP and the run record as an RO-Crate when needed. Reopen the saved session to review the workflow and receipts later. [Workflow delivery](../../gis/workflows.md#deliver-engineering-and-ro-crate)

## Continue

### GIS workflows and workbench manuals

- [GIS operations and pack selection](../../gis/operations.md)
- [Data preview and cartography](../../gis/visualization-studio.md)
- [Workflows, batch processing, and delivery](../../gis/workflows.md)
- [Domain recipes](../../gis/domain-recipes.md)
- [GeoAI training and evaluation](../../gis/geoai.md)
- [Creation Mode and local extensions](../../gis/creation-mode.md)

### Harness, developer reference, and upgrade archive

- Configure the underlying Harness with the [model provider guide](./providers.md), [network proxy guide](./network-proxy.md), and [Web reverse proxy guide](./public-deployments.md).
- Extend Harness with [plugin indexes and Discover](./plugin-market.md) or [memory MCP](./mcp-memory.md). Use the [Python SDK](./python-sdk.md), [GitHub review sessions](./github-review.md), or [session reminders](./schedule.md) for automation.
- Develop Harness plugins with the [basics](../develop/basic/index.md), [Cordis framework guides](../develop/framework/index.md), and [advanced tutorials](../develop/practice/index.md).
- For release-specific migration instructions, browse the [upgrade archive by release](../../upgrade-guide/).
