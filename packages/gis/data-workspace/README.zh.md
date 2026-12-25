---
description: "在会话授权范围内发现工作区数据、解析引用并初始化目录。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-data-workspace

[English](README.md) | 中文

## 概述

在会话授权范围内发现工作区数据、解析引用并初始化目录。

## 目录

- [用法](#usage)
- [原生工具](#native-tools)
- [权限与生命周期](#authority-and-lifecycle)
- [验证与限制](#verification-and-limits)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

用工作区工具在当前执行的 Session 内列出文件、解析引用并初始化 GIS 目录。

工具使用原生文件系统提供方和 Session 权限。数据集引用限于当前 Session，这些操作无需 GIS 引擎或数据库。

<a id="native-tools"></a>
## 原生工具

将整合包与原生工具、`sessions`、`sandboxPolicy` 和 `SandboxedFileSystem` 一同挂载。插件要求 `ctx.sessions` 中有正在执行的 Session，`header.cwd` 为已存在的绝对路径，并使用受沙箱约束的本地文件系统提供方。插件仅使用该工作目录作为根目录，调用参数不能指定 Session 或根目录。

- `workspace.discover({path, offset?, limit?, version?})` 分页读取直接子项。用 `.` 表示根目录。续页须保持路径和页大小，并传入紧邻上一页返回的 `nextOffset` 和 `version`。`maxEntries` 默认 50，可设为 1–200。科学格式和 GIS 扩展名只提示候选数据。
- workspace.reference({path, layer?, metadata?}) 返回临时 `DatasetRef`，包含规范的原生 Session URI、相对路径、不透明的状态版本，并可包含字节数。图层名（1–256 个可打印字符）以及元数据标签和备注（各 1–512 个字符）仅为用户注释。此调用无需注册表。
- workspace.resolve({ref}) 接收完整的引用，重新核验 Session、URI、路径、链接、路径归属、文件是否存在及其版本，向原生调用方返回规范的绝对路径。实际读取时，调用方必须重新检查权限。URI 和返回结果均不能授予访问权限。
- workspace.initializeDirectory({path}) 根据当前 `sandboxPolicy`，通过原生 `writeText` 的 `createIfAbsent` 模式原子创建 `path/README.md`，写入 GIS 数据组织说明。调用可创建父目录，保留已有 README，且目标目录必须包含这份说明。

`maxPathLength` 默认 1024，可设为 64–4096。路径必须为相对路径，不能含空路径段、点号或上级目录段、反斜杠、百分号编码、冒号、波浪号或控制字符。仅当路径为单独的 `.` 时表示根目录。解析时必须传入引用工具原样返回的规范 URI。中间路径段和最终条目均拒绝符号链接。每次分页和调用都会重新核验当前 Session 及原生提供方。

<a id="authority-and-lifecycle"></a>
## 权限与生命周期

原生 `workspace-files` 允许读取部分工作区外的文件。本包通过原生 `resolve`、`lstat`、`stat`、`contains`、`processPath` 和 `sandboxPolicy.resolve({session})`，将所有操作限定在当前执行的 Session 工作区。发现操作只对已授权的规范本地目录打开 Node 目录流，并通过受沙箱约束的提供方检查子项元数据。只读模式允许读取，写入须符合当前原生策略。额外的可写根目录不能扩大工具的访问范围。URI 的编码和解析由原生文件地址函数负责。

稳定且经过脱敏的错误前缀包括 WORKSPACE_INPUT、WORKSPACE_CURSOR、WORKSPACE_UNAUTHORIZED、WORKSPACE_ROOT、WORKSPACE_KIND、WORKSPACE_MISSING、WORKSPACE_STALE、WORKSPACE_ALREADY_EXISTS、WORKSPACE_CANCELLED、WORKSPACE_BACKEND、WORKSPACE_IO。错误不会回显原生诊断路径。初始化取消或失败后，重试前请检查目标。即使未能原子发布文件，新建的父目录也可能保留。

调用同时监听调用方取消、插件卸载和部署超时信号。`timeoutMs` 默认为 15000 毫秒，可设为 1–60000 毫秒。卸载会撤销注册，取消并等待插件发起的调用结束。原生 I/O 采用协作式取消，超时无法保证硬性截止。成功的 JSON 结果包含原生调用、Session、任务和运行收据及时间戳。版本是无需解析的不透明标记。文件替换会导致引用过期，文件删除会报缺失，授权撤销或跨 Session 引用会被拒绝。图层和元数据原样返回，不做专业校验或持久化。

<a id="verification-and-limits"></a>
## 验证与限制

在包目录中运行 `<python> test-isolated.py --host HOST --output OUTPUT`。使用 Python 的绝对路径、已构建的 Host 检出目录和独立输出目录。脚本复制本包，以只读链接使用已安装的 Host 依赖，检查 TypeScript 并用已安装的 tsdown 构建。脚本检查原生工作区访问、功能和安全行为，执行 `npm pack`，并在真实 Session、沙箱策略和文件系统服务下，从解包产物调用 `Tools.execute`。脚本清理临时实例，保留日志、包和源文件摘要以及收据。

公开的 GDAL v3.11.5 GeoJSON、TIFF 样本及其许可证逐字节复制自公开测试样本。`tests/data/sources.json` 记录上游 URL、获取日期、SHA-256 和文件大小。测试通过原生文件系统检查样本字节，范围不包括科学数据解析和质量控制。

测试覆盖 Linux。Windows、交互式 GUI、通过包管理器安装配置档、HMR 及随附配置档的录制模型 Session 尚未验证。本包提供工作区工具和 README 初始化，范围不包括仅供 UI 使用的 API 或 DataLibrary API。

扫描页按本机目录顺序返回条目。持续读取到 `nextOffset` 为 null，并且只在末页 `truncated` 为 false 时将清单视为完整。超过条目、文件总字节或时长预算，或因名称及权限跳过成员时，末页会标明截断及原因。默认累计扫描 10000 项，字节预算默认为最大安全整数。游标签名绑定会话、路径、页大小和扫描进度。目录及已扫前缀的文件状态发生变化时，需从第一页重新扫描。

主机调用方可创建 `WorkspaceDirectoryReader`，用授权回调执行目录扫描。递归模式还限制深度。用同一 reader、扫描参数和返回的 `nextCursor` 续页。条目的 `version` 来自文件状态，可辅助复查。自动配对须等到完整末页。

<a id="dev-note"></a>
## 开发备注

无。

## 工作流执行

package.json 中的工作流声明要求工作区授权，并将目录初始化标记为写入操作。文件引用的版本是用于判断新鲜度的不透明标记。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `workspace.discover`、`workspace.initializeDirectory`、`workspace.reference`、`workspace.resolve` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 可见范围受会话权限和配置根目录限制。
