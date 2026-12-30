# Use the Web UI

English | [中文](index.zh.md)

Use the Master GIS Harness Web workbench to inspect a spatial dataset, approve a workflow, and verify its outputs. Start the workbench through the [Desktop Launcher or source quick start](../../../README.md#run). If the Launcher blocks startup, use **Settings → Diagnostics** to check the selected packs and runtime. [GIS setup guide](../../gis/operations.md#set-up-the-workbench)

## Configure a model

When using the Desktop Launcher, enter the provider key in the system password dialog if prompted, then select the model in the Web workbench. For a source launch, add the provider in **Settings → Models**, save it, and select a model. [Model configuration](./providers.md)

## Choose a workspace

Select the workspace you launched or use **Choose workspace** to add the configured workspace folder. In a fresh source-launched Web UI, select a workspace to enable the session composer. Use copies of your data and keep inputs separate from outputs within the workspace.

Open **Content center** to check pack and tool availability. Open a vector layer or raster in the 2D preview to inspect its extent and CRS, and use the band histogram for a raster. The map and histogram follow the Web workbench's light or dark theme. [Preview and map selection](../../gis/visualization-studio.md#map-selection-and-visual-review)

<a id="run-a-task"></a>

## Run a task

Start a session with a vector dataset in the workspace. Give the agent the workspace-relative input path.

> Inspect the CRS and geometry of my vector layer. Draft a workflow to save a separate GeoPackage in EPSG:4326. Show me the workflow before it runs.

1. Open the draft in **Workflow**. Check the CRS with the data provider if it is unclear. Review the graph, parameters and inputs, pinned assets, and resource budget on the approval card. Approve the run only after checking its output path and scope. [Approval cards](../../gis/operations.md#use-the-workbench-and-review-approvals)
2. When the run finishes, inspect its receipts and open the GeoPackage in an independent GIS reader. Compare feature counts and attributes, and confirm the output CRS and geometry validity.
3. Export the checked outputs as an engineering ZIP and the run record as an RO-Crate when needed. Reopen the saved session to review the workflow and receipts later. [Workflow delivery](../../gis/workflows.md#deliver-engineering-and-ro-crate)

## Continue

- [GIS operations and pack selection](../../gis/operations.md)
- [Visualization and cartography](../../gis/visualization-studio.md)
- [Creation Mode and local extensions](../../gis/creation-mode.md)
- [Workflows and batch processing](../../gis/workflows.md)
- [GeoAI training and evaluation](../../gis/geoai.md)
- [Domain recipes](../../gis/domain-recipes.md)
- [Publish the Web UI behind a reverse proxy](./public-deployments.md)
- [Use the Python SDK](./python-sdk.md)
- [Create your first plugin](../develop/basic/index.md)
