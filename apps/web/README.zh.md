# GIS 训练监控

[English](README.md) | 中文

在右侧 GIS 预览中展开**训练监控**。支持只读选择目录的浏览器可打开实验目录，每两秒刷新一次。**选择文件**用于加载快照。关闭面板即释放文件选择。面板通过当前会话读取已登记的训练任务，本地文件留在浏览器中。两种选择方式均支持含 `epoch` 和 `loss` 或含 `step`、`name` 和 `value` 的 CPU 记录。

打开训练器的 `metrics.jsonl` 可绘制已记录的指标。YOLO11 展示 mAP50、mAP50–95、召回率和各项损失，分割展示 mIoU、Dice 和前景占比，变化检测展示 F1、IoU、误报率和未变化占比，像元回归展示损失和验证误差。精确率、像元准确率和 R² 等附加曲线仅在文件提供相应数值时显示。面板也支持[训练监控历史格式](../../packages/schedule/schedule/README.zh.md#use-this-package)。验证集预览需提供 `eval/sample.png` 和 `eval/sample.json`，快照模式下将它们与 `metrics.jsonl` 一同选中。JSON 的 `truth` 和 `predicted` 各容纳最多 256 个框，使用以左上角为原点的归一化 `[x, y, width, height]` 坐标。两层可分别切换，预测框为虚线。

安装 Chromium 后，将三个文件放在同一目录根部，运行 `node apps/web/tests/training-panel.browser.mjs DIRECTORY`。离线样例需至少四轮数据且每层至少一个框，截图和 `qa.json` 写入该目录。
