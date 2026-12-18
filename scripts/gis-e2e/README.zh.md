# GIS 会话测试表

[English](README.md) | 中文

## 运行 W4 测试表

在已具备工作区依赖的仓库根目录使用 Node 24.9+，将 `GIS_SANDBOX_MODE` 设置为 `L1_BWRAP` 或 `L1_OCI`。原生夹具需要已批准的 `GIS_GAMA_BINARY` 和 `GIS_REGRESSION_RUNTIME`（锁定回归依赖的 site-packages 目录）。OCI 使用本地 CPU v7 镜像。

```sh
node --import tsx/esm --test --test-concurrency=1 scripts/gis-e2e/*.test.mjs
node --import tsx/esm scripts/gis-e2e/table-runner.mjs --mock scripts/gis-e2e/w4.json
```

获准在 Linux 真实运行后，先构建仓库，将 `GIS_TEST_PACKS` 指向可信 W2 均衡测试包目录，`GIS_E2E_EVIDENCE` 指向仓库外尚未创建的私有目录。将 `--mock` 换为 `--live`，在末尾追加模型名和提供方要求的单次响应 Token 长度。启动器独立进程验签旗舰包、认证本地工作台，并通过宿主专用代理发送每次 Messages 请求。仅该进程读取 Linux 内存凭据。测试表宿主在同一工作区执行工具，直接调用预览服务。账本不设费用上限。保留工作区、JSONL 会话、请求耗时、调用记录、扫描计数及 SQLite 数据库供独立核验。测试费率仅用于记账。模拟运行使用合成响应并移除临时文件。两种模式均串行运行，失败时返回非零退出码。

## 添加领域工作流

参照 [w4.json](w4.json) 和[可执行结构定义](verify.mjs)。每条 G1–G8 工作流需要唯一 ID、提示和三至五个不同的工具名，逐项指定精确参数、预期事实和独立读回字段。`$call0` 表示首次实际调用 ID，其他变量由可信部署提供。模型接收任务、参数与工具说明。默认核验 v2。显式声明 `receipt: "v1"` 时比对获准的原生 QC 字段。用 `preview: true` 要求宿主预览哈希匹配。多个工具共用一次请求时，用量按请求 ID 只汇总一次。

其他部署调用 `runTable(rows, adapter, deploy, signal)`。部署函数接收私有目录和清理回调注册函数，返回包含原生宿主、可写工作区和变量的 `{ctx, root, variables}`。会话及日志保存在该私有目录内。适配器返回含唯一 ID 和实际用量的 Messages 响应。新增文件格式的读回逻辑放在 [readback.py](readback.py)。缺少生产者授权、产物或检查即判该项失败。W4 夹具仅覆盖本地目录的一部分。
