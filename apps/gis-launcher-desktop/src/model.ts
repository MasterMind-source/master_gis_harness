/** Renderer state and localized feedback derived from launcher-core replies. */

/** Supported renderer languages. */
export type LauncherLocale = 'en' | 'zh'
type Copy = readonly [en: string, zh: string]
const localize = (locale: LauncherLocale, [en, zh]: Copy) => locale === 'en' ? en : zh

function lookup<T>(entries: Readonly<Record<string, T>>, key: string) {
  return Object.hasOwn(entries, key) ? entries[key] : undefined
}

/** @param language - Preferred browser language tag.
 * @returns The matching renderer language, with Chinese as the launcher default.
 */
export function launcherLocale(language: string) {
  return /^en(?:-|$)/iu.test(language) ? 'en' : 'zh'
}

export type PackOption = {
  id: string
  kind: 'core' | 'extension' | 'flagship' | 'scenario' | 'alias'
  requiresSeparateAuthorization: boolean
}
export type Mode = 'native' | 'oci'
export type Instance = { id: string; mode: Mode; engine: 'docker' | 'podman'; packs: string[] }
type Rate = { context: number; input: number; output: number }
type PricingTable = { schemaVersion: number; version: number; currency: string; rates: Partial<Record<string, Rate>> }

/** Verified installation projected by native IPC. Only Rust can resolve its candidate ID. */
export type ReleaseCandidate = {
  candidateId: string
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
export type Status = {
  selected: string | null
  instances: Instance[]
  running: string[]
  cleanupFailed: string[]
  usage: Usage
}
export type Snapshot = Status & {
  packOptions: PackOption[]
  releaseCandidates: ReleaseCandidate[]
}
type Remediation = { platform: string; label: string; command: string }
type Readiness = 'ready' | 'degraded' | 'blocked'
type BrokerCapacity = { cpuThreads: number; ramMiB: number }
type BrokerStatus = 'ready' | 'busy' | 'quarantine_blocked' | 'uninitialized' | 'read_error'
type BrokerHealth = {
  status: BrokerStatus | null
  availableRamMiB: number | null
  lockedRamMiB: number | null
  totalRamMiB?: number | null
  active: number | null
  quarantined: number | null
  stale: number | null
  orphaned: number | null
}
type DoctorHint =
  | { code: 'FAKE_IP_PROXY_DETECTED' }
  | { code: 'RESOURCE_BROKER_CAPACITY'; available: BrokerCapacity; total: BrokerCapacity; staleLeases: number }
  | { code: 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE' }

export type Doctor = {
  schemaVersion: 2
  mode: Mode
  os: string
  arch: string
  node: string
  freeBytes: number
  ready: boolean
  degraded: boolean
  broker?: BrokerHealth | null
  capabilities: Record<string, { status: Readiness; reason: { code: string } }>
  checks: { name: string; ok: boolean; action: string; required?: boolean; remediation?: Remediation[] }[]
  hints?: DoctorHint[]
  engines: { engine: string; installed: boolean; ready: boolean; remediation?: Remediation[] }[]
}
export type Credential = {
  status: 'configured' | 'missing' | 'invalid-input' | 'verification-failed' | 'backend-unavailable'
  backend: 'secret-service' | 'keychain' | 'credential-manager' | null
}
type PackSwitchRequest = { action: 'preview-pack-switch' | 'switch-packs'; id: string; packs: string[]; authorizeGeoaiDev: boolean }
type Command =
  | { action: 'list' | 'status' | 'usage' | 'credential-status' | 'init-credential' | 'get-policy' }
  | { action: 'update-policy'; expectedRevision: string; policy: PolicyValues }
  | PackSwitchRequest
  | { action: 'operation-status'; operationId: string }
  | { action: 'configure'; policy: InitialPolicy }
  | { action: 'probe'; model: string; live: boolean }
  | { action: 'gis-doctor'; mode: Mode; engine?: Instance['engine']; packs?: string[] }
  | ({ action: 'create' | 'update' } & Instance)
  | { action: 'select' | 'delete' | 'stop'; id: string }
  | { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }

/** First-run release and tariff settings. The host resolves credentials separately. */
export type InitialPolicy = {
  candidateId: string
  rates: Record<string, Rate>
  budgetCap: number | null
}

/** Redacted outcome of a host-side model probe. */
export type Probe = { credential: boolean; rate: boolean; connected: boolean | null }

const releaseSources: Record<ReleaseCandidate['source'], Copy> = {
  directory: ['Selected directory', '指定目录'], environment: ['Environment configuration', '环境配置'],
  resources: ['App resources', '应用资源'], sibling: ['Next to the app', '应用同级目录'], systemData: ['System data directory', '系统数据目录'],
}

/** @param candidate - One verified installation from the latest list.
 * @param locale - Renderer language.
 * @returns Path-free option text and the native selection ID.
 */
export function releaseOption(candidate: ReleaseCandidate, locale: LauncherLocale = 'zh') {
  return {
    value: candidate.candidateId,
    label: [candidate.version ?? localize(locale, ['Version unavailable', '版本未标注']),
      localize(locale, releaseSources[candidate.source]), 'SHA-256 ' + candidate.digest.slice(0, 12)].join(' · '),
  }
}

/** @param table - Offline tariff snapshot supplied by launcher-core.
 * @param model - Exact provider model ID.
 * @returns Prefill values when the table recognizes the model and uses a supported schema.
 */
export function rateDefaults(table: PricingTable | undefined, model: string) {
  return table?.schemaVersion === 1 && table.currency === 'USD' && Object.hasOwn(table.rates, model)
    ? table.rates[model] : undefined
}

/** @param value - USD entered as a decimal amount, with no currency or grouping symbols.
 * @param places - Fractional digits needed to represent one policy unit in the displayed denomination.
 * @returns The exact integer policy amount.
 */
export function parseUsd(value: string, places: 3 | 9) {
  const amount = /^(\d*)(?:\.(\d*))?$/u.exec(value.trim())
  const whole = amount?.[1] ?? ''
  const fraction = amount?.[2] ?? ''
  if ((!whole && !fraction) || fraction.length > places) throw new Error('INVALID_USD_AMOUNT')
  const units = Number(whole + fraction.padEnd(places, '0'))
  if (!Number.isSafeInteger(units)) throw new Error('INVALID_USD_AMOUNT')
  return units
}

/** @param units - Nonnegative integer amount from the launcher policy.
 * @param places - Fractional digits needed to represent one policy unit in the displayed denomination.
 * @returns A decimal USD value that round-trips through the form.
 */
export function formatUsd(units: number, places: 3 | 9) {
  const digits = String(units).padStart(places + 1, '0')
  return digits.slice(0, -places) + '.' + digits.slice(-places).replace(/0+$/u, '').padEnd(2, '0')
}

/** @param packs - Explicit pack choices for a new workspace.
 * @param instances - Workspaces in the latest inventory.
 * @returns An unused, portable ID based on the selected scenario or pack.
 */
export function nextWorkspaceId(packs: readonly string[], instances: readonly Pick<Instance, 'id'>[]) {
  const slug = packs.length === 1 ? /^gis-pack-(?:scenario-)?([a-z0-9-]+)$/u.exec(packs[0])?.[1] : undefined
  const base = slug ? 'map-' + slug.slice(0, 48).replace(/-+$/u, '') : 'workspace'
  const used = new Set(instances.map(({ id }) => id))
  let id = base
  for (let suffix = 2; used.has(id); suffix++) id = `${base}-${suffix}`
  return id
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
  const selected = snapshot.releaseCandidates.find(candidate => candidate.candidateId === draft.release)
  if (!selected) throw new Error('RELEASE_SELECTION_REQUIRED')
  const { model, rate: { context, input, output }, budgetCap, confirmed } = draft
  if (!/^[a-z0-9.-]{1,80}$/u.test(model)) throw new Error('INVALID_MODEL')
  if (!rateDefaults(snapshot.usage.offlinePricing, model) && !confirmed) throw new Error('CONFIRM_MODEL_TARIFF')
  if ([context, input, output, context * Math.max(input, output)].some(value => !Number.isSafeInteger(value) || value < 1)
    || (budgetCap !== null && (!Number.isSafeInteger(budgetCap) || budgetCap < 0))) throw new Error('INVALID_UNITS')
  return { candidateId: selected.candidateId, rates: { [model]: { context, input, output } }, budgetCap }
}

/** Interval for lightweight launcher status reads. */
export const statusPollMs = 5_000

/** Load the current signed pack choices and native release candidates.
 * @returns A fresh inventory and live status.
 */
export async function refreshSnapshot(): Promise<Snapshot> {
  const snapshot = await send({ action: 'list' })
  const releaseCandidates = snapshot.releaseCandidates.flatMap(({ candidateId, digest, version, source }) => {
    if (typeof candidateId !== 'string' || !/^[a-z0-9_-]{1,128}$/iu.test(candidateId)
      || !/^[a-f0-9]{64}$/u.test(digest) || !Object.hasOwn(releaseSources, source)
      || (version !== null && !/^[0-9][a-z0-9.+-]{0,79}$/iu.test(version))) return []
    return [{ candidateId, digest, version, source }]
  })
  const { selected, instances, running, cleanupFailed, usage, packOptions } = snapshot
  return { selected, instances, running, cleanupFailed, usage, packOptions, releaseCandidates }
}

/** @param previous - Last inventory obtained from an explicit list request.
 * @returns Updated runtime status with the same inventory.
 */
export async function pollSnapshot(previous: Snapshot): Promise<Snapshot> {
  const { selected, instances, running, cleanupFailed, usage } = await send({ action: 'status' })
  return { selected, instances, running, cleanupFailed, usage,
    packOptions: previous.packOptions, releaseCandidates: previous.releaseCandidates }
}

/** Effective defaults and accepted integer ranges, matching launcher policy. */
export const policyFields = {
  probeTimeoutMs: { label: ['Probe timeout (ms)', '探测超时（毫秒）'], default: 30_000, min: 1_000, max: 600_000 },
  startupTimeoutMs: { label: ['Startup timeout (ms)', '启动超时（毫秒）'], default: 60_000, min: 1_000, max: 600_000 },
  concurrency: { label: ['Concurrency', '并发数'], default: 4, min: 1, max: Number.MAX_SAFE_INTEGER },
  minBytes: { label: ['Minimum free disk space (bytes)', '最低可用磁盘空间（字节）'], default: 1_073_741_824, min: 0, max: Number.MAX_SAFE_INTEGER },
} as const
type PolicyField = keyof typeof policyFields
type PolicyValues = Record<PolicyField, number>
export type SavedPolicy = {
  revision: string
  policy: PolicyValues & { rates: Record<string, Rate>; budgetCap: number | null }
  effectScope?: 'launcher-restart'
}

/** @param policy - Last loaded revision and effective settings.
 * @param draft - The four numbers entered in the editor.
 * @returns A revision-checked request containing only editable fields.
 */
export function policyUpdate(policy: SavedPolicy, draft: PolicyValues) {
  for (const field of Object.keys(policyFields) as PolicyField[]) {
    const { min, max } = policyFields[field]
    if (!Number.isSafeInteger(draft[field]) || draft[field] < min || draft[field] > max) {
      throw new Error(field.endsWith('TimeoutMs') ? 'INVALID_TIMEOUT' : 'INVALID_POLICY_UNITS')
    }
  }
  const { probeTimeoutMs, startupTimeoutMs, concurrency, minBytes } = draft
  return { action: 'update-policy' as const, expectedRevision: policy.revision,
    policy: { probeTimeoutMs, startupTimeoutMs, concurrency, minBytes } }
}

/** @param snapshot - The host's saved policy response.
 * @param locale - Renderer language.
 * @returns The restart scope and saved tariffs in USD per million tokens.
 */
export function policyCard(snapshot: SavedPolicy, locale: LauncherLocale = 'zh') {
  return {
    effectScope: snapshot.effectScope,
    models: Object.entries(snapshot.policy.rates).map(([model, { context, input, output }]) => [
      model, localize(locale, ['Context ', '上下文 ']) + count(context, locale),
      localize(locale, [`Input $${formatUsd(input, 3)}`, `输入 ${formatUsd(input, 3)}`]),
      localize(locale, [`Output $${formatUsd(output, 3)} USD per million tokens`, `输出 ${formatUsd(output, 3)} 美元／百万 Token`]),
    ].join(' · ')),
  }
}

const credentialControls = {
  set: ['Set system credential', '设置系统凭据'],
  update: ['Update system credential', '更新系统凭据'],
} satisfies Record<string, Copy>

const credentialStores = {
  'secret-service': ['Linux Secret Service', 'Linux Secret Service'],
  keychain: ['macOS login keychain', 'macOS 登录钥匙串'],
  'credential-manager': ['Windows Credential Manager', 'Windows 凭据管理器'],
} satisfies Record<NonNullable<Credential['backend']>, Copy>

const credentialStatus = {
  configured: ['Configured', '已配置'], missing: ['Setup required', '待设置'],
  'invalid-input': ['Invalid credential format', '凭据格式无效'],
  'verification-failed': ['Credential verification failed', '凭据验证失败'],
  'backend-unavailable': ['Credential store unavailable', '系统凭据库不可用'],
} satisfies Record<Credential['status'], Copy>

const credentialStoreFix = {
  'secret-service': ['Install libsecret tools and unlock Secret Service in a desktop session.',
    '安装 libsecret 工具，在桌面会话中启动并解锁 Secret Service。'],
  keychain: ['Unlock the login keychain, allow launcher access and check the bundled approved Python runtime.',
    '解锁登录钥匙串，允许启动器访问，并检查随包提供的可信 Python。'],
  'credential-manager': ['Sign in to Windows interactively and check Credential Manager and the bundled approved Python runtime.',
    '交互登录 Windows，检查凭据管理器和随包提供的可信 Python。'],
} satisfies Record<NonNullable<Credential['backend']>, Copy>

/** @param credential - Redacted native credential state, if available.
 * @param locale - Renderer language.
 * @returns Localized card and credential setup button text.
 */
export function credentialCard(credential: Credential | undefined, locale: LauncherLocale = 'zh') {
  const configured = credential?.status === 'configured'
  const button = localize(locale, credentialControls[configured ? 'update' : 'set'])
  if (!credential) return { store: '', status: '', remediation: '', configured, button }
  const { backend, status } = credential
  const remediation = {
    configured: '',
    missing: launcherMessage('CREDENTIAL_UNAVAILABLE', locale),
    'invalid-input': launcherMessage('INVALID_CREDENTIAL_INPUT', locale),
    'verification-failed': localize(locale, ['Check the credential entry and permissions, then set the credential again.',
      '检查系统凭据库中的条目和权限，再重新设置。']),
    'backend-unavailable': localize(locale, backend ? credentialStoreFix[backend] : [
      'Use a supported Linux, macOS or Windows desktop session.', '请使用支持的 Linux、macOS 或 Windows 桌面会话。',
    ]),
  }[status]
  return {
    store: localize(locale, backend ? credentialStores[backend] : ['System credential store', '系统凭据库']),
    status: localize(locale, credentialStatus[status]), remediation, configured, button,
  }
}

/** Shared first-run defaults for automatic configuration and manual review. */
export const firstRun = { model: 'deepseek-flash', budgetUsd: '3.00' } as const

/** @param snapshot - Latest full inventory, never a status-only response.
 * @returns A create-only policy for a single verified installation with a known offline tariff.
 */
export function automaticPolicy(snapshot: Snapshot) {
  if (snapshot.packOptions.length || snapshot.releaseCandidates.length !== 1 || snapshot.usage.fullLauncherRestartRequired) return
  const { model, budgetUsd } = firstRun
  const rate = rateDefaults(snapshot.usage.offlinePricing, model)
  if (!rate) return
  return initialPolicy(snapshot, { release: snapshot.releaseCandidates[0].candidateId, model, rate,
    budgetCap: parseUsd(budgetUsd, 9), confirmed: false })
}

const restartRequired = [
  'policy.json changed. Quit and reopen the launcher to apply it. The proxy and ledger keep using the previous budget until then.',
  'policy.json 已更改。请退出并重新打开整个启动器。单独重启实例不足以应用新策略，代理与账本仍使用原预算。',
] as const

/** @param usage - Shared policy status reported by the launcher.
 * @param locale - Renderer language.
 * @returns Localized full-restart instructions when a policy change was detected.
 */
export function restartNotice(usage: Pick<Usage, 'fullLauncherRestartRequired'>, locale: LauncherLocale = 'zh') {
  return usage.fullLauncherRestartRequired ? localize(locale, restartRequired) : ''
}

const installText = {
  pending: ['Waiting for the installation check.', '等待安装检查。'],
  ready: ['Signed release ready.', '签名发行版已就绪。'],
  failed: ['Could not check the installation. Resolve the reported issue, then refresh the installation and packs.',
    '未能核对安装。请按错误提示处理，然后刷新安装与整合包。'],
  missing: [
    'No verified release found. Use the Node.js supplied with the release to run install.mjs install --manifest-sha256 <publisher-digest> in the extracted release, then refresh the installation and packs.',
    '未找到已验签的发行版。请在解压后的发行目录中使用随包 Node.js 运行 install.mjs install --manifest-sha256 <发布方摘要>，然后刷新安装与整合包。',
  ],
} satisfies Record<string, Copy>

/** @param status - Current installation check state.
 * @param locale - Renderer language.
 * @returns Installation status with recovery instructions for missing or unverified releases.
 */
export function installStatus(status: keyof typeof installText, locale: LauncherLocale = 'zh') {
  return localize(locale, installText[status])
}

const messages = {
  BROKER_QUARANTINED: ['No Broker RAM is available and quarantined leases are holding capacity. See offline lease recovery in Diagnostics.',
    '资源代理没有可用内存，隔离租约仍占用容量。请在环境体检中查看离线租约恢复步骤'],
  BROKER_EXHAUSTED: ['No Broker RAM is available. Wait for active work to release capacity, then rerun the environment check.',
    '资源代理可用内存已耗尽。请等待运行中的任务释放容量，再重新检查'],
  INVALID_INSTANCE: ['Start the instance ID with a lowercase letter or digit. Use lowercase letters, digits, hyphens or underscores, and avoid reserved device names.',
    'ID 用小写字母或数字开头，可含短横线和下划线，请避开设备名'],
  DUPLICATE_ID: ['This instance ID is already in use. Choose another name.', '此 ID 已存在，请使用其他名称'],
  INVALID_SETTINGS: ['Select at least one supported pack.', '请至少选择一个支持的整合包'],
  DEVELOPER_GRANT_REQUIRED: ['The GeoAI development pack needs a new confirmation for this operation.', 'GeoAI 开发包需要本次操作的单独授权'],
  CHECK_RELEASE_PATHS: ['Could not read the release directory. Check the installation location and GIS_LAUNCHER_RELEASE_DIR.',
    '无法读取指定发行目录，请核对安装位置和 GIS_LAUNCHER_RELEASE_DIR'],
  RELEASE_SELECTION_REQUIRED: ['Select a verified release from the current list.', '请选择一个已验签的发行版。若列表已更新，请重新选择'],
  RELEASE_CANDIDATE_UNAVAILABLE: ['The selected release has changed. Refresh the installation and packs, then select it again.',
    '所选发行版已变化，请刷新安装与整合包后重新选择'],
  RELEASE_DIGEST_MISMATCH: ['The release digest does not match. Reinstall a trusted release and select it again.',
    '发行版与所选摘要不一致，请重新安装可信发行版并重新选择'],
  INCOMPLETE_RELEASE: ['Required runtime files are missing. Reinstall the complete signed release and refresh the installation.',
    '发行版缺少必需文件，请重新安装完整的签名发行版，然后刷新安装'],
  CHECK_LAUNCHER_NODE: ['The launcher could not verify Node.js. Restore the publisher-approved binary and check its expected digest, then reopen the launcher.',
    'Node.js 解释器未通过可信校验。请恢复发布方指定的二进制文件并核对摘要，再重新打开启动器'],
  CHECK_LAUNCHER_PYTHON: ['The launcher could not verify Python. Restore the approved Python runtime and check its absolute path and expected digest.',
    'Python 解释器未通过可信校验。请恢复可信 Python 并核对其绝对路径和摘要'],
  CHECK_LAUNCHER_PATHS: ['The launcher runtime could not be found or verified. Check the bundled Node.js, launcher core path and access to the private data directory, then reopen the launcher.',
    '无法找到或验证启动器运行环境。请检查随包 Node.js、核心程序路径和私有目录权限，再重新打开启动器'],
  CONFIGURE_TARIFF: ['Set the model tariff in policy.json and reopen the launcher.', '请在 policy.json 中配置模型费率后重启'],
  CONFIRM_MODEL_TARIFF: ['The offline table has no tariff for this model. Enter and confirm its context limit and rates.',
    '离线表没有此模型的费率，请输入并确认上下文上限和费率'],
  INVALID_MODEL: ['Use lowercase letters, digits, dots or hyphens for the model ID.', '请输入有效的模型 ID，仅可使用小写字母、数字、点和短横线'],
  INVALID_UNITS: ['Check the integer rates, context limit and budget cap.', '请检查整数费率、上下文长度和预算上限'],
  INVALID_USD_AMOUNT: ['Enter a valid USD amount using a decimal point. Use up to three decimals for rates and nine for the budget.',
    '请输入有效的美元金额，用点号表示小数。费率最多三位小数，预算最多九位小数'],
  CREDENTIAL_UNAVAILABLE: ['No usable system credential was found. Use Set system credential and try again.',
    '找不到可用的系统凭据。请使用「设置系统凭据」后重试'],
  CHECK_NATIVE_CREDENTIAL: ['Could not read or save the system credential. Unlock the system credential store, check the approved Python runtime, and set the credential again.',
    '系统凭据读取或保存失败。请解锁系统凭据库并检查可信 Python，然后重新设置凭据'],
  CHECK_NATIVE_CREDENTIAL_PROMPT: ['Could not open the credential prompt. Try again from a desktop session. On Linux, install Zenity.',
    '无法打开系统凭据弹窗。请在桌面会话中重试。Linux 需要安装 Zenity'],
  INVALID_CREDENTIAL_INPUT: ['Enter a valid API key made of printable ASCII characters without spaces.',
    '请输入由不含空格的可打印 ASCII 字符组成的有效 API 密钥'],
  CREDENTIAL_PROMPT_CANCELLED: ['System credential setup was cancelled.', '已取消系统凭据设置'],
  CREDENTIAL_PROMPT_BUSY: ['The credential prompt is already open. Finish or cancel it first.', '系统凭据窗口已打开，请先完成或取消当前设置'],
  POLICY_REVISION_MISMATCH: ['Another process changed the policy. Nothing was saved. Reload the policy and review it before saving again.',
    '策略已被其他进程修改。本次未保存，请重新载入策略并核对后再提交'],
  POLICY_LOCK_UNAVAILABLE: ['The policy is being updated. Wait, then reload it before trying again.', '策略正在被其他进程更新。稍后重新载入策略再试'],
  POLICY_WRITE_STATE_UNKNOWN: ['The policy save result is unknown. Reload the policy and confirm the saved values before editing again.',
    '策略写入结果未知。请重新载入策略核对保存值，再继续编辑'],
  INVALID_POLICY: ['The launcher policy is invalid. Check policy.json and reload the policy.', '启动器策略无效。请检查 policy.json 后重新载入策略'],
  POLICY_NOT_CONFIGURED: ['Finish first-run policy setup, then reload the policy.', '请完成首次运行的策略设置，然后重新载入策略'],
  INVALID_TIMEOUT: ['Enter whole numbers from 1,000 to 600,000 milliseconds for both timeouts.', '探测和启动超时必须为 1,000 至 600,000 毫秒的整数'],
  INVALID_POLICY_UNITS: ['Enter a safe integer of at least 1 for concurrency and at least 0 for minimum disk space.',
    '并发数须为大于等于 1 的安全整数，最低磁盘空间须为大于等于 0 的安全整数'],
  PACKS_MUTUALLY_EXCLUSIVE: ['The GeoAI development pack and full workbench pack cannot be combined. Remove one of them.',
    'GeoAI 开发包与全工作台互斥，请移除其中一个'],
  WORKFLOW_APPROVALS_STALE: ['Switching changes the deployment and invalidates approvals tied to the old deployment. Review and approve those workflows again.',
    '切换会改变部署标识。绑定旧部署的工作流审批将失效，请核对工作流并重新审批'],
  DEPLOYMENT_CHANGED: ['The running deployment changed. Refresh the instance and preview the switch again.', '运行中的部署已变化，请刷新状态后重新预览'],
  NOT_RUNNING: ['The instance is stopped. Refresh its status and start it if you need to continue working.',
    '实例已停止。请刷新状态，如需继续使用请启动实例'],
  WORKBENCH_RELOAD_FAILED: ['The pack switch finished, but the workbench window could not reopen. Check instance status and the system WebView. Once the instance is idle, stop and start it to reopen the window.',
    '整合包已切换，但工作台窗口未能重新打开。请检查实例状态和系统 WebView，待实例空闲后停止并重新启动实例'],
  POLICY_ALREADY_CONFIGURED: ['policy.json already exists. Check the release directory and tariffs, then quit and reopen the launcher.',
    '已有 policy.json。请在宿主机核对发行目录和费率，再完整重启启动器'],
  FULL_LAUNCHER_RESTART_REQUIRED: restartRequired,
  PROBE_FAILED: ['The model connection check failed. Check the network, model availability and pending usage charges before retrying.',
    '模型连通探测失败。重试前请检查网络、模型可用性与代理用量中的待结算费用'],
  BUDGET: ['The remaining budget cannot cover this probe. Review usage and the configured budget before retrying.',
    '剩余预算不足以预留本次探测费用。请核对用量与预算后再试'],
  CHECK_CLEANUP_LOG: ['Cleanup could not be confirmed. Check the instance log and remaining processes or containers before restarting.',
    '清理结果不确定。请检查实例日志和残留进程或容器后重启'],
  CHECK_SBOM_AND_COMPILER: ['Pack validation failed. Check the approved Python runtime, release file list and compiler before retrying.',
    '整合包校验失败。请检查可信 Python、发行文件清单和编译器后重试'],
  WORKBENCH_FAILED: ['The workbench window could not open and the instance was stopped. Check the system WebView and instance log before starting again.',
    '工作台窗口无法打开，实例已停止。请检查系统 WebView 和实例日志后再启动'],
  INVALID_WORKBENCH: ['The launcher could not establish the local workbench connection. Check the instance status, startup log and loopback access before retrying.',
    '启动器未能建立本地工作台连接。请检查实例状态、启动日志和本机回环连接后再试'],
  DSH_TIMEOUT: ['The workbench did not become ready in time. Run the environment check and inspect the startup log before retrying.',
    '工作台未能及时就绪。请重新运行环境体检并查看启动日志后再试'],
  DSH_EXITED: ['The workbench process exited during startup. Inspect the instance startup log and run the environment check before retrying.',
    '工作台进程在启动时退出。请查看实例启动日志并重新运行环境体检后再试'],
  DSH_HEALTH_FAILED: ['The local workbench did not pass its startup check. Check the instance log and loopback connection before starting again.',
    '本地工作台未通过启动检查。请检查实例日志和本机回环连接后再启动'],
  CHECK_SUPERVISOR: ['The runtime could not be prepared. Run the environment check for the selected runtime and inspect the instance log.',
    '无法准备运行环境。请为所选运行环境执行体检，并查看实例日志'],
  CHECK_INSTANCE_DOCTOR_SNAPSHOT: ['Could not save the instance environment check. Check free space and access to the instance directory, then rerun the check.',
    '无法保存实例的环境体检结果。请检查可用空间和实例目录权限，再重新运行体检'],
  CHECK_POLICY_STORAGE_AND_INSTANCE: ['The launcher could not confirm the operation. Check policy.json, available disk space and access to the instance directory.',
    '启动器无法确认操作结果。请检查 policy.json、可用空间和实例目录权限'],
  CLOSE_VIEW: ['The instance stopped. Close its workbench window manually.', '实例已停止，请手动关闭工作台窗口'],
  INSTANCE_BUSY: ['The instance is busy or cleanup is pending. Check its status and log before trying again.',
    '实例正在运行或清理失败，请检查状态和日志'],
  USE_OCI: ['Select OCI mode on this platform and run the environment check.', '此平台请选择 OCI，然后运行环境体检'],
  IPC_UNAVAILABLE: ['The launcher lost its core connection. The operation result is unknown. Check instance logs and active processes before reopening the launcher.',
    '与核心的连接已中断，操作结果未知。请检查实例日志和残留进程后再重新打开启动器'],
  SIGNATURE_INVALID: ['The release signature is invalid. Verify the publisher and reinstall the signed release.', '签名无效，请核对发布方并重新安装签名发行版'],
  HASH_INVALID: ['The pack digest does not match. Restore a trusted signed release and refresh the installation.', '整合包摘要不匹配，请恢复可信发布包并刷新安装'],
  PACK_SET_INVALID: ['The selected packs could not be verified as a signed set. Refresh the installation and select packs from the verified list.',
    '所选整合包不在完整签名集合内，请刷新安装后从已验签列表中重新选择'],
  UNSAFE_RELEASE: ['The release directory could not be verified. Reinstall a trusted release and use the default installation location.',
    '发行目录校验失败。请重新安装可信发行版，并使用默认安装位置'],
  OCI_ENGINE_MISSING: ['Install the selected Docker or Podman engine, add its CLI to PATH, then rerun the environment check.',
    '请安装所选的 Docker 或 Podman，将命令行工具加入 PATH，然后重新运行环境体检'],
  OCI_DAEMON_UNAVAILABLE: ['Start the selected engine in Linux container mode, then rerun the environment check.',
    '请以 Linux 容器模式启动所选引擎，然后重新运行环境体检'],
  OCI_ENDPOINT_NOT_LOCAL: ['Select a local engine connection, then rerun the environment check.',
    '请改用本地容器引擎连接，然后重新运行环境体检'],
  OCI_ENDPOINT_UNAVAILABLE: ['The engine connection is unavailable. Check that the local engine is running and reachable.',
    '容器引擎连接不可用。请确认本地引擎正在运行且可以连接'],
  OCI_BINDING: ['The selected OCI engine could not be verified. Check the instance engine and rerun the environment check.',
    '所选 OCI 引擎未通过校验。请检查实例选择的引擎，然后重新运行环境体检'],
  OCI_IMAGE_UNAVAILABLE: ['Import the approved CPU image into the selected engine, then rerun the environment check.',
    '请将受信的 CPU 镜像导入所选引擎，然后重新运行环境体检'],
  OCI_IMAGE_MISMATCH: ['The local image did not match the approved release. Import the approved CPU image and rerun the environment check.',
    '本地镜像与可信发行版不符。请重新导入受信的 CPU 镜像并运行环境体检'],
  OCI_GDAL_PROJ_FAILED: ['The OCI worker failed its GDAL and PROJ check. Verify the approved image and rerun the environment check.',
    'OCI 工作进程未通过 GDAL 和 PROJ 检查。请核对受信镜像并重新运行环境体检'],
  OCI_PROBE_TIMEOUT: ['The OCI check timed out. Check the selected engine and CPU image, then rerun the environment check.',
    'OCI 检查超时。请检查所选引擎和 CPU 镜像，然后重新运行环境体检'],
  OCI_PROBE_CLEANUP_FAILED: ['The OCI check could not confirm container cleanup. Inspect the engine and confirm cleanup before retrying.',
    'OCI 检查无法确认容器已清理。请检查容器引擎，确认已完成清理后再试'],
  OCI_PROBE_FAILED: ['The OCI check failed. Check the engine, approved CPU image and reported environment issues.',
    'OCI 检查未通过。请检查引擎、受信的 CPU 镜像和环境体检报告'],
  OPERATION_NOT_FOUND: ['The pack switch result is unknown. Check the switch record, instance log and remaining processes before restarting.',
    '无法确认切换结果。请检查切换记录、实例日志和残留进程，确认当前部署后再启动'],
  CHECK_SWITCH_JOURNAL: ['Could not confirm the pack switch record. Check it against the instance log and saved deployment before starting the instance.',
    '无法核对切换记录。请对照实例日志和已保存的部署，确认状态后再启动实例'],
  ROLLBACK_FAILED: ['The previous deployment could not be restored. Check the switch record and confirm cleanup before attempting to start the saved deployment.',
    '原部署恢复失败。请检查切换记录并确认清理结果，再尝试启动已保存的部署'],
} satisfies Record<string, Copy>

const unknownFailure = [
  'Could not confirm the operation result. Refresh the launcher status and check the instance log before trying again.',
  '操作结果未知。请刷新启动器状态并检查实例日志后再试',
] as const

/** @param error - A core refusal code or an error raised in the renderer.
 * @param locale - Renderer language.
 * @returns A localized report without private exception details or unknown codes.
 */
export function launcherMessage(error: unknown, locale: LauncherLocale = 'zh') {
  const code = error instanceof Error ? error.message : error
  const message = typeof code === 'string' ? lookup(messages, code) : undefined
  return localize(locale, message ?? unknownFailure)
}

const groupTitles = {
  core: ['Core domains', '核心领域'], extension: ['Extensions', '扩展'], flagship: ['Flagship', '旗舰'],
  scenario: ['Scenarios', '场景微预设'], alias: ['Compatibility options', '兼容选项'],
} satisfies Record<PackOption['kind'], Copy>

const labels: Readonly<Record<string, Copy>> = {
  'gis-pack-vector-data': ['Vector data', '矢量数据'], 'gis-pack-cartography': ['Cartography (compatibility)', '地图制图（兼容）'],
  'gis-pack-cartography-pro': ['Professional cartography', '专业制图'], 'gis-pack-qgis': ['QGIS Studio and processing', 'QGIS 工作室与处理'],
  'gis-pack-terrain-hydro': ['Terrain and hydrology', '地形与水文'], 'gis-pack-spatial-analytics': ['Spatial analysis', '空间分析'],
  'gis-pack-remote-sensing': ['Remote sensing', '遥感'], 'gis-pack-3d-pointcloud': ['3D and point clouds', '三维与点云'],
  'gis-pack-geodesy-survey': ['Geodesy and surveying', '大地测量'], 'gis-pack-ext-engines': ['External engines', '外部引擎'],
  'gis-pack-photogrammetry': ['Photogrammetry', '摄影测量'], 'gis-pack-geoai-dev': ['GeoAI development · authorization required', 'GeoAI 开发 · 需授权'],
  'gis-pack-workbench-all': ['Full workbench · restricted code execution', '全工作台 · 无自由代码执行权'],
  'gis-pack-scenario-accessibility': ['Accessibility', '可达性分析'], 'gis-pack-scenario-aerial-reconstruction': ['Aerial reconstruction', '航测重建'],
  'gis-pack-scenario-change-detection': ['Change detection', '变化检测'], 'gis-pack-scenario-parcel-map': ['Parcel mapping', '地块制图'],
  'gis-pack-scenario-survey-model': ['Survey modeling', '测量建模'], 'gis-pack-scenario-watershed-map': ['Watershed mapping', '流域制图'],
}

const scenarios: Readonly<Record<string, { task: Copy; packs: readonly string[]; domains: readonly string[] }>> = {
  'gis-pack-scenario-accessibility': { task: ['Calculate service areas and travel accessibility on a road network.', '用路网计算服务范围与出行可达性。'],
    packs: ['vector-data', 'spatial-analytics'], domains: ['gis-network-build', 'gis-network-access'] },
  'gis-pack-scenario-aerial-reconstruction': { task: ['Reconstruct a scene from aerial imagery and process point clouds or 3D models.', '从航摄影像重建场景并处理点云或三维模型。'],
    packs: ['photogrammetry', '3d-pointcloud'], domains: ['gis-photo-reconstruction', 'gis-pointcloud-processing'] },
  'gis-pack-scenario-change-detection': { task: ['Compare satellite imagery over time to locate changes and produce raster statistics.', '比较多期遥感影像，定位变化并做栅格统计。'],
    packs: ['remote-sensing', 'terrain-hydro'], domains: ['gis-rs-change', 'gis-raster-statistics'] },
  'gis-pack-scenario-parcel-map': { task: ['Combine parcel and thematic data to produce a deliverable map.', '叠加地块与专题数据，生成可交付地图。'],
    packs: ['vector-data', 'cartography-pro'], domains: ['gis-map-production', 'gis-map-layout'] },
  'gis-pack-scenario-survey-model': { task: ['Adjust survey observations and build a point cloud or 3D model.', '处理测量成果，建立点云或三维模型。'],
    packs: ['geodesy-survey', '3d-pointcloud'], domains: ['gis-survey-adjustment', 'gis-3d-modeling'] },
  'gis-pack-scenario-watershed-map': { task: ['Delineate watersheds and produce a thematic map.', '划分流域并制作专题地图。'],
    packs: ['terrain-hydro', 'cartography-pro'], domains: ['gis-hydro-watershed', 'gis-map-production'] },
}

const packTasks: Readonly<Record<string, Copy>> = {
  'gis-pack-vector-data': ['Clean, transform and combine vector layers.', '清理、转换和叠加矢量图层。'],
  'gis-pack-cartography': ['Style map layers and export a map.', '配置图层样式并导出地图。'],
  'gis-pack-cartography-pro': ['Design map layouts for reports and publication.', '制作适合报告和出版的地图版式。'],
  'gis-pack-qgis': ['Edit map projects and run QGIS processing tools.', '编辑地图项目并运行 QGIS 处理工具。'],
  'gis-pack-terrain-hydro': ['Analyze elevation, slopes and water flow.', '分析高程、坡度与水流。'],
  'gis-pack-spatial-analytics': ['Find spatial patterns and summarize areas.', '识别空间分布规律并汇总区域数据。'],
  'gis-pack-remote-sensing': ['Process satellite images and other raster data.', '处理卫星影像和其他栅格数据。'],
  'gis-pack-3d-pointcloud': ['Filter point clouds and build 3D models.', '筛选点云并构建三维模型。'],
  'gis-pack-geodesy-survey': ['Transform coordinates and adjust survey observations.', '转换坐标并处理测量平差。'],
  'gis-pack-ext-engines': ['Run GIS processing with GDAL and other external tools.', '用 GDAL 等外部工具处理地理数据。'],
  'gis-pack-photogrammetry': ['Reconstruct scenes from overlapping photos.', '用多张重叠照片重建场景。'],
  'gis-pack-geoai-dev': ['Build and test GeoAI tools in an isolated environment.', '在隔离环境中创建和测试 GeoAI 工具。'],
  'gis-pack-workbench-all': ['Use a broad set of mapping and analysis tools.', '使用多领域制图与分析工具。'],
}

const tagLabels = {
  Vector: '矢量', Cartography: '制图', Terrain: '地形', Hydrology: '水文', Network: '路网', Routing: '路径规划',
  'Remote Sensing': '遥感', Raster: '栅格', Survey: '测量', '3D': '三维', Photogrammetry: '摄影测量', CRS: '坐标系',
  Statistics: '统计', 'Point Cloud': '点云', PyQGIS: 'PyQGIS', Processing: '处理', GDAL: 'GDAL', GeoAI: 'GeoAI',
  Dev: '开发', Layout: '版式', GIS: 'GIS', Tools: '工具',
} as const

type CapabilityTag = keyof typeof tagLabels
const artwork: Readonly<Record<string, readonly [string, CapabilityTag, CapabilityTag]>> = {
  'scenario-parcel-map': ['parcel', 'Vector', 'Cartography'],
  'scenario-watershed-map': ['water', 'Terrain', 'Hydrology'],
  'scenario-accessibility': ['network', 'Network', 'Routing'],
  'scenario-change-detection': ['satellite', 'Remote Sensing', 'Raster'],
  'scenario-survey-model': ['survey', 'Survey', '3D'],
  'scenario-aerial-reconstruction': ['aerial', 'Photogrammetry', '3D'],
  'vector-data': ['parcel', 'Vector', 'CRS'],
  'terrain-hydro': ['water', 'Terrain', 'Hydrology'],
  'spatial-analytics': ['network', 'Vector', 'Statistics'],
  'remote-sensing': ['satellite', 'Remote Sensing', 'Raster'],
  'geodesy-survey': ['survey', 'CRS', 'Survey'],
  '3d-pointcloud': ['aerial', 'Point Cloud', '3D'],
  photogrammetry: ['survey', 'Photogrammetry', '3D'],
  qgis: ['parcel', 'PyQGIS', 'Processing'],
  'ext-engines': ['network', 'GDAL', 'Processing'],
  'geoai-dev': ['satellite', 'GeoAI', 'Dev'],
  'workbench-all': ['aerial', 'Vector', 'Raster'],
  cartography: ['parcel', 'Layout', 'Cartography'],
  'cartography-pro': ['survey', 'Layout', 'Cartography'],
}

/** @param options - Available packs in the latest verified release.
 * @returns At most four shortcut choices. The dock lists the entire inventory.
 */
export function shortcuts(options: readonly PackOption[]) {
  const scenarios = options.filter(option => option.kind === 'scenario')
  const priority = ['parcel-map', 'watershed-map', 'change-detection', 'accessibility']
  const preferred = priority.flatMap(name => scenarios.filter(pack => pack.id === 'gis-pack-scenario-' + name))
  return [...new Set([...preferred, ...scenarios, ...options])].slice(0, 4)
}

/** @param option - Signed pack choice from the host.
 * @param locale - Renderer language.
 * @returns Localized title, task and capability tags with the terrain theme.
 */
export function scenarioCard(option: PackOption, locale: LauncherLocale = 'zh') {
  const title = option.id === 'gis-pack-geoai-dev' ? localize(locale, ['GeoAI development', 'GeoAI 开发'])
    : option.id === 'gis-pack-workbench-all' ? localize(locale, ['Full workbench', '全工作台'])
      : packName(option.id, locale)
  const task = lookup(scenarios, option.id)?.task ?? lookup(packTasks, option.id)
    ?? ['Use the tools included in this release pack.', '使用此发行包提供的工具。']
  const [theme, ...tags] = lookup(artwork, option.id.replace(/^gis-pack-/u, '')) ?? ['parcel', 'GIS', 'Tools']
  return { title, task: localize(locale, task), theme, tags: tags.map(tag => locale === 'zh' ? tagLabels[tag] : tag) }
}

/** @param locale - Renderer language.
 * @returns Authorization requirements shown alongside ordinary scenarios.
 */
export function developerNotice(locale: LauncherLocale = 'zh') {
  return localize(locale, [
    'GeoAI and plugin authoring require a release packaged with --include-dev. For the GeoAI development pack, confirm each verification and launch separately (dev-auth).',
    'GeoAI / 插件创建需要发行包在打包时指定 --include-dev。选择 GeoAI 开发包后，验签和启动仍须逐次单独授权（dev-auth）。',
  ])
}

function packName(id: string, locale: LauncherLocale) {
  const label = lookup(labels, id)
  return label ? localize(locale, label) : id
}

/** @param option - Signed pack choice from the host.
 * @param locale - Renderer language.
 * @returns Card task and tags, signed scenario pack names and domain examples, and developer requirements.
 */
export function packDetails(option: PackOption, locale: LauncherLocale = 'zh') {
  const scenario = option.kind === 'scenario' ? lookup(scenarios, option.id) : undefined
  const { task, tags } = scenarioCard(option, locale)
  const dependencies = scenario && {
    label: localize(locale, ['lib/ dependencies', 'lib/ 领域依赖']),
    packs: scenario.packs.map((suffix) => {
      const id = 'gis-pack-' + suffix
      return { id, label: packName(id, locale) }
    }),
    examples: localize(locale, ['Domain examples', '领域示例']),
    domains: scenario.domains,
  }
  return {
    task,
    tags,
    dependencies,
    authorization: option.requiresSeparateAuthorization ? developerNotice(locale) : undefined,
  }
}

/** @param options - Composable options returned by the core.
 * @param locale - Renderer language.
 * @returns Nonempty display groups in launcher order.
 */
export function groups(options: readonly PackOption[], locale: LauncherLocale = 'zh') {
  return Object.entries(groupTitles).flatMap(([kind, title]) => {
    const packs = options.filter(pack => pack.kind === kind)
    return packs.length
      ? [{ title: localize(locale, title), packs: packs.map(pack => ({ ...pack, label: packName(pack.id, locale) })) }]
      : []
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

const capabilityNames: Readonly<Record<string, Copy>> = {
  core_vector_table: ['Core vector and tables', '核心矢量与表格'], qgis_cartography: ['QGIS cartography', 'QGIS 制图'],
  geoai_cpu: ['GeoAI CPU', 'GeoAI CPU'], geoai_gpu: ['GeoAI GPU', 'GeoAI GPU'],
  oci_sandbox: ['OCI sandbox', 'OCI 沙箱'], dev_authoring: ['Developer and plugin authoring', '开发与插件创建'],
}
const capabilityName = (id: string, locale: LauncherLocale) => localize(locale,
  lookup(capabilityNames, id) ?? ['Additional capability', '其他功能'])

const readiness = {
  ready: { label: ['Ready', '就绪'], tone: 'ok' },
  degraded: { label: ['Limited functionality', '功能受限'], tone: 'warn' },
  blocked: { label: ['Not ready', '未就绪'], tone: 'danger' },
} as const satisfies Record<Readiness, { label: Copy; tone: string }>

function readinessBadge(status: Readiness, locale: LauncherLocale) {
  const { label, tone } = readiness[status]
  return { status, statusLabel: localize(locale, label), tone }
}

function checkBadge(check: Doctor['checks'][number], locale: LauncherLocale) {
  if (check.ok) return { label: localize(locale, ['Passed', '通过']), tone: 'ok' }
  if (check.required === false) return { label: localize(locale, ['Optional', '可选']), tone: 'warn' }
  return { label: localize(locale, ['Failed', '失败']), tone: 'danger' }
}

export type SwitchPreview = {
  allowed: boolean
  mutualExclusions: string[][]
  warnings: string[]
  addedPacks?: string[]
  removedPacks?: string[]
  addedTools?: string[]
  removedTools?: string[]
  addedDeferredTools?: string[]
  removedDeferredTools?: string[]
  runtimeRequirements?: { schemaVersion: 2; mode: Mode; engine: Instance['engine']; capabilities: string[] }
}

/** @param preview - The signed composition comparison, or its refusal.
 * @param locale - Renderer language.
 * @returns The differences, runtime requirements and cautions shown before confirmation.
 */
export function previewCard(preview: SwitchPreview, locale: LauncherLocale = 'zh') {
  const runtime = preview.runtimeRequirements
  return {
    allowed: preview.allowed,
    exclusions: preview.mutualExclusions.map(packs => packs.join(' ↔ ')),
    warnings: preview.warnings.map(code => code === 'DEVELOPER_GRANT_REQUIRED' ? developerNotice(locale) : launcherMessage(code, locale)),
    runtime: runtime && [runtime.mode === 'oci' ? 'OCI · ' + runtime.engine : localize(locale, ['Native Linux', 'Linux 原生']),
      ...runtime.capabilities.map(id => capabilityName(id, locale))],
    differences: [
      { kind: 'packs', label: localize(locale, ['Packs', '整合包']), added: preview.addedPacks ?? [], removed: preview.removedPacks ?? [] },
      { kind: 'tools', label: localize(locale, ['Tools', '工具']), added: preview.addedTools ?? [], removed: preview.removedTools ?? [] },
      { kind: 'deferred', label: localize(locale, ['Deferred tools', '延迟挂载工具']),
        added: preview.addedDeferredTools ?? [], removed: preview.removedDeferredTools ?? [] },
    ],
  }
}

const operationStates = {
  pending: { active: true, message: ['Pack switch queued.', '切换已排队。'] },
  freezing: { active: true, message: ['Pausing new tasks and checking whether the workbench is idle.', '正在暂停新任务并检查工作台是否空闲。'] },
  stopping: { active: true, message: ['Stopping the previous instance and checking cleanup.', '正在停止旧实例并核对清理结果。'] },
  switching: { active: true, message: ['Applying the confirmed packs.', '正在应用已确认的整合包。'] },
  starting: { active: true, message: ['Starting and checking the new instance.', '正在启动并验证新实例。'] },
  completed: { active: false, message: ['Pack switch complete. The instance is running with the new packs.', '切换完成，实例已使用新的整合包启动。'] },
  'rejected-busy': { active: false, message: [
    'The workbench is busy. Wait for tasks, tools and workflows to finish, then preview and confirm the switch again.',
    '工作台有任务在运行。请等待任务、工具和工作流结束，再重新预览并确认。',
  ] },
  'rolled-back': { active: false, message: [
    'The new deployment failed to start. The previous packs were restored. Check the startup log and run the environment check before switching again.',
    '新部署启动失败，实例已使用原整合包恢复。再次切换前，请查看启动日志并重新运行环境体检。',
  ] },
  'manual-recovery-required': { active: false, message: [
    'The pack switch needs manual recovery. Follow these steps to check the instance.',
    '切换需要人工恢复。请按以下步骤核对实例。',
  ] },
} as const
export type SwitchOperation = { operationId: string; state: keyof typeof operationStates; reason?: string }

/** @param left - Selected pack IDs.
 * @param right - Saved pack IDs.
 * @returns Whether the two selections contain the same packs regardless of display order.
 */
export function samePacks(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every(id => right.includes(id))
}

/** @param saved - Last settings read from the launcher.
 * @param draft - Visible editor values, possibly still showing a failed switch target.
 * @param operation - Latest switch status, absent after reopening the desktop.
 * @returns Settings to authorize and whether they must be saved first, or null for unsafe recovery.
 */
export function startPlan(saved: Instance | undefined, draft: Instance, operation?: SwitchOperation) {
  if (operation?.state === 'manual-recovery-required') {
    if (operation.reason !== 'DEVELOPER_GRANT_REQUIRED' || saved?.id !== draft.id
      || !saved.packs.includes('gis-pack-geoai-dev')) return null
    return { row: saved, save: false, recovery: true }
  }
  const dirty = !saved || saved.id !== draft.id || saved.mode !== draft.mode || saved.engine !== draft.engine
    || !samePacks(draft.packs, saved.packs)
  return { row: draft, save: dirty, recovery: false }
}

const recoveryReasons: Readonly<Record<string, Copy>> = {
  FREEZE_UNCONFIRMED: ['Could not confirm that the previous instance stopped accepting tasks.', '无法确认旧实例已暂停接收任务。'],
  CHECK_PREVIOUS_CLEANUP: ['Could not confirm cleanup of the previous instance.', '无法确认旧实例已清理。'],
  CHECK_TARGET_CLEANUP: ['Could not confirm cleanup of the target instance.', '无法确认目标实例已清理。'],
  CHECK_ROLLBACK_CLEANUP: ['Could not confirm cleanup of the rollback instance.', '无法确认回滚实例已清理。'],
  DEVELOPER_GRANT_REQUIRED: ['Restoring the previous GeoAI development pack requires a new one-time authorization.', '恢复原 GeoAI 开发包需要新的单次授权。'],
  ROLLBACK_FAILED: messages.ROLLBACK_FAILED,
  CHECK_SWITCH_JOURNAL: messages.CHECK_SWITCH_JOURNAL,
  CHECK_INSTANCE_CONFIG: ['Could not confirm the instance settings.', '无法核对实例配置。'],
  SWITCH_INTERRUPTED: ['The switch was interrupted. The final deployment still needs verification.', '切换中断，最终部署状态待核对。'],
}

/** @param operation - Latest observation for the accepted operation ID.
 * @param locale - Renderer language.
 * @returns Polling eligibility, feedback and any required recovery steps.
 */
export function operationCard(operation: SwitchOperation, locale: LauncherLocale = 'zh') {
  const recovery = operation.state === 'manual-recovery-required'
  const state = operationStates[operation.state]
  const rollingBack = state.active && operation.reason === 'TARGET_START_FAILED'
  const reason = recovery && operation.reason ? lookup(recoveryReasons, operation.reason) : undefined
  return {
    active: state.active,
    message: localize(locale, rollingBack ? [
      'The new deployment failed to start. Restoring the previous packs and instance.',
      '新部署启动失败，正在恢复原整合包与实例。',
    ] : state.message),
    recovery,
    reason: reason ? localize(locale, reason) : '',
    checklist: recovery ? [
      localize(locale, ['Keep the workspace and switch record. Use the operation ID to check the instance log, target packs and last verified deployment.',
        '保留工作区和切换记录。用操作 ID 核对实例日志、目标整合包和最后确认的部署。']),
      localize(locale, ['Check for remaining processes and OCI containers from the previous, target and rollback instances. Confirm they were cleaned up.',
        '检查旧实例、目标实例及回滚实例的残留进程和 OCI 容器，确认它们已清理。']),
      localize(locale, ['Check the saved instance settings and trusted release before starting again. Restoring a GeoAI development pack requires a new one-time authorization.',
        '核对保存的实例配置和可信发行版。如需恢复 GeoAI 开发包，重新取得单次授权。确认状态后再启动。']),
    ] : [],
  }
}

/** @param operation - The latest status returned by switch-packs or operation-status.
 * @returns The next observation, or the existing terminal result without another IPC call.
 */
export function pollOperation(operation: SwitchOperation): Promise<SwitchOperation> {
  return operationStates[operation.state].active ? send({ action: 'operation-status', operationId: operation.operationId })
    : Promise.resolve(operation)
}

function count(value: number | null | undefined, locale: LauncherLocale, suffix = '') {
  return value != null && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN') + suffix
    : localize(locale, ['Not reported', '未上报'])
}

/** Render the shared ledger without inferring tokens from charges or imposing local caps.
 * @param usage - Counters supplied by the host.
 * @param locale - Renderer language.
 * @returns Metric labels, budget text and exceptional states.
 */
export function usageCard(usage: Usage, locale: LauncherLocale = 'zh') {
  const { promptTokens, completionTokens, totalTokens, committed, budgetCap, pending, overruns, failed } = usage
  const total = totalTokens ?? (promptTokens != null && completionTokens != null ? promptTokens + completionTokens : undefined)
  const metrics = [
    ['Requests', '请求', usage.requests], ['Prompt', '提示', promptTokens],
    ['Completion', '生成', completionTokens], ['Total tokens', '总 Token', total],
  ] as const
  const budget = count(committed, locale) + (budgetCap === null
    ? localize(locale, [' · No cap', ' · 未设上限']) : ' / ' + count(budgetCap, locale))
  return {
    metrics: Object.fromEntries(metrics.map(([en, zh, value]) => [localize(locale, [en, zh]), count(value, locale)])),
    budget: localize(locale, ['Committed ', '已占用 ']) + budget + localize(locale, [' (billionths of a currency unit)', '（十亿分之一货币单位）']),
    warnings: [
      ...(failed ? [localize(locale, ['Could not write the ledger. Check disk space and permissions.', '账本写入失败，请检查磁盘和权限'])] : []),
      ...(pending ? [count(pending, locale) + localize(locale, [' pending', ' 笔待结算'])] : []),
      ...(overruns ? [count(overruns, locale) + localize(locale, [' beyond the reserved amount', ' 笔超出费率预留'])] : []),
      ...(budgetCap !== null && committed >= budgetCap ? [localize(locale, ['The host budget cap has been reached.', '已达宿主预算上限'])] : []),
    ],
  }
}

const hints: Readonly<Record<string, Copy>> = {
  node: ['Install Node.js 24.9 or later.', '安装 Node.js 24.9 或更高版本'],
  platform: ['Use x64 or arm64 Linux, Windows or macOS.', '使用 x64 或 arm64 的 Linux、Windows 或 macOS'],
  disk: ['Free space on the instance disk.', '释放实例所在磁盘的空间'],
  python: ['Install Python 3.13 or later with SQLite and verify the approved interpreter and its expected digest.',
    '安装包含 SQLite 的 Python 3.13 或更高版本，核对受信解释器及其 SHA-256 固定摘要'],
  bwrap: ['Install bubblewrap and enable user namespaces.', '安装 bubblewrap 并启用用户命名空间'],
  gdal: ['Install GDAL bindings for system Python, vector and raster drivers, and the PROJ database.',
    '为系统 Python 安装 GDAL 绑定、矢量与栅格驱动及 PROJ 数据库'],
  gdal_translate: ['Install gdal_translate on the host for command-line raster conversion.', '宿主机命令行栅格转换需要 gdal_translate'],
  xpra: ['Install Xpra for interactive QGIS windows.', 'QGIS 交互窗口需要 Xpra'],
  'xpra-html5': ['Install the Xpra HTML5 client for interactive QGIS in the browser.', '浏览器交互查看 QGIS 需要 Xpra HTML5 客户端'],
  wsl2: ['Run wsl --install, enable virtualization and set WSL2, or start a Linux VM.',
    '执行 wsl --install，启用虚拟化并设置 WSL2，或启动 Linux 虚拟机'],
  'oci-worker': ['Import the approved CPU image and check GDAL and PROJ in the container sandbox.',
    '导入受信的 CPU 镜像，确认容器沙箱中的 GDAL 和 PROJ 可用'],
  'worker.gdal_translate': ['Install gdal_translate for the native QGIS worker to enable raster clipping.',
    '为原生 QGIS 工作进程安装 gdal_translate，以启用栅格裁剪'],
}

const capabilityHint: Readonly<Record<string, Copy>> = {
  PACK_NOT_SELECTED: ['Select a pack that provides this capability and rerun the environment check.', '请选择提供此功能的整合包并重新运行环境体检'],
  CORE_RUNTIME_UNAVAILABLE: ['Check the Python, GDAL and PROJ runtimes and rerun the environment check.', '请核对 Python、GDAL 和 PROJ 运行环境并重新运行环境体检'],
  SANDBOX_UNAVAILABLE: ['Check the selected sandbox and resolve the required environment checks.', '请检查所选沙箱并处理环境体检列出的必需项'],
  QGIS_RUNTIME_UNAVAILABLE: ['Install a supported QGIS processing runtime in the worker environment.', '请在工作进程环境中安装受支持的 QGIS 处理运行环境'],
  QGIS_VIEWER_UNAVAILABLE: ['Install Xpra and its HTML5 client for interactive QGIS viewing.', '请安装 Xpra 和 HTML5 客户端以交互查看 QGIS'],
  CPU_WORKER_UNAVAILABLE: ['Check the CPU worker and its Python, GDAL and PROJ dependencies in the sandbox.', '请检查沙箱中的 CPU 工作进程及其 Python、GDAL 和 PROJ 依赖'],
  GPU_WORKER_UNAVAILABLE: ['Select OCI, import the approved GPU image and verify CUDA device access in the local engine.',
    '请选择 OCI，导入受信的 GPU 镜像，并核对本地引擎对 CUDA 设备的访问'],
  OCI_NOT_PROBED: ['Select OCI and rerun the environment check to verify the container engine.', '请选择 OCI 并重新运行环境体检，以校验容器引擎'],
  DEV_AUTHORIZATION_REQUIRED: ['Select the development pack and authorize its use for this launch.', '请选择开发包并为本次启动单独授权'],
}

const doctorFallback = ['Review the environment checks and verify the selected runtime before retrying.',
  '请核对环境体检结果并确认所选运行环境后再试'] as const
const fixLabels: Readonly<Record<string, string>> = {
  'Inspect architecture': '检查系统架构', 'Inspect available space': '检查可用空间',
  'Credential Manager': '凭据管理器', Keychain: '钥匙串', 'Create Linux VM': '创建 Linux 虚拟机',
}

const brokerStates: Record<BrokerStatus, { label: Copy; tone: string }> = {
  ready: { label: ['Ready', '就绪'], tone: 'ok' },
  busy: { label: ['Capacity exhausted', '容量耗尽'], tone: 'danger' },
  quarantine_blocked: { label: ['Blocked by quarantined leases', '隔离租约阻止启动'], tone: 'danger' },
  uninitialized: { label: ['Uninitialized', '未初始化'], tone: 'warn' },
  read_error: { label: ['Could not read Broker status', '无法读取资源代理状态'], tone: 'warn' },
}

function brokerBlockerCode(report: Doctor): 'BROKER_QUARANTINED' | 'BROKER_EXHAUSTED' | undefined {
  const code = lookup(report.capabilities, 'core_vector_table')?.reason.code
  if (code === 'BROKER_QUARANTINED' || code === 'BROKER_EXHAUSTED') return code
  if (report.broker?.status === 'quarantine_blocked') return 'BROKER_QUARANTINED'
  if (report.broker?.status === 'busy' || report.broker?.availableRamMiB === 0) return 'BROKER_EXHAUSTED'
}

function brokerCard(broker: BrokerHealth, locale: LauncherLocale) {
  const state = broker.status && lookup(brokerStates, broker.status)
  const metrics: [Copy, number | null, string?][] = [
    [['Available RAM', '可用内存'], broker.availableRamMiB, ' MiB'],
    [['Locked RAM', '锁定内存'], broker.lockedRamMiB, ' MiB'],
    [['Active leases', '活动租约'], broker.active],
    [['Quarantined leases', '隔离租约'], broker.quarantined],
    [['Stale leases', '陈旧租约'], broker.stale],
    [['Orphaned leases', '孤立租约'], broker.orphaned],
  ]
  if (broker.totalRamMiB != null) metrics.splice(2, 0, [['Total RAM', '总内存'], broker.totalRamMiB, ' MiB'])
  return {
    statusLabel: localize(locale, state ? state.label : ['Status unavailable', '状态未上报']),
    tone: state ? state.tone : 'warn',
    metrics: metrics.map(([label, value, unit]) => [localize(locale, label), count(value, locale, unit)]),
    recovery: {
      instruction: localize(locale, [
        'For offline lease recovery, follow the operator guide on the Linux host. From a trusted source checkout, use broker-cli.ts to inspect leases after replacing <BROKER_DB> with the configured database path.',
        '请在 Linux 宿主上按操作手册离线恢复租约。将 <BROKER_DB> 替换为实际配置的数据库路径，再从可信源码工作区使用 broker-cli.ts 检查租约',
      ]),
      guide: 'docs/gis/operations.zh.md#recover-broker-leases',
      command: 'pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json',
    },
  }
}

function doctorHintDetail(hint: DoctorHint, locale: LauncherLocale, hasBroker: boolean) {
  switch (hint.code) {
    case 'FAKE_IP_PROXY_DETECTED':
      return localize(locale, ['Suspected proxy synthetic address. Stop retrying until the proxy DNS configuration is corrected.',
        '疑似代理合成地址。请停止重试，先修正代理的 DNS 配置。'])
    case 'RESOURCE_BROKER_CAPACITY': {
      const { available, total, staleLeases } = hint
      const cpu = `${count(available.cpuThreads, locale)}/${count(total.cpuThreads, locale)}`
      const ram = `${count(available.ramMiB, locale)}/${count(total.ramMiB, locale)} MiB`
      const capacity = localize(locale, [`The broker has ${cpu} CPU threads and ${ram} RAM available.`,
        `资源代理可用容量为 ${cpu} 个 CPU 线程、${ram} 内存。`])
      return hasBroker || staleLeases === 0 ? capacity : capacity + localize(locale, [
        ` Review stale leases (${count(staleLeases, locale)}) before retrying resource-intensive tasks.`,
        ` 陈旧租约数为 ${count(staleLeases, locale)}。请先核查租约，再重试资源密集型任务。`,
      ])
    }
    case 'RESOURCE_BROKER_INSPECTION_UNAVAILABLE':
      return localize(locale, ['Broker capacity could not be inspected. Check the broker ledger before retrying resource-intensive tasks.',
        '无法读取资源代理容量。请先核查资源账本，再重试资源密集型任务。'])
  }
}

/** Include the selected engine even when a different installed engine passes the host check.
 * @param report - Live gis-doctor result.
 * @param engine - Selected OCI runtime.
 * @param locale - Renderer language.
 * @returns Localized readiness, checks, read-only Broker metrics and remediation.
 */
export function doctorCard(report: Doctor, engine: Instance['engine'], locale: LauncherLocale = 'zh') {
  const { checks, os, arch, mode, node, freeBytes, engines } = report
  const local = os === 'linux'
  const issues: { required: boolean; hint: string; remediation: Remediation[] }[] = []
  const fixCommands = (commands: Remediation[] | undefined) => (commands ?? []).map(fix => ({
    ...fix, label: locale === 'zh' ? lookup(fixLabels, fix.label) ?? fix.label : fix.label,
  }))
  for (const check of checks) {
    if (check.ok || ['engine', 'vm'].includes(check.name)) continue
    let hint = lookup(hints, check.name) ?? doctorFallback
    if (check.name === 'keyring') {
      hint = local ? credentialStoreFix['secret-service'] : os === 'win32'
        ? ['Sign in to Windows interactively, then set the system credential in Windows Credential Manager.',
          '交互登录 Windows 后，通过系统凭据设置将密钥保存到 Windows 凭据管理器']
        : credentialStoreFix.keychain
    } else if (mode === 'native' && !local && ['bwrap', 'gdal'].includes(check.name)) {
      hint = messages.USE_OCI
    }
    issues.push({ required: check.required ?? true, hint: localize(locale, hint), remediation: fixCommands(check.remediation) })
  }
  const selected = engines.find(row => row.engine === engine)
  if (mode === 'oci' && !selected?.ready) {
    const name = engine === 'docker' ? (local ? 'Docker' : 'Docker Desktop') : 'Podman'
    const hint = !selected?.installed ? localize(locale, ['Install ' + name + ' and add its CLI to PATH.', '安装 ' + name + ' 并将命令行工具加入 PATH'])
      : local ? localize(locale, ['Start ' + name + ' and check user permissions.', '启动 ' + name + ' 并检查用户权限'])
        : engine === 'docker' ? localize(locale, ['Switch Docker Desktop to Linux container mode.', '切换 Docker Desktop 到 Linux 容器模式'])
          : localize(locale, ['Run podman machine start.', '执行 podman machine start'])
    const remediation = selected?.remediation ?? checks.find(check => check.name === 'vm')?.remediation
    issues.push({ required: true, hint, remediation: fixCommands(remediation) })
  }
  const brokerBlocker = brokerBlockerCode(report)
  const ready = report.ready && !brokerBlocker && issues.every(issue => !issue.required)
  const degraded = report.degraded || issues.some(issue => !issue.required)
  const status: Readiness = ready ? degraded ? 'degraded' : 'ready' : 'blocked'
  return {
    ready, degraded, ...readinessBadge(status, locale),
    brokerBlocker,
    broker: report.broker ? brokerCard(report.broker, locale) : undefined,
    capabilities: Object.entries(report.capabilities).map(([id, { status, reason }]) => ({
      id, label: capabilityName(id, locale), ...readinessBadge(status, locale),
      remediation: status === 'ready' ? '' : localize(locale,
        lookup(capabilityHint, reason.code) ?? lookup(messages, reason.code) ?? doctorFallback),
    })),
    checks: checks.map(check => ({ name: check.name, ...checkBadge(check, locale) })),
    detail: [os === 'win32' ? 'Windows' : os === 'darwin' ? 'macOS' : os, arch,
      mode === 'oci' ? 'OCI' : localize(locale, ['Native', '原生']), 'Node.js ' + node,
      (freeBytes / 2 ** 30).toFixed(1) + localize(locale, [' GiB available', ' GiB 可用']),
      ...(report.hints ?? []).map(hint => doctorHintDetail(hint, locale, report.broker != null))].join(' · '),
    actions: [...new Set(issues.map(issue => issue.hint))],
    issues,
  }
}

/** @param card - Environment check for the selected launch configuration, if available.
 * @param row - Launch configuration that determines which capabilities are required.
 * @param failure - Latest failed check, retained until a check returns a report.
 * @param locale - Renderer language.
 * @returns A launch blocker with its action, or undefined when the check has no blocking result.
 */
export function doctorBlocker(card: ReturnType<typeof doctorCard> | undefined, row: Instance,
  failure: { error: unknown } | undefined, locale: LauncherLocale = 'zh') {
  if (failure) return {
    kind: 'retry' as const,
    text: localize(locale, ['The environment check failed. ', '环境体检失败。']) + launcherMessage(failure.error, locale),
    action: localize(locale, ['Retry environment check', '重试环境体检']),
  }
  if (!card) return {
    kind: 'retry' as const,
    text: localize(locale, ['Check this configuration before launch.', '启动前请检查当前配置']),
    action: localize(locale, ['Retry environment check', '重试环境体检']),
  }
  if (card.brokerBlocker) return {
    kind: 'details' as const,
    text: localize(locale, messages[card.brokerBlocker]),
    action: localize(locale, ['View environment check', '查看环境体检']),
  }
  const requiredCapability = card.capabilities.find(tier => tier.status === 'blocked' && (tier.id === 'core_vector_table'
    || (row.mode === 'oci' && tier.id === 'oci_sandbox') || (row.packs.includes('gis-pack-geoai-dev') && tier.id === 'geoai_cpu')))
  if (card.ready && !requiredCapability) return
  const hint = card.issues.find(issue => issue.required)?.hint
    ?? requiredCapability?.remediation
    ?? localize(locale, ['Review the environment check and resolve the required items.', '请打开环境体检，处理列出的必需项'])
  return {
    kind: 'details' as const,
    text: localize(locale, ['The workbench environment is not ready. ', '工作台环境尚未就绪。']) + hint,
    action: localize(locale, ['View environment check', '查看环境体检']),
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
export function send(request: { action: 'status' }): Promise<Status>
export function send(request: { action: 'credential-status' | 'init-credential' }): Promise<Credential>
export function send(request: { action: 'get-policy' } | Extract<Command, { action: 'update-policy' }>): Promise<SavedPolicy>
export function send(request: PackSwitchRequest & { action: 'preview-pack-switch' }): Promise<SwitchPreview>
export function send(request: (PackSwitchRequest & { action: 'switch-packs' }) | { action: 'operation-status'; operationId: string }): Promise<SwitchOperation>
export function send(request: { action: 'gis-doctor'; mode: Mode; engine?: Instance['engine']; packs?: string[] }): Promise<Doctor>
export function send(request: { action: 'configure'; policy: InitialPolicy }): Promise<{ configured: true }>
export function send(request: { action: 'probe'; model: string; live: boolean }): Promise<Probe>
export function send(request: { action: 'verify' | 'start'; id: string; authorizeGeoaiDev: boolean }): Promise<{ digest?: string }>
export function send(request: Command): Promise<unknown>
export function send(request: Command): Promise<unknown> {
  return window.__TAURI__.core.invoke('launcher', { request })
}
