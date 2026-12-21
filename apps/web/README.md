# GIS training monitor

English | [中文](README.zh.md)

Expand **Training monitor** inside the right GIS preview. In a browser supporting read-only directory selection, open an experiment folder to refresh every two seconds. **Select files** loads a snapshot. Closing the pane releases the selection. The panel makes no network requests.

Open the continuous pixel regression trainer’s `metrics.jsonl` directly to plot loss and validation errors. Detection runs use the [training monitor history format](../../packages/schedule/schedule/README.md#use-this-package). For a validation preview include `eval/sample.png` and `eval/sample.json`. Select both alongside `metrics.jsonl` in snapshot mode. The JSON fields `truth` and `predicted` each hold up to 256 boxes in normalized top-left `[x, y, width, height]` coordinates. Toggle either layer to inspect the other. Predictions use dashed outlines.

Run `node apps/web/tests/training-panel.browser.mjs DIRECTORY` with Chromium installed and all three files together at the directory root. The offline fixture requires at least four epochs and one box per layer. It writes screenshots and `qa.json` to that directory.
