# gis-provenance-evidence 开发报告

日期：2026-11-07。任务：`gis-6cf21e4fb89d41119d8f67a51a1f6455`；run：`provenance-development-03-lint`。候选工作树与只读原生宿主 revision 均为 `f49493ce1588bee1bb4b8639d0542d73a8893db3`，本任务新增文件尚未提交。所有源码、配置、测试与本文位于 `packages/gis/provenance-evidence/`；未修改其他 Plugin、root manifest/lockfile、公开 Ref 契约或冻结登记表。未重复 P0 调研。

## A. 原生入口可行性

已读取真实全模块设计索引、该插件 README/前置详细设计、公共引用契约及 D11 工程合同，复用已有研究中的原生集成结论。实现前核对 native Tools、Session persistence、workspace-files/fs、profile 与 PluginManager 实现，并核对 schema-clean 和现有 provenance 适配器。设计中的 ArtifactRef、EvidenceRef、ToolRunRef、QCRef、LineageRef 作为已有记录的语义视图，不创建独立公共类型、长期 ID、数据库、日志或权威存储。

实际使用 `defineTool`、`ctx.effect(() => ctx.tools.register(...))`、原生 Session 持久化只读 handle、workspace-files stat/readBytes 及 native fs 路径能力。插件按仓库 function-plugin 约定 named-export `name`、`inject`、`Config`、`apply`。只有一个模型入口 `gis.provenance.query`。未增加私有 backend、GIS provider、模型上下文注入或生产写入。

发现 workspace-files 的通用字节读取不能单独承担本插件的 workspace 包含关系保证，因此在它之前执行 fs containment、逐级 lstat 和符号链接拒绝，并在每个 chunk 读取前重做检查。授权根只来自调用 Session 的 cwd，不能由参数替换。调用 Session、持久化 stat/header、opened header 的身份和 cwd 必须一致；跨 Session 请求在 stat/open 之前拒绝。

## B. 独立实现

- `session`、`tool`、`artifact`、`evidence` 四种查询共享一个 Tool。非 session 查询必须精确 callId；artifact 还必须匹配原收据输出 path；evidence 必须匹配返回的原字段 pointer，hash 是附加约束。路径本身不授予身份或访问权。
- 原生 call/result 按 callId 配对，结果必须在调用之后；重复 callId、多结果、多 JSON/超限文本或错误状态不会产生可信绑定。只有 successful 原生结果且收据 Session/call/tool 三项一致，才允许 HASH_MATCH。绑定是已有生产记录的身份一致性，不是数字签名。
- 返回 call/result 原生 seq 与 JSON 字段位置、原收据文本 SHA-256、有界脱敏参数及实际记录的 tool/plugin/algorithm/rule-set/engine 版本。未记录版本为 UNKNOWN，不能以当前运行环境猜测历史版本。识别 schema-clean、topology、geometry、overlay、spatial.relate、vector.reproject 及已有 preview 兼容名称。其他 Tool 不纳入投影。
- 收据输入支持 input/source、多输入 inputs 数组以及 topology sources 的相等 before/after hash。输出和 evidence/report 文件关联仅来自实际收据字段；未授权、丢失路径不显示。现有 producer 的 qc、validationStatus、engineeringValidation、scientificCertification 为带来源的声明；顶层 independentQc/scientificCertification 始终 NOT_VERIFIED。
- 每个文件重鉴权，SHA-256 分块读取并核对前、中、后 version、长度、偏移与 resolved path。缺 hash、stale、missing、预算超限、拒绝分别返回状态；错误诊断不回显底层敏感路径或原结果。哈希只表示当前字节与已记录 digest 一致。
- Config 显式控制 Session 物理/逻辑字节、事件/节点数、分页、参数/字符串/结果字节、递归深度与 hash 总量/chunk。查询无缓存。分页 revision 绑定 producer 投影，自身查询事件不使下一页失效，生产证据改变则拒绝。查询取消及插件卸载通过合并 AbortSignal 停止，卸载等待 active work settled；不启动子进程。

包提供可选 `cordis.patch.yml`、入口/类型声明构建配置、英中 README 和 i18n sidecar。运行 peer 版本明确为本次宿主版本；未更改默认 profile 或 root workspace 依赖图。通过 npm archive 解包后的入口执行，而非直接导入候选 TS 源码。

## C. 隔离原生装配与调用

指定命令：`/tmp/gis-6cf21e4fb89d41119d8f67a51a1f6455-0my40dp6/runtime/venv/bin/python -m pytest -q packages/gis/provenance-evidence/tests/test_gate.py`。Gate 使用默认只读宿主 `/home/master/data/workspace/master_gis/master_gis_harness`；支持 GIS_PROVENANCE_HOST 与 GIS_PROVENANCE_EVIDENCE 覆盖。输出目录为 `/tmp/gis-6cf21e4fb89d41119d8f67a51a1f6455-0my40dp6/output/`。不下载安装依赖，宿主代码和 built peers 只读链接；临时 package、producer 副本、profile、Session、GIS 数据、npm cache 全在任务输出临时目录。

Gate 顺序为严格 isolated TypeScript emit、tsdown bundle、bundle 后 noEmit 类型复核、既有 schema-clean 副本 bundle、npm pack、解包内容检查、packed artifact 的 native Node tests。TypeScript 6.0.3，tsdown 0.22.2，Node v24.18.0。isolated 编译配置启用 strict、noUncheckedIndexedAccess、exactOptionalPropertyTypes 和 unused 检查；这不替代仓库 root project build/build:check。临时配置只写副本。

原生测试使用 Context、Tools、native executor、Session 与 jsonl persistence、LocalFileSystem、workspace-files；profile 使用 native boot、bundle discovery/composition、PluginManager inventory。schema-clean 是只读宿主既有 producer 的临时副本：通过 `/home/master/.local/bin/python3` 创建真实 GPKG，原生 `dataset.attributes.clean` 执行 trim，真实成功 receipt/content 写入 native Session，随后由打包插件查询。输入/输出 HASH_MATCH、call/event/版本/QC 来源一致，独立 OGR 读回 `Alpha`、1 feature、`POINT (141 35)`。这是新执行产生的证据；其他 adversarial cases 明确标记为 fixture，不冒充真实生产者运行。

11 个 Node subtests 覆盖精确绑定、伪造身份、重复 callId/tool 歧义、失败/取消、scope 拒绝且不探测其他 Session、空/不可用/畸形持久化、secret 递归脱敏/多字节截断、traversal/绝对越界/文件及父目录 symlink、stale/missing/无 hash、Session/node/page/参数/输出/hash budgets、读版本改变/权限拒绝、evidence locator/hash 拒绝替换、producer revision 分页、多/超限/非 JSON body、不完整调用、当前 source adapters，以及 active hash 中插件卸载后无 verified result/残留 Tool。模型 Tool schema 有固定 expected snapshot；真实 receipt 与投影保留在输出证据。

## 验证文件与适用范围

- `provenance-native-package.json`：每条实际命令、exit、stdout/stderr、候选/宿主 revision、所有候选文件和既有 producer 源码 SHA-256、native peer 版本、archive SHA-256/内容及 instanceRemoved。最终运行应为 1 pytest passed，内含 11 Node tests passed；以该文件和 TAP 为证据。
- `native-tests.tap`、`native-producer-receipt.json`、`native-projection.json`、`native-assembly.json`、`tool-schema.json`、`deepseek-ai-dsh-gis-provenance-evidence-0.1.0.tgz`：实际运行输出。GPKG 字节 hash 可因真实新建数据中的 SQLite 元数据而改变，不以旧值作为新运行的证明。
- `final-audit.json`：最终文件清单/hash、Git/staged 状态和任务进程扫描。报告本身不嵌入自身 digest，避免循环；精确源码/包 hash 由上述 JSON 保存。

附加检查在 task-owned doc-tools 副本执行：前轮 focused oxlint（并非完整 staged 规则验证，不能作为本次 staged lint 通过证据）、export JSDoc、README Summary、limitations、单行 Markdown 和指定英中 pair。最初直接运行仓库文档脚本因候选缺少 node_modules 失败，复制脚本到任务输出并只读链接宿主依赖后执行。limitations 的未修改 gate 还复制其固定 allowlist 的 brand manifest/README。根级 doc-sync、完整 model-experience corpus gate、全仓 lint/build/test 均不声称通过。

工程测试证明本次 Linux 原生装配、只读查询和真实样本 readback；未证明完整 GIS 数值范围、科学适用性、业务交付认证、Windows、registry 下载安装或 live HMR。producer QC 不升级为独立 QC 或科学 PASS。其他 producer 家族仅核对当前源码并以 fixture 验证适配，未执行其 GIS 后端。

## 边界、资源与交接

原生 persistence open 可能解码整个压缩日志；现有 API 无解码前逻辑体积限制，本插件只能先核物理 size 再核有界逻辑读取，不声称硬解码内存上限。保守键名/字符串脱敏不能发现所有无害键名下的任意密钥。fs probe 与 provider version 不能抵御同用户恶意进程在检查与读取间竞争替换目录；若产品要求这种威胁模型，需由 native file provider 提供原子 no-follow 读取，未越权修改 provider。

Gate 关闭 persistence handle、dispose Context/profile/plugin、删除临时根；超时时对子进程组 kill 并 join。早期调试遗留的一个 task-owned Node 测试子进程已核实身份并终止，后续扫描无 native-test/backend 残留。不启动服务、不申请新端口；继承的协调器保留端口由 Main 管理。输出证据与任务 doc-tools 副本保留供审阅，不移除 worktree、不释放 ownership、不 staging/commit。

coordinator inspect 已确认 ownershipVerified、ownerAlive、managedConfigValid、分配 worktree 与 gitHead 正确，GIS_TASK_ID/WORKTREE/RUN_ID 存在且匹配。Main 仍需复跑原生 Acceptance Gate、审 diff、执行集成和 cleanup；本 Worker 报告不替代协调器接受证据。未修改的 `.pi` 运行时管理入口与本任务缓存不得混入产品提交。

## 本轮 staged lint 修复与复验

本轮保留已有实现，只修改 src/index.ts、src/projection.ts 和本报告。两个非空断言改为显式 narrowing；Session cwd 在查询开始时捕获并复用；大小写不敏感正则中的重复字符类去除重复大小写；其他修改仅拆分长行。未修改 Tool schema、测试、依赖、hooks 或其他 Plugin，未加入 lint suppression。

完整 staged 规则使用宿主 scripts/run-oxlint.ts、宿主安装的 tsx/oxlint 与逐字复制的 .oxlintrc.staged.json 和其 extends .oxlintrc.json。配置与源码按原 packages/gis/provenance-evidence/src 路径置于 task output/staged-lint 镜像，node_modules 仅从镜像只读链接宿主。首次将镜像外源码传给复制配置时没有选中文件，该 exit 0 不计作验证；镜像内首次真实运行重现 Main 提供的全部 14 个错误。修复后同一脚本 --config .oxlintrc.staged.json --fix --no-error-on-unmatched-pattern 对两个文件 exit 0，随后不带 --fix 且不带 --no-error-on-unmatched-pattern 复核 exit 0；--debug=files 明确列出这两个源码。镜像修复结果回读并与候选逐字比较。没有自定义或放宽规则。output/staged-lint/final-lint.json 保存命令、exit、配置和最终源码 hashes；autofix.json 保存修复前失败证据。

最终源码通过指定绝对 Python 的 pytest Gate 重新严格构建、打包并运行原生测试，实际结果和源码 SHA-256 以本轮 output/provenance-native-package.json、native-tests.tap 及 final-audit.json 为准。本轮不继承旧包或旧 PASS；Windows、科学认证和全仓 build/lint 仍未验证。
