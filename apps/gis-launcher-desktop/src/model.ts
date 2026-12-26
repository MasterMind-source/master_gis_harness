/** Renderer state derived from launcher-core replies. */
export type PackOption = {
  id: string
  kind: 'core' | 'extension' | 'flagship' | 'scenario' | 'alias'
  requiresSeparateAuthorization: boolean
}
export type Mode = 'native' | 'oci'
export type Instance = { id: string; mode: Mode; engine: 'docker' | 'podman'; packs: string[] }
type Rate = { context: number; input: number; output: number }
type PricingTable = { schemaVersion: number; version: number; currency: string; rates: Partial<Record<string, Rate>> }

/** Verified installed release returned by the core. */
export type ReleaseCandidate = {
  directory: string
  digest: string
  version: string | null
  source: 'directory' | 'environment' | 'resources' | 'sibling' | 'systemData'
}

export type Usage = {
  requests: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  budgetCap: number | null
  committed: number
  pending: number
  overruns: number
  failed: boolean
  fullLauncherRestartRequired?: boolean
  offlinePricing?: PricingTable
}
export type Snapshot = {
  selected: string | null
  instances: Instance[]
  running: string[]
  cleanupFailed: string[]
  usage: Usage
  packOptions: PackOption[]
  releaseCandidates: ReleaseCandidate[]
}
type Remediation = { platform: string; label: string; command: string }
export type Doctor = {
  mode: Mode
  os: string
  arch: string
  node: string
  freeBytes: number
  ready: boolean
  checks: { name: string; ok: boolean; action: string; required?: boolean; remediation?: Remediation[] }[]
  engines: { engine: string; installed: boolean; ready: boolean; remediation?: Remediation[] }[]
}
type Command =
  | { action: 'list' | 'usage' }
  | { action: 'configure'; policy: InitialPolicy }
  | { action: 'probe'; model: string; live: boolean }
  | { action: 'gis-doctor'; mode: Mode; engine?: Instance['engine']; packs?: string[] }
  | ({ action: 'create' | 'update' } & Instance)
  | { action: 'select' | 'delete' | 'stop'; id: string }
  | { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }

/** First-run release and tariff settings. The host resolves credentials separately. */
export type InitialPolicy = {
  directory: string
  digest: string
  rates: Record<string, Rate>
  budgetCap: number | null
}

/** Redacted outcome of a host-side model probe. */
export type Probe = { credential: boolean; rate: boolean; connected: boolean | null }

/** In-memory choices for a first-run setup. The workspace is managed by the selected instance. */
export type Setup = {
  policy?: { model: string; fields: InitialPolicy }
  configured?: boolean
  probe?: Probe
  modelComplete?: boolean
  workspace?: Omit<Instance, 'packs'>
}

/** @param candidate - One verified release from the current list.
 * @returns The select value bound to both the directory and the digest.
 */
export function releaseValue(candidate: Pick<ReleaseCandidate, 'directory' | 'digest'>) {
  return JSON.stringify([candidate.directory, candidate.digest])
}

/** @param table - Offline tariff snapshot supplied by launcher-core.
 * @param model - Exact provider model ID.
 * @returns Prefill values when the table recognizes the model and uses a supported schema.
 */
export function rateDefaults(table: PricingTable | undefined, model: string) {
  return table?.schemaVersion === 1 && table.currency === 'USD' && Object.hasOwn(table.rates, model)
    ? table.rates[model] : undefined
}

/** Build the first-run policy from a verified choice and the rates reviewed in the form.
 * @param snapshot - Host snapshot while collecting first-run choices.
 * @param draft - Release selection, tariff fields and confirmation for a model without an offline tariff.
 * @returns Only the selected release binding, one model's tariff and the shared budget.
 */
export function initialPolicy(snapshot: Pick<Snapshot, 'releaseCandidates' | 'usage'>, draft: {
  release: string
  model: string
  rate: Rate
  budgetCap: number | null
  confirmed: boolean
}): InitialPolicy {
  const selected = snapshot.releaseCandidates.find(candidate => releaseValue(candidate) === draft.release)
  if (!selected) throw new Error('RELEASE_SELECTION_REQUIRED')
  const { model, rate: { context, input, output }, budgetCap, confirmed } = draft
  if (!/^[a-z0-9.-]{1,80}$/u.test(model)) throw new Error('INVALID_MODEL')
  if (!rateDefaults(snapshot.usage.offlinePricing, model) && !confirmed) throw new Error('CONFIRM_MODEL_TARIFF')
  if ([context, input, output, context * Math.max(input, output)].some(value => !Number.isSafeInteger(value) || value < 1)
    || (budgetCap !== null && (!Number.isSafeInteger(budgetCap) || budgetCap < 0))) throw new Error('INVALID_UNITS')
  return { directory: selected.directory, digest: selected.digest, rates: { [model]: { context, input, output } }, budgetCap }
}

/** @param setting - Polling delay in milliseconds from the renderer's local preferences.
 * @returns A delay between one and thirty seconds, with a five-second default for absent or invalid preferences.
 */
export function pollDelay(setting: string | null) {
  const milliseconds = setting && /^[0-9]{1,5}$/u.test(setting) ? Number(setting) : 0
  return milliseconds >= 1_000 && milliseconds <= 30_000 ? milliseconds : 5_000
}

/** @param snapshot - Current authenticated pack options from the host.
 * @param setup - Progress for an active first-run setup.
 * @returns The visible step, or null for the regular instance editor.
 */
export function onboardingStep(snapshot: Pick<Snapshot, 'packOptions'>, setup?: Setup) {
  if (!setup && snapshot.packOptions.length) return null
  if (setup?.workspace) return 'scenario'
  if (setup?.modelComplete && setup.probe?.credential && setup.probe.rate) return 'workspace'
  return setup?.policy ? 'model' : 'policy'
}

/** @param usage - Shared policy status reported by the launcher.
 * @returns Localized full-restart instructions when a policy change was detected.
 */
export function restartNotice(usage: Pick<Usage, 'fullLauncherRestartRequired'>) {
  return usage.fullLauncherRestartRequired
    ? 'policy.json 已更改。请退出并重新打开整个启动器。单独重启实例不足以应用新策略，代理与账本仍使用原预算。'
    : ''
}

const messages: Record<string, string> = {
  INVALID_INSTANCE: 'ID 用小写字母或数字开头，可含短横线和下划线，请避开设备名',
  DUPLICATE_ID: '此 ID 已存在，请使用其他名称',
  INVALID_SETTINGS: '请至少选择一个支持的整合包',
  DEVELOPER_GRANT_REQUIRED: '旗舰与开发包互斥。开发包需逐次确认',
  CHECK_RELEASE_PATHS: '无法读取指定发行目录，请核对安装位置和 GIS_LAUNCHER_RELEASE_DIR',
  RELEASE_SELECTION_REQUIRED: '请选择一个已验签的发行版。若列表已更新，请重新选择',
  RELEASE_DIGEST_MISMATCH: '发行版与所选摘要不一致，请重新安装可信发行版并重新选择',
  INCOMPLETE_RELEASE: '发行版缺少必需文件，请重新安装完整的签名发行版',
  CHECK_LAUNCHER_NODE: 'Node.js 解释器未通过可信校验，请核对发布方指定的二进制文件和摘要',
  CHECK_LAUNCHER_PYTHON: 'Python 解释器未通过可信校验，请核对发布方指定的绝对路径和摘要',
  CHECK_LAUNCHER_PATHS: '请检查 Node.js、核心程序路径和私有目录后重启',
  CONFIGURE_TARIFF: '请在 policy.json 中配置模型费率后重启',
  CONFIRM_MODEL_TARIFF: '离线表没有此模型的费率，请输入并确认上下文上限和费率',
  INVALID_MODEL: '请输入有效的模型 ID，仅可使用小写字母、数字、点和短横线',
  INVALID_UNITS: '请检查整数费率、上下文长度和预算上限',
  CREDENTIAL_UNAVAILABLE: '找不到可用的系统凭据。请核对当前用户的 gis-launcher-core / deepseek 凭据后重试',
  POLICY_ALREADY_CONFIGURED: '已有 policy.json。请在宿主机核对发行目录和费率，再完整重启启动器',
  FULL_LAUNCHER_RESTART_REQUIRED: restartNotice({ fullLauncherRestartRequired: true }),
  PROBE_FAILED: '模型连通探测失败。重试前请检查网络、模型可用性与代理用量中的待结算费用',
  BUDGET: '剩余预算不足以预留本次探测费用',
  CHECK_CLEANUP_LOG: '清理结果不确定。请检查实例日志和残留进程后重启',
  CHECK_SBOM_AND_COMPILER: '检查 Python 版本、包清单和编译器',
  WORKBENCH_FAILED: '工作台窗口无法打开，已停止实例。请检查系统 WebView',
  CLOSE_VIEW: '实例已停止，请手动关闭工作台窗口',
  INSTANCE_BUSY: '实例正在运行或清理失败，请检查状态和日志',
  USE_OCI: '此平台请选择 OCI',
  IPC_UNAVAILABLE: '与核心的连接已中断，操作结果未知。检查实例日志、私有目录和占用情况后重启',
  SIGNATURE_INVALID: '签名无效，请核对固定公钥和发布包',
  HASH_INVALID: '整合包摘要不匹配，请恢复可信发布包',
  PACK_SET_INVALID: '所选整合包不在完整签名集合内，请检查发布目录',
  UNSAFE_RELEASE: '发行目录校验失败。请重新安装可信发行版，并使用 install 返回的原始路径',
}

/** @param error - A core refusal code or an error raised in the renderer.
 * @returns A Chinese report without private exception details.
 */
export function launcherMessage(error: unknown) {
  const value = error instanceof Error ? error.message : error
  const code = typeof value === 'string' && /^[A-Z_]{1,80}$/u.test(value) ? value : 'IPC_UNAVAILABLE'
  return Object.hasOwn(messages, code) ? messages[code] : '请检查配置和实例日志 · ' + code
}

const groupTitles = {
  core: '核心领域', extension: '扩展', flagship: '旗舰', scenario: '场景微预设', alias: '兼容选项',
} satisfies Record<PackOption['kind'], string>

const labels: Readonly<Record<string, string>> = {
  'gis-pack-vector-data': '矢量数据', 'gis-pack-cartography': '地图制图（兼容）',
  'gis-pack-cartography-pro': '专业制图', 'gis-pack-qgis': 'QGIS 工作室与处理',
  'gis-pack-terrain-hydro': '地形与水文', 'gis-pack-spatial-analytics': '空间分析',
  'gis-pack-remote-sensing': '遥感', 'gis-pack-3d-pointcloud': '三维与点云',
  'gis-pack-geodesy-survey': '大地测量', 'gis-pack-ext-engines': '外部引擎',
  'gis-pack-photogrammetry': '摄影测量', 'gis-pack-geoai-dev': 'GeoAI 开发 · 需授权',
  'gis-pack-workbench-all': '全工作台 · 无自由代码执行权',
  'gis-pack-scenario-accessibility': '可达性分析', 'gis-pack-scenario-aerial-reconstruction': '航测重建',
  'gis-pack-scenario-change-detection': '变化检测', 'gis-pack-scenario-parcel-map': '地块制图',
  'gis-pack-scenario-survey-model': '测量建模', 'gis-pack-scenario-watershed-map': '流域制图',
}

const scenarios: Readonly<Record<string, { task: string; packs: readonly string[]; domains: readonly string[] }>> = {
  'gis-pack-scenario-accessibility': { task: '用路网计算服务范围与出行可达性。',
    packs: ['vector-data', 'spatial-analytics'], domains: ['gis-network-build', 'gis-network-access'] },
  'gis-pack-scenario-aerial-reconstruction': { task: '从航摄影像重建场景并处理点云或三维模型。',
    packs: ['photogrammetry', '3d-pointcloud'], domains: ['gis-photo-reconstruction', 'gis-pointcloud-processing'] },
  'gis-pack-scenario-change-detection': { task: '比较多期遥感影像，定位变化并做栅格统计。',
    packs: ['remote-sensing', 'terrain-hydro'], domains: ['gis-rs-change', 'gis-raster-statistics'] },
  'gis-pack-scenario-parcel-map': { task: '叠加地块与专题数据，生成可交付地图。',
    packs: ['vector-data', 'cartography-pro'], domains: ['gis-map-production', 'gis-map-layout'] },
  'gis-pack-scenario-survey-model': { task: '处理测量成果，建立点云或三维模型。',
    packs: ['geodesy-survey', '3d-pointcloud'], domains: ['gis-survey-adjustment', 'gis-3d-modeling'] },
  'gis-pack-scenario-watershed-map': { task: '划分流域并制作专题地图。',
    packs: ['terrain-hydro', 'cartography-pro'], domains: ['gis-hydro-watershed', 'gis-map-production'] },
}

/** Shown for development capabilities alongside ordinary scenarios. */
export const developerNotice = 'GeoAI / 插件创建需要发行包在打包时指定 --include-dev。'
  + '选择 GeoAI 开发包后，验签和启动仍须逐次单独授权（dev-auth）。'

/** @param option - Signed pack choice from the host.
 * @returns Scenario task, domain dependencies, and separated developer requirements for display.
 */
export function packDetails(option: PackOption) {
  const scenario = option.kind === 'scenario' ? scenarios[option.id] : undefined
  return {
    task: scenario?.task,
    library: scenario && 'lib/ 领域依赖 · ' + scenario.packs.map(id => labels['gis-pack-' + id]).join('、')
      + '（例如 ' + scenario.domains.join('、') + '）',
    packs: scenario?.packs.map(id => 'gis-pack-' + id),
    domains: scenario?.domains,
    authorization: option.requiresSeparateAuthorization ? developerNotice : undefined,
  }
}

/** @param options - Composable options returned by the core.
 * @returns Nonempty display groups in launcher order.
 */
export function groups(options: readonly PackOption[]) {
  return Object.entries(groupTitles).flatMap(([kind, title]) => {
    const packs = options.filter(pack => pack.kind === kind)
    return packs.length ? [{ title, packs: packs.map(pack => ({ ...pack, label: labels[pack.id] ?? pack.id })) }] : []
  })
}

/** @param packs - Explicit choices, excluding the implicit foundation.
 * @param options - Composable options returned by the core.
 * @returns The refusal code, or null when core may validate the selection.
 */
export function invalid(packs: string[], options: readonly PackOption[]): string | null {
  const selected = options.filter(pack => packs.includes(pack.id))
  if (!packs.length || packs.some(id => !selected.some(pack => pack.id === id))) return 'INVALID_SETTINGS'
  return selected.some(pack => pack.kind === 'flagship') && selected.some(pack => pack.requiresSeparateAuthorization)
    ? 'DEVELOPER_GRANT_REQUIRED' : null
}

/** Build a single-use grant.
 * @param action - Operation being confirmed.
 * @param instance - Snapshot of the visible settings.
 * @param options - Composable options returned by the core.
 * @param confirm - Explicit per-operation user decision.
 * @returns A request or null on cancellation.
 */
export async function authorize(action: 'verify' | 'start', instance: Instance, options: readonly PackOption[],
  confirm: () => Promise<boolean>) {
  const reason = invalid(instance.packs, options)
  if (reason) throw new Error(reason)
  const dev = options.some(pack => pack.requiresSeparateAuthorization && instance.packs.includes(pack.id))
  if (dev && !await confirm()) return null
  return { action, id: instance.id, authorizeGeoaiDev: dev }
}

function count(value?: number) {
  return value != null && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('zh-CN') : '未上报'
}

/** Render the shared ledger without inferring tokens from charges or imposing local caps.
 * @param usage - Counters supplied by the host.
 * @returns Metric labels, budget text and exceptional states.
 */
export function usageCard(usage: Usage) {
  const { promptTokens, completionTokens, totalTokens, committed, budgetCap, pending, overruns, failed } = usage
  const total = totalTokens ?? (promptTokens != null && completionTokens != null ? promptTokens + completionTokens : undefined)
  return {
    metrics: { 请求: count(usage.requests), 提示: count(promptTokens), 生成: count(completionTokens), '总 Token': count(total) },
    budget: '已占用 ' + count(committed) + (budgetCap === null ? ' · 未设上限' : ' / ' + count(budgetCap)) + '（十亿分之一货币单位）',
    warnings: [
      ...(failed ? ['账本写入失败，请检查磁盘和权限'] : []),
      ...(pending ? [count(pending) + ' 笔待结算'] : []),
      ...(overruns ? [count(overruns) + ' 笔超出费率预留'] : []),
      ...(budgetCap !== null && committed >= budgetCap ? ['已达宿主预算上限'] : []),
    ],
  }
}

const hints: Record<string, string> = {
  node: '安装 Node.js 24.9 或更高版本',
  platform: '使用 x64 或 arm64 的 Linux、Windows 或 macOS',
  disk: '释放实例所在磁盘的空间',
  python: '安装包含 SQLite 的 Python 3.13 或更高版本',
  bwrap: '安装 bubblewrap 并启用用户命名空间',
  gdal: '为 /usr/bin/python3 安装 GDAL 绑定与栅格驱动',
  gdal_translate: '宿主机命令行栅格转换需要 gdal_translate',
  xpra: 'QGIS 交互窗口需要 Xpra',
  'xpra-html5': '浏览器交互查看 QGIS 需要 Xpra HTML5 客户端',
  wsl2: '执行 wsl --install，启用虚拟化并设置 WSL2，或启动 Linux 虚拟机',
}

/** Include the selected engine even when a different installed engine passes the host check.
 * @param report - Live gis-doctor result.
 * @param engine - Selected OCI runtime.
 * @returns Host detail and specific remediation instructions.
 */
export function doctorCard(report: Doctor, engine: Instance['engine']) {
  const { checks, os, arch, mode, node, freeBytes, engines } = report
  const local = os === 'linux'
  const issues: { name: string; required: boolean; hint: string; remediation: Remediation[] }[] = []
  const add = (check: Doctor['checks'][number], hint = hints[check.name] ?? check.action) => {
    issues.push({ name: check.name, required: check.required ?? true, hint, remediation: check.remediation ?? [] })
  }
  for (const check of checks) {
    if (check.ok) continue
    if (check.name === 'keyring') {
      add(check, local ? '安装 libsecret 工具并解锁桌面密钥环' : os === 'win32'
        ? '交互登录后在 Windows 凭据管理器添加 gis-launcher-core/deepseek，或用 PowerShell 配置 DPAPI 凭据' : '解锁 macOS 登录钥匙串')
    } else if (mode === 'native' && !local && ['bwrap', 'gdal'].includes(check.name)) {
      add(check, 'Windows 和 macOS 请切换至 OCI')
    } else if (!['engine', 'vm'].includes(check.name)) add(check)
  }
  const selected = engines.find(row => row.engine === engine)
  if (mode === 'oci' && !selected?.ready) {
    const name = engine === 'docker' ? (local ? 'Docker' : 'Docker Desktop') : 'Podman'
    const hint = !selected?.installed ? '安装 ' + name + ' 并将命令行工具加入 PATH'
      : local ? '启动 ' + name + ' 并检查用户权限'
        : engine === 'docker' ? '切换 Docker Desktop 到 Linux 容器模式' : '执行 podman machine start'
    const remediation = selected?.remediation ?? checks.find(check => check.name === 'vm')?.remediation ?? []
    issues.push({ name: engine, required: true, hint, remediation })
  }
  return {
    ready: report.ready && issues.every(issue => !issue.required),
    degraded: issues.some(issue => !issue.required),
    detail: [os === 'win32' ? 'Windows' : os === 'darwin' ? 'macOS' : os, arch, mode, 'Node ' + node,
      (freeBytes / 2 ** 30).toFixed(1) + ' GiB 可用'].join(' · '),
    actions: [...new Set(issues.map(issue => issue.hint))],
    issues,
  }
}

declare global {
  interface Window {
    __TAURI__: { core: { invoke(name: 'launcher', args: { request: Command }): Promise<unknown> } }
  }
}

/** Invoke only the local launcher command. Authentication never enters renderer state.
 * @param request - Typed core action.
 * @returns The operation result after Rust has consumed any launch credentials.
 */
export function send(request: { action: 'list' }): Promise<Snapshot>
export function send(request: { action: 'gis-doctor'; mode: Mode; engine?: Instance['engine']; packs?: string[] }): Promise<Doctor>
export function send(request: { action: 'configure'; policy: InitialPolicy }): Promise<{ configured: true }>
export function send(request: { action: 'probe'; model: string; live: boolean }): Promise<Probe>
export function send(request: { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }): Promise<{ digest?: string }>
export function send(request: Command): Promise<unknown>
export function send(request: Command): Promise<unknown> {
  return window.__TAURI__.core.invoke('launcher', { request })
}
