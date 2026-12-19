/** Renderer state derived from launcher-core replies. */
export type PackOption = {
  id: string
  kind: 'core' | 'extension' | 'flagship' | 'scenario' | 'alias'
  requiresSeparateAuthorization: boolean
}
export type Mode = 'native' | 'oci'
export type Instance = { id: string; mode: Mode; engine: 'docker' | 'podman'; packs: string[] }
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
}
export type Snapshot = {
  selected: string | null
  instances: Instance[]
  running: string[]
  cleanupFailed: string[]
  usage: Usage
  packOptions: PackOption[]
}
export type Doctor = {
  mode: Mode
  os: string
  arch: string
  node: string
  freeBytes: number
  ready: boolean
  checks: { name: string; ok: boolean; action: string }[]
  engines: { engine: string; installed: boolean; ready: boolean }[]
}
type Command =
  | { action: 'list' | 'usage' }
  | { action: 'gis-doctor'; mode: Mode }
  | ({ action: 'create' | 'update' } & Instance)
  | { action: 'select' | 'delete' | 'stop'; id: string }
  | { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }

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
  const actions = new Set<string>()
  for (const check of checks) {
    if (check.ok) continue
    if (check.name === 'keyring') {
      actions.add(local ? '安装 libsecret 工具并解锁桌面密钥环' : os === 'win32'
        ? '交互登录后在 Windows 凭据管理器添加 gis-launcher-core/deepseek，或用 PowerShell 配置 DPAPI 凭据' : '解锁 macOS 登录钥匙串')
    } else if (mode === 'native' && !local && ['bwrap', 'gdal'].includes(check.name)) {
      actions.add('Windows 和 macOS 请切换至 OCI')
    } else if (!['engine', 'vm'].includes(check.name)) {
      actions.add(hints[check.name] ?? check.action)
    }
  }
  const selected = engines.find(row => row.engine === engine)
  if (mode === 'oci' && !selected?.ready) {
    const name = engine === 'docker' ? (local ? 'Docker' : 'Docker Desktop') : 'Podman'
    actions.add(!selected?.installed ? '安装 ' + name + ' 并将命令行工具加入 PATH'
      : local ? '启动 ' + name + ' 并检查用户权限'
        : engine === 'docker' ? '切换 Docker Desktop 到 Linux 容器模式' : '执行 podman machine start')
  }
  return {
    ready: report.ready && actions.size === 0,
    detail: [os === 'win32' ? 'Windows' : os === 'darwin' ? 'macOS' : os, arch, mode, 'Node ' + node,
      (freeBytes / 2 ** 30).toFixed(1) + ' GiB 可用'].join(' · '),
    actions: [...actions],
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
export function send(request: { action: 'gis-doctor'; mode: Mode }): Promise<Doctor>
export function send(request: { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }): Promise<{ digest?: string }>
export function send(request: Command): Promise<unknown>
export function send(request: Command): Promise<unknown> {
  return window.__TAURI__.core.invoke('launcher', { request })
}
