# GIS 训练监控

[English](README.md) | 中文

在右侧 GIS 预览中展开**训练监控**。支持只读选择目录的浏览器可打开实验目录，每两秒刷新一次。**选择文件**用于加载快照。关闭面板即释放文件选择。面板不会发起网络请求。

连续像元回归可直接打开训练器的 `metrics.jsonl`，绘制损失和验证误差。检测任务使用[训练监控历史格式](../../packages/schedule/schedule/README.zh.md#use-this-package)。验证集预览需提供 `eval/sample.png` 和 `eval/sample.json`，快照模式下将它们与 `metrics.jsonl` 一同选中。JSON 的 `truth` 和 `predicted` 各容纳最多 256 个框，使用以左上角为原点的归一化 `[x, y, width, height]` 坐标。两层可分别切换，预测框为虚线。

安装 Chromium 后，将三个文件放在同一目录根部，运行 `node apps/web/tests/training-panel.browser.mjs DIRECTORY`。离线样例需至少四轮数据且每层至少一个框，截图和 `qa.json` 写入该目录。
