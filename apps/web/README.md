# GIS training monitor

English | [中文](README.zh.md)

Expand **Training monitor** inside the right GIS preview. In a browser supporting read-only directory selection, open an experiment folder to refresh every two seconds. **Select files** loads a snapshot. Closing the pane releases the selection. The panel reads registered runs through the current Session. Local files stay in the browser. Both pickers accept CPU records with `epoch` and `loss` or with `step`, `name` and `value`.

Open the trainer’s `metrics.jsonl` to plot reported values. YOLO11 shows mAP50, mAP50–95, recall and component losses. Segmentation shows mIoU, Dice and foreground fraction. Change detection shows F1, IoU, false alarm rate and unchanged fraction. Pixel regression shows loss and validation errors. Additional curves such as precision, pixel accuracy and R² appear only when supplied. The panel also accepts the [training monitor history format](../../packages/schedule/schedule/README.md#use-this-package). For a validation preview include `eval/sample.png` and `eval/sample.json`. Select both alongside `metrics.jsonl` in snapshot mode. The JSON fields `truth` and `predicted` each hold up to 256 boxes in normalized top-left `[x, y, width, height]` coordinates. Toggle either layer to inspect the other. Predictions use dashed outlines.

Run `node apps/web/tests/training-panel.browser.mjs DIRECTORY` with Chromium installed and all three files together at the directory root. The offline fixture requires at least four epochs and one box per layer. It writes screenshots and `qa.json` to that directory.
