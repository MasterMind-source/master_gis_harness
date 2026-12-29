/** Audit GIS packages and root library payloads, including job-file workers. Run with Node 24. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
import { verifyGisLibrary } from './verify-gis-library.ts'

const root = join(import.meta.dirname, '../packages/gis')
const library = join(import.meta.dirname, '../lib')
const runner = '@deepseek-ai/dsh-gis-sandbox-runner'
const read = (path: string) => readFileSync(join(root, path), 'utf8')
interface Issue { file: string; line: number; kind: string }
const issues: Issue[] = []
const workers: [string, boolean][] = []
const audited: string[] = []
const trusted: string[] = []
const extensionAuditFile = 'agent-plugin-creation/src/extension-audit.ts'
const extensionAuditCall = "promisify(execFile)(extensionPython(), ['-I', '-S', '-B', ...args], "
  + '{ env: windows ? { SystemRoot: process.env.SystemRoot } : {}, windowsHide: true, '
  + "timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 20 })"
const extensionAuditArgs = [
  "const args = [join(import.meta.dirname, '../host/audit.py'), snapshotDirectory, entry, name]",
  "const windows = process.platform === 'win32'",
  "if (windows) { const hardware = import.meta.resolve('@deepseek-ai/dsh-gis-sandbox-runner/hardware') "
    + "args.unshift(fileURLToPath(new URL('../host/extension.py', hardware)), '--audit') args.push(manifestSha) }",
]
const credentialFile = 'launcher-core/src/credentials.ts'
const credentialCall = 'host.spawn(command.file, command.args, { env: hostEnv(), windowsHide: true, '
  + "timeout: 5000, killSignal: 'SIGKILL', stdio: reading ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'ignore'], })"
const credentialCommands = 'function nativeStore(host: CredentialHost, backend: CredentialBackend, target = windowsTarget): NativeStore { '
  + "if (backend === 'secret-service') { const file = '/usr/bin/secret-tool' const entry = ['service', service, 'account', account] "
  + "return { read: { file, args: ['lookup', ...entry] }, write: { file, args: ['store', '--label=GIS Launcher (DeepSeek)', ...entry] }, } } "
  + "const file = host.python() const windows = backend === 'credential-manager' "
  + "const flags = ['-I', '-B', '-S', '-c', windows ? windowsScript : macScript] const entry = windows ? [target] : [service, account] "
  + "return { read: { file, args: [...flags, 'read', ...entry] }, write: { file, args: [...flags, 'write', ...entry] }, } }"
const hardwareFile = 'sandbox-runner/hardware/index.mjs'
// Copy into private storage in a separate process to preserve SQLite's POSIX locks.
const brokerCopy = "spawnSync('/bin/cp', ['-P', ...files, scratch], { stdio: 'ignore', env: {} })"
const storageEnv = 'env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, shell: false,'
const hardwarePrivateCall = "spawnSync(trustedPython, ['-I', '-B', '-S', privateHelper, '--private'], "
  + `{ ${storageEnv} input: Buffer.concat([line, data]), timeout: 15000, killSignal: 'SIGKILL', maxBuffer: limit + 1024, })`
const assetStorageFile = 'asset-registry/src/storage.ts'
const assetStorageCall = "spawnSync(python, ['-I', '-B', '-S', helper], "
  + `{ ${storageEnv} input: Buffer.concat([header, data]), timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: maxBytes + 1024, })`
const privateCalls = new Map([
  [assetStorageFile, [assetStorageCall]],
  [hardwareFile, [hardwarePrivateCall, "spawn(python, ['-I', '-B', '-S', privateHelper, '--pin'], "
    + `{ ${storageEnv} stdio: 'pipe', })`]],
  [credentialFile, [credentialCall]],
  ['sandbox-runner/src/extension-files.ts', ["spawnSync(extensionPython(), ['-I', '-B', '-S', helper], "
    + `{ ${storageEnv} input: Buffer.concat([header, data]), timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: maxBytes + 1024, })`]],
])
// The installed release verifier and compiler use verified paths and a controlled environment.
const packCompilerEnv = '{ ...hostEnv(), GIS_PACK_CONFIG: configPath, '
  + 'GIS_TRUSTED_DEV_EXTENSIONS: devExtensions && JSON.stringify(devExtensions) }'
const packSwitchFile = 'launcher-core/src/pack-switch.ts'
const packSwitchCall = "execFileSync(process.execPath, ['--no-global-search-paths', "
  + "join(runtime, 'packages/gis/bundle-manifest/compile.mjs'), '--compose', ...packs, "
  + "...packs.includes(developer) ? ['--authorize-geoai-dev'] : []], "
  + "{ cwd: runtime, env: hostEnv(), encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 30_000, })"
const launcherReleaseCalls = new Map([
  ['launcher-core/src/packs.ts', [
    "execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler), '--pack-options'], "
      + '{ ...opts, cwd: runtime, env: hostEnv() })',
    "execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler), "
      + "'--patch', ...choices, ...authorize ? ['--authorize-geoai-dev'] : [], "
      + "...devExtensions ? ['--trusted-dev-extensions'] : []], "
      + '{ ...opts, cwd: runtime, env: ' + packCompilerEnv + ' })',
  ]],
  [packSwitchFile, [packSwitchCall]],
  ['launcher-core/src/release.ts', [
    'execFileSync(trustedPython(), '
      + "['-I', '-B', '-S', '-c', inspect, join(runtime, 'scripts/gis-pack'), join(root, 'balanced')], "
      + "{ cwd: runtime, env: { ...hostEnv(), GIS_PACK_NODE: process.execPath }, stdio: 'pipe', timeout: 60_000, windowsHide: true })",
  ]],
])
const containersFile = 'launcher-core/src/containers.ts'
const containerCalls: [string, string] = [
  "execFileSync(trustedPython(), ['-I', '-B', helper, ...args], { env: ociEnv(), timeout: 45_000, "
    + "killSignal: 'SIGKILL', maxBuffer: 16_384, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], })",
  "execFileSync(cli, [...prefix, ...args], { env, timeout: 15_000, killSignal: 'SIGKILL', "
    + "maxBuffer: 2 ** 20, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })",
]
const doctorFile = 'launcher-core/src/doctor.ts'
const supervisorFile = 'launcher-core/src/supervisor.ts'
const taskkillCall = "promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], "
  + '{ env: hostEnv(), windowsHide: true, timeout: 10_000 })'
const brokerFile = 'sandbox-runner/src/resource-broker.ts'
const brokerCli = 'sandbox-runner/src/broker-cli.ts'
const brokerOciCall = "execFileSync(engine, [local, 'container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', filter], "
  + "{ encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 8192, "
  + "env: { HOME, PATH, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], })"
const brokerOciSetup = [
  "const engine = select(values, 'oci-engine', ['podman', 'docker'])",
  String.raw`if (!/^[a-zA-Z0-9][\w.-]{0,127}$/u.test(container)) { `
    + "throw new CliError('USAGE', 'Use the full container ID or exact container name from the launch record.') }",
  "const socket = engine === 'docker' ? requireValue(values, 'oci-socket') : undefined",
  'if (socket !== undefined && (!isAbsolute(socket) || !statSync(socket, { throwIfNoEntry: false })?.isSocket())) { '
    + "throw new CliError('RUNTIME_CHECK_FAILED', 'Use the local Docker Unix socket from the launch record.') }",
  "const local = socket ? `--host=unix://${socket}` : '--remote=false'",
  'const filter = /^[a-f0-9]{64}$/u.test(container) ? `id=${container}` : '
    + "`name=^/?${container.replaceAll('.', '\\\\.')}$`",
  'let found',
]
const qgisProbeArgs = [
  '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
  '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp', '--clearenv',
  '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'QT_QPA_PLATFORM', 'offscreen', '--setenv', 'HOME', '/tmp',
  '--remount-ro', '/', '--chdir', '/tmp', '--', '/usr/bin/python3', '-I', '-B', '-c',
  `from qgis.PyQt.QtCore import QSize
from qgis.PyQt.QtGui import QColor
from qgis.core import (QgsApplication, QgsFeature, QgsGeometry, QgsMapRendererSequentialJob,
                       QgsMapSettings, QgsRectangle, QgsVectorLayer)
QgsApplication.setPrefixPath('/usr', True)
app = QgsApplication([], False)
app.initQgis()
layer = QgsVectorLayer('Point?crs=EPSG:4326', 'probe', 'memory')
assert layer.isValid()
feature = QgsFeature()
feature.setGeometry(QgsGeometry.fromWkt('POINT(0 0)'))
assert layer.dataProvider().addFeatures([feature])[0]
layer.updateExtents()
layer.renderer().symbol().setColor(QColor('black'))
settings = QgsMapSettings()
settings.setLayers([layer])
settings.setDestinationCrs(layer.crs())
settings.setExtent(QgsRectangle(-1, -1, 1, 1))
settings.setOutputSize(QSize(32, 32))
settings.setBackgroundColor(QColor('white'))
job = QgsMapRendererSequentialJob(settings)
job.start()
job.waitForFinished()
image = job.renderedImage()
assert image.size() == QSize(32, 32) and not job.errors()
assert image.pixelColor(16, 16) != QColor('white')
print('gis-pyqgis-render-ok')`,
]
const desktopFile = 'qgis-studio/src/mode-a.ts'
const desktopCall = "spawn('/usr/bin/python3', ['-I', '-B', launcher, binding.python, "
  + 'binding.workspaceRoot, binding.projectPath, String(lease.privateCopyPath), ...args], '
  + "{ cwd: directory, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })"
const browserFile = 'qgis-studio/src/isolated-browser-bridge.ts'
const browserCall = "spawn('/usr/bin/bwrap', args, { "
  + "cwd: '/', detached: true, env: { PATH: env.PATH, LANG: env.LANG }, stdio: ['pipe', 'pipe', 'ignore'], })"
// The browser builds mutable argv locally. Review every statement, including the pipe mapping and environment.
const browserLaunch = [
  "if (process.platform !== 'linux') throw unavailable()",
  "const args = [ '--unshare-all', '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', "
    + "'--die-with-parent', '--cap-drop', 'ALL', '--clearenv', '--ro-bind', '/usr', '/usr', "
    + "'--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', "
    + "'--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind-try', '/etc/fonts', '/etc/fonts', "
    + "'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--tmpfs', '/work', "
    + "'--perms', '0700', '--dir', '/work/runtime', '--chdir', '/work', '--remount-ro', '/', ]",
  "const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/work', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/work/runtime', "
    + "XDG_CONFIG_HOME: '/work/config', XDG_CACHE_HOME: '/work/cache', XDG_DATA_HOME: '/work/data', }",
  "for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value)",
  "args.push('--', '/bin/sh', '-c', 'exec \"$@\" 3<&0 4>&1 </dev/null >/dev/null', 'browser', "
    + "'/usr/lib/chromium/chromium', '--headless', '--remote-debugging-pipe', '--user-data-dir=/work/profile', "
    + "'--disk-cache-dir=/work/cache', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', "
    + "'--disable-extensions', '--disable-sync', '--disable-breakpad', '--password-store=basic', 'about:blank')",
  'return ' + browserCall,
]
const helperPaths = new Map([
  [desktopFile, ['launcher', "join(import.meta.dirname, '../../sandbox-runner/host/desktop_isolation.py')"]],
  [assetStorageFile, ['helper', "fileURLToPath(new URL('../host/extension.py', hardwareEntry()))"]],
  [containersFile, ['helper', "fileURLToPath(new URL('../host/runner.py', hardware))"]],
  [hardwareFile, ['privateHelper', "fileURLToPath(new URL('../host/files.py', import.meta.url))"]],
  ['sandbox-runner/src/extension-files.ts', ['helper', "fileURLToPath(new URL('../host/extension.py', import.meta.url))"]],
])
// Reviewed host commands manage fixed services. Each site may occur only once.
const hostCalls = new Map([
  ...launcherReleaseCalls,
  ...privateCalls,
  [extensionAuditFile, [extensionAuditCall]],
  ['asset-registry/src/sanitize.ts', ["execFile(hostPython(), ['-IB', xmlHelper, extension],"]],
  [assetStorageFile, ["spawn(hostPython(), ['-IBc', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],", assetStorageCall]],
  // Processing parses signed bytes from stdin. Only a sandbox worker loads the artifact.
  ['ext-qgis-processing/src/custom.ts', ["execFile('/usr/bin/python3', ['-I', '-B', '-S', audit, kind], "
    + '{ env: {}, signal, timeout: 5000, maxBuffer: 1024 }, (cause, stdout) =>']],
  [hardwareFile, ['spawnSync(command, args,', brokerCopy, ...privateCalls.get(hardwareFile) ?? []]],
  [brokerCli, [brokerOciCall]],
  ['sandbox-runner/src/gpu-telemetry.ts', ["execFileSync('nvidia-smi', args,"]],
  [containersFile, containerCalls],
  [doctorFile, ['spawnSync(command, args,']],
  [supervisorFile, [taskkillCall, 'spawn(process.execPath, args,']],
  ['qgis-studio/src/assets.ts', ["execFile(process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3', "
    + "['-IB', helper, root, join(registry, '../host')], "
    + "{ signal: options.signal, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 },"]],
  ['qgis-studio/src/lock.ts', ["spawn(binding.python, ['-I', '-B', '-S', '-c', code],"]],
  ['qgis-studio/src/mode-a-probe.ts', ["execFile(path, ['--version'], { "
    + "cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', "
    + "timeout: 1000, maxBuffer: 4096, killSignal: 'SIGKILL', },"]],
  [desktopFile, [desktopCall]],
  [browserFile, [browserCall]],
  ['qgis-studio/src/worker.ts', ["spawn(binding.python, ['-I', '-B', '-u', script, binding.workspaceRoot, binding.projectPath],"]],
])
const reviewedHostCalls: Issue[] = []

function reviewedImport(file: string, node: ts.Node): boolean {
  if (!ts.isImportDeclaration(node) || !hostCalls.has(file) || node.importClause?.name) return false
  const names = node.importClause?.namedBindings
  if (!names || !ts.isNamedImports(names)) return false
  return names.elements.every(item => !item.propertyName && (item.isTypeOnly
    || hostCalls.get(file)?.some(site => site.startsWith(item.name.text + '('))
    || ((file === extensionAuditFile || file === supervisorFile) && item.name.text === 'execFile')
    || (file === credentialFile && item.name.text === 'spawn')))
}
const packages: { name: string; domain: string; adopted: boolean }[] = []

function brokerSqliteExec(access: ts.PropertyAccessExpression): boolean {
  const call = access.parent
  if (!ts.isCallExpression(call) || call.expression !== access || call.arguments.length !== 1) return false
  const [sql] = call.arguments
  if (!sql) return false
  if (access.getText() === 'this.db.exec') {
    return ts.isStringLiteral(sql) && ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(sql.text)
  }
  if (access.getText() !== 'db.exec') return false
  const recovery = ts.findAncestor(access, ts.isFunctionLike)
  if (recovery && ts.isFunctionDeclaration(recovery) && recovery.name?.text === 'recoverResourceLease') {
    return ts.isStringLiteral(sql) && ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(sql.text)
  }
  const statement = call.parent
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return false
  const block = statement.parent
  const attempt = block.parent
  if (!ts.isTryStatement(attempt) || attempt.tryBlock !== block || !ts.isBlock(attempt.parent)) return false
  const body = attempt.parent
  const constructor = body.parent
  if (!ts.isConstructorDeclaration(constructor) || !ts.isClassDeclaration(constructor.parent)
    || constructor.parent.name?.text !== 'ResourceBroker') return false
  const index = body.statements.indexOf(attempt)
  if (body.statements[index - 2]?.getText() !== 'this.connection = openResourceDatabase(path, false)'
    || body.statements[index - 1]?.getText() !== 'const db = this.db = this.connection.db') return false
  const schema = /^PRAGMA synchronous=FULL;\s+PRAGMA foreign_keys=ON;\s+CREATE TABLE IF NOT EXISTS resource_leases \(/u
  return (ts.isStringLiteral(sql) && sql.text === 'PRAGMA busy_timeout=250')
    || (ts.isTemplateExpression(sql) && schema.test(sql.head.text.trimStart()))
}

function brokerOciProbe(node: ts.CallExpression): boolean {
  const attempt = ts.findAncestor(node.parent, ts.isTryStatement)
  if (!attempt || !ts.isBlock(attempt.parent)) return false
  const { parent: body, tryBlock } = attempt
  return ts.isFunctionDeclaration(body.parent) && body.parent.name?.text === 'checkContainer'
    && body.statements.indexOf(attempt) === brokerOciSetup.length
    && brokerOciSetup.every((text, i) => body.statements[i]?.getText().replace(/\s+/g, ' ') === text)
    && tryBlock.statements.length === 2
    && tryBlock.statements[0]?.getText() === 'const { HOME, PATH, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env'
    && ts.findAncestor(node.parent, ts.isExpressionStatement) === tryBlock.statements[1]
}

function scan(file: string, source: string, violations: Issue[]) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const remaining = new Set(hostCalls.get(file))
  const matched = new Set<ts.Node>()
  const patterns = new Set<string>()
  const imports = new Set<string>()
  const strings = new Map<string, string>()
  const helper = helperPaths.get(file)
  const fixedSites = new Set<'helper' | 'credentials'>()
  let browserBody: ts.Block | undefined
  let checkedQgisProbe: ts.CallExpression | undefined
  let adopted = false
  let hardware = false
  function literal(node: ts.Node): string {
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return strings.get(node.text) ?? ''
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return literal(node.left) + literal(node.right)
    return ''
  }
  function visit(node: ts.Node) {
    const deny = (kind: string) => violations.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind })
    if (file === browserFile && ts.isFunctionDeclaration(node) && node.name?.text === 'launchProcess') {
      const statements = node.body?.statements
      if (browserBody || node.parameters.length || statements?.length !== browserLaunch.length
        || !statements.every((statement, index) => statement.getText().replace(/\s+/g, ' ') === browserLaunch[index])) deny('process')
      else browserBody = node.body
    }
    if (file === doctorFile && !checkedQgisProbe && ts.isCallExpression(node)
      && node.expression.getText() === 'host.run' && node.arguments.length === qgisProbeArgs.length
      && node.arguments.every((arg, index) => ts.isStringLiteralLike(arg) && arg.text === qgisProbeArgs[index])) {
      checkedQgisProbe = node
    }
    if (file === credentialFile && ts.isFunctionDeclaration(node) && node.name?.text === 'nativeStore') {
      if (fixedSites.has('credentials') || node.getText().replace(/\s+/g, ' ') !== credentialCommands) deny('process')
      else fixedSites.add('credentials')
    }
    if (ts.isImportDeclaration(node)) {
      const source = literal(node.moduleSpecifier)
      if (source === runner + '/hardware') hardware = true
      if (source === runner) {
        const names = node.importClause?.namedBindings
        if (names && ts.isNamedImports(names)) for (const item of names.elements) {
          if (node.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword && !item.isTypeOnly &&
            ['runStaged', 'withWorkspace', 'withSandbox', 'withWorkflowSandbox'].includes((item.propertyName ?? item.name).text)) {
            imports.add(item.name.text)
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = node.initializer
      if (helper && node.name.text === helper[0]) {
        if (fixedSites.has('helper') || !(node.parent.flags & ts.NodeFlags.Const) || init.getText() !== helper[1]) deny('process')
        else fixedSites.add('helper')
      }
      if (ts.isRegularExpressionLiteral(init) || (ts.isNewExpression(init) && init.expression.getText() === 'RegExp')) patterns.add(node.name.text)
      if (literal(init)) strings.set(node.name.text, literal(init))
    }
    if (ts.isStringLiteralLike(node) || ts.isBinaryExpression(node)) {
      const text = literal(node)
      const hostImport = text === 'node:child_process' && reviewedImport(file, node.parent)
      if (!hostImport && /^(?:node:)?child_process$|^@deepseek-ai\/dsh-subprocess(?:-|$)|^subprocess$/.test(text)) deny('process')
      // W2 still rejects incompatible values of its legacy configuration field.
      const validation = file === 'ext-qgis-processing/src/index.ts' && ts.isBinaryExpression(node.parent)
        && node.parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken && node.parent.left.getText() === 'config.bubblewrap'
      const probe = file === doctorFile && ts.isCallExpression(node.parent)
        && (node.parent.getText() === "available('/usr/bin/bwrap', '--version')"
          || (text === 'bwrap' && node.parent.expression.getText() === 'check' && node === node.parent.arguments[0])
          || (node.parent === checkedQgisProbe && (node === node.parent.arguments[0] || node === node.parent.arguments[1])))
      const hardwareProbe = file === 'sandbox-runner/hardware/index.mjs' && ts.isCallExpression(node.parent)
        && node.parent.expression.getText() === 'host.run' && node.parent.arguments[0]?.getText() === "'/usr/bin/bwrap'"
        && ((text === '/usr/bin/bwrap' && node.parent.arguments[0] === node)
          || (text === '--unshare-all' && node.parent.arguments[1] === node))
      const description = file === 'sandbox-runner/hardware/index.mjs'
        && ['Passed the bwrap CPU probe', 'The GIS bwrap worker exposes no GPU devices.'].includes(text)
      const browserLiteral = browserBody && ts.findAncestor(node, ts.isBlock) === browserBody
        && (text === '--unshare-all' || text === '/usr/bin/bwrap')
      if (!browserLiteral && !validation && !probe && !hardwareProbe && !description && !ts.isLiteralTypeNode(node.parent)
        && /(?:^|[\s/])bwrap(?:\s|$)|--unshare-all/.test(text)) deny('bwrap')
    }
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'subprocess') deny('process')
    if (file === extensionAuditFile && ts.isIdentifier(node) && node.text === 'execFile' && !ts.isImportSpecifier(node.parent)) {
      // The fixed Host helper parses measured Python sources as ASTs. Payload execution uses the sandbox runner.
      const call = node.parent.parent
      const statement = ts.findAncestor(call.parent, ts.isVariableStatement)
      const block = statement?.parent
      const index = statement && block && ts.isBlock(block) ? block.statements.indexOf(statement) : -1
      if (!ts.isCallExpression(call) || call.getText().replace(/\s+/g, ' ') !== extensionAuditCall
        || !block || !ts.isBlock(block) || index < extensionAuditArgs.length
        || !extensionAuditArgs.every((text, offset) =>
          block.statements[index - extensionAuditArgs.length + offset]?.getText().replace(/\s+/g, ' ') === text)
        || !remaining.delete(extensionAuditCall)) deny('process')
      else reviewedHostCalls.push({ file, line: tree.getLineAndCharacterOfPosition(call.getStart()).line + 1, kind: extensionAuditCall })
    }
    if ((file === browserFile || file === desktopFile) && ts.isIdentifier(node) && node.text === 'spawn'
      && !ts.isImportSpecifier(node.parent) && !matched.has(node.parent)) deny('process')
    if (file === desktopFile && ts.isIdentifier(node) && node.text === 'launcher'
      && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node && ts.isSourceFile(node.parent.parent.parent.parent))
      && !(ts.isArrayLiteralExpression(node.parent) && matched.has(node.parent.parent))) deny('process')
    if (file === credentialFile && ts.isIdentifier(node) && node.text === 'spawn'
      && !ts.isImportSpecifier(node.parent) && !ts.isMethodSignature(node.parent) && !ts.isPropertyAccessExpression(node.parent)
      && !(ts.isTypeQueryNode(node.parent) && node.parent.parent.getText() === 'ReturnType<typeof spawn>')
      && !(ts.isShorthandPropertyAssignment(node.parent) && node.parent.parent.parent.getText()
        === 'local: CredentialHost = { platform: process.platform, python: trustedPython, spawn }')) deny('process')
    if (file === supervisorFile && ts.isIdentifier(node) && node.text === 'execFile' && !ts.isImportSpecifier(node.parent)
      && !(ts.isCallExpression(node.parent) && node.parent.arguments[0] === node && matched.has(node.parent.parent))) deny('process')
    if (file === brokerCli && ts.isIdentifier(node) && node.text === 'execFileSync'
      && !ts.isImportSpecifier(node.parent) && !matched.has(node.parent)) deny('process')
    if (ts.isCallExpression(node) && (ts.isIdentifier(node.expression) || file === credentialFile
      || (file === supervisorFile && ts.isCallExpression(node.expression)))) {
      const call = remaining.size ? node.getText().replace(/\s+/g, ' ') : ''
      const requireExact = file === containersFile || launcherReleaseCalls.has(file)
      const site = [...remaining].find((site) => {
        if (site === browserCall) return call === site && browserBody && node.parent.parent === browserBody
        if (site === desktopCall) return call === site
        if (site === taskkillCall) return call === site && ts.isAwaitExpression(node.parent)
        if (site === brokerOciCall) return call === site && brokerOciProbe(node)
        if (site === brokerCopy) {
          const enclosing = ts.findAncestor(node.parent, ts.isFunctionLike)
          return call === site && enclosing && ts.isFunctionDeclaration(enclosing) && enclosing.name?.text === 'openResourceDatabase'
        }
        if (requireExact || privateCalls.get(file)?.includes(site)) return call === site
        return call.startsWith(site)
      })
      if (site) {
        remaining.delete(site)
        matched.add(node)
        reviewedHostCalls.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind: site })
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      if (['spawn', 'spawnSync', 'subprocess', 'execFile', 'execFileSync', 'execSync', 'fork'].includes(key)
        && !(matched.has(node.parent) && ts.isCallExpression(node.parent) && node.parent.expression === node)) deny('process')
      const sqlite = (file === 'launcher-core/src/ledger.ts' && node.expression.getText() === 'this.#db')
        || (file === brokerFile && ts.isPropertyAccessExpression(node) && brokerSqliteExec(node))
      if (key === 'exec' && !sqlite && !ts.isRegularExpressionLiteral(node.expression) && !patterns.has(node.expression.getText())) deny('process')
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text
      const enclosing = ts.findAncestor(node.parent, ts.isFunctionLike)
      if (imports.has(callee) || enclosing?.parameters.some(({ name, initializer }) =>
        ts.isIdentifier(name) && name.text === callee && initializer && ts.isIdentifier(initializer) && imports.has(initializer.text),
      )) adopted = true
      if (!matched.has(node) && /^(?:spawn|exec|execFile|fork)(?:Sync)?$/.test(callee)) deny('process')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (helper && !fixedSites.has('helper')) violations.push({ file, line: 1, kind: 'missing fixed host helper' })
  if (file === credentialFile && !fixedSites.has('credentials')) {
    violations.push({ file, line: 1, kind: 'missing fixed credential commands' })
  }
  for (const site of remaining) violations.push({ file, line: 1, kind: 'missing host site ' + site })
  return { adopted, hardware }
}

for (const example of ["import {spawn as launch} from 'node:child_process'", "ctx['subprocess'].run()", 'ctx.subprocess.spawn()',
  'execFile("python")', 'require("child_"+"process")', 'x["sp"+"awn"]()', 'ctx.get("subprocess")', 'const cmd = "/usr/bin/bwrap"']) {
  const found: Issue[] = []
  scan('bad.ts', example, found)
  assert.ok(found.length, example)
}
const unexpected: Issue[] = []
scan(doctorFile, `
  import { spawnSync, spawn as extra } from 'node:child_process'
  spawnSync(command, args, {})
  spawnSync(command, args, {})
  available('/usr/bin/bwrap', '--unshare-all')
`, unexpected)
assert.deepEqual(unexpected.map(issue => issue.kind), ['process', 'process', 'bwrap', 'bwrap'])
const qgisProbe = `host.run(${qgisProbeArgs.map(arg => JSON.stringify(arg)).join(', ')})`
const duplicateProbeIssues: Issue[] = []
scan(doctorFile, read(doctorFile) + '\n' + qgisProbe, duplicateProbeIssues)
assert.deepEqual(duplicateProbeIssues.map(issue => issue.kind), ['bwrap', 'bwrap'])
for (const [probe, expected] of [
  [qgisProbe, []],
  [qgisProbe.replace('"/usr/bin/python3"', 'tool'), ['bwrap', 'bwrap']],
  [qgisProbe.replace('"--clearenv", ', ''), ['bwrap', 'bwrap']],
  [qgisProbe.replace(/"from qgis.*"\)$/u, JSON.stringify("print('gis-pyqgis-render-ok')") + ')'), ['bwrap', 'bwrap']],
  [qgisProbe.replace(/"\/usr\/bin\/python3".*\)$/u, '"/usr/bin/qgis_process", "--version")'), ['bwrap', 'bwrap']],
] as const) {
  const doctorIssues: Issue[] = []
  scan(doctorFile, 'spawnSync(command, args, {});\n' + probe, doctorIssues)
  assert.deepEqual(doctorIssues.map(issue => issue.kind), expected)
}
const hardwareIssues: Issue[] = []
for (const [source, adopted] of [
  [`import { withWorkflowSandbox as run } from '${runner}'; run()`, true],
  [`import { withWorkflowSandbox } from '${runner}'`, false],
  [`import type { withWorkflowSandbox } from '${runner}'; withWorkflowSandbox()`, false],
  ['import { withWorkflowSandbox } from "other"; withWorkflowSandbox()', false],
  [`import { withSandbox } from '${runner}'; async function deliver(run = withSandbox) { await run() }`, true],
  [`import { withSandbox } from '${runner}'; function deliver(run = withSandbox) { return run }`, false],
  [`import type { withSandbox } from '${runner}'; function deliver(run = withSandbox) { run() }`, false],
  ['import { withSandbox } from \'other\'; function deliver(run = withSandbox) { run() }', false],
] as const) assert.equal(scan('workflow.ts', source, hardwareIssues).adopted, adopted)
assert.deepEqual(scan('probe.ts', `import { probeHardwareProfile } from '${runner}/hardware'`, hardwareIssues),
  { adopted: false, hardware: true })
assert.deepEqual(hardwareIssues, [])
const newHostIssues: Issue[] = []
scan('asset-registry/src/sanitize.ts', `
  import { execFile } from 'node:child_process'
  execFile(hostPython(), ['-IB', xmlHelper, extension], opts)
  execFile(hostPython(), ['-IB', otherHelper, extension], opts)
`, newHostIssues)
assert.deepEqual(newHostIssues.map(issue => issue.kind), ['process'])
const studioIssues: Issue[] = []
scan('qgis-studio/src/worker.ts', `
  import { spawn } from 'node:child_process'
  spawn(binding.python, ['-I', '-B', '-u', script, binding.workspaceRoot, binding.projectPath], options)
  spawn(binding.python, ['-I', '-B', '-u', script, binding.workspaceRoot, binding.projectPath], options)
  spawn(binding.python, ['-c', command], options)
`, studioIssues)
assert.deepEqual(studioIssues.map(issue => issue.kind), ['process', 'process'])
for (const [file, before, after] of [
  [desktopFile, 'desktop_isolation.py', 'runner.py'],
  [desktopFile, 'launcher, binding.python', 'binding.python'],
  [desktopFile, 'directory: string,', 'directory: string, launcher: string,'],
  [desktopFile, 'detached: true', 'shell: true'],
  [browserFile, '--unshare-net', '--share-net'],
  [browserFile, '--disable-sync', '--no-sandbox'],
  [browserFile, '/usr/bin/bwrap', '/bin/sh'],
  [browserFile, 'return spawn(', "args.unshift('--bind', '/', '/')\n  return spawn("],
  [browserFile, 'return spawn(', 'const launch = spawn\n  return spawn('],
  [browserFile, 'return spawn(', browserCall + '\n  return spawn('],
] as const) {
  const findings: Issue[] = []
  scan(file, read(file).replace(before, after), findings)
  assert.ok(findings.some(issue => issue.kind === 'process'), file + ' accepted ' + after)
}
const auditSource = read(extensionAuditFile)
const auditIssues: Issue[] = []
scan(extensionAuditFile, auditSource, auditIssues)
assert.deepEqual(auditIssues, [])
for (const source of [auditSource.replace('env: windows ? { SystemRoot: process.env.SystemRoot } : {}', 'env: process.env'),
  auditSource.replace('../host/extension.py', '../host/worker.py'),
  auditSource.replace("'-B', ...args", "'-B', worker"), `${auditSource}\nconst alternate = promisify(execFile)`]) {
  const findings: Issue[] = []
  scan(extensionAuditFile, source, findings)
  assert.ok(findings.some(issue => issue.kind === 'process'))
}
for (const [file, calls] of privateCalls) for (const call of calls) {
  assert.ok(call, file)
  const source = read(file)
  assert.ok(source.replace(/\s+/g, ' ').includes(call), file)
  const duplicate: Issue[] = []
  scan(file, source + '\n' + call, duplicate)
  assert.ok(duplicate.some(issue => issue.kind === 'process'), file)
  const changed: Issue[] = []
  scan(file, file === credentialFile ? source.replace('host.spawn(command.file,', 'host.spawn(other,')
    : source.replaceAll("['-I', '-B', '-S',", "['-I', '-B', '-u',"), changed)
  assert.ok(changed.some(issue => issue.kind === 'missing host site ' + call), file)
}
for (const [original, replacement] of [["'/usr/bin/secret-tool'", "'secret-tool'"], ["'-S', '-c',", "'-c',"],
  ['python: trustedPython, spawn', 'python: otherPython, spawn']] as const) {
  const findings: Issue[] = []
  scan(credentialFile, read(credentialFile).replace(original, replacement), findings)
  assert.ok(findings.some(issue => issue.kind === 'process'))
}
const containerIssues: Issue[] = []
const [containerProbe, containerCleanup] = containerCalls
scan(containersFile, read(containersFile) + '\n' + containerProbe + '\n'
  + containerCleanup.replace('timeout: 15_000', 'shell: true'), containerIssues)
assert.deepEqual(containerIssues.map(issue => issue.kind), ['process', 'process'])
for (const [file, original, replacement] of [
  [hardwareFile, "'/bin/cp', ['-P', ...files, scratch]", "'/bin/cp', args"],
  [brokerCli, "['podman', 'docker']", 'engines'],
  [brokerCli, "['ignore', 'pipe', 'ignore']", "'inherit'"],
  [brokerCli, brokerOciCall, brokerOciCall + '\n' + brokerOciCall],
  [brokerFile, "\n    db.exec('BEGIN IMMEDIATE')", '\n    db.exec(command)'],
] as const) {
  const source = read(file)
  const normalized = original === brokerOciCall ? source.replace(/\s+/g, ' ') : source
  const changed = normalized.replace(original, replacement)
  assert.notEqual(changed, normalized, file)
  const findings: Issue[] = []
  scan(file, changed, findings)
  assert.ok(findings.some(issue => issue.kind === 'process'), file)
}
for (const [file, [, helper]] of helperPaths) {
  assert.ok(helper, file)
  const findings: Issue[] = []
  scan(file, read(file).replace(helper, 'otherHelper'), findings)
  assert.ok(findings.some(issue => issue.kind === 'process'), file)
}
for (const [file, calls] of launcherReleaseCalls) {
  const imports = "import { execFileSync } from 'node:child_process'\n"
  for (const call of calls) {
    const changed: Issue[] = []
    scan(file, imports + calls.join('\n') + '\n' + call.replace('cwd: runtime', 'cwd: checkout'), changed)
    assert.deepEqual(changed.map(issue => issue.kind), ['process'])
    const duplicated: Issue[] = []
    scan(file, imports + calls.join('\n') + '\n' + call, duplicated)
    assert.deepEqual(duplicated.map(issue => issue.kind), ['process'])
  }
}
const packCompiler = 'launcher-core/src/packs.ts'
const patchCall = launcherReleaseCalls.get(packCompiler)?.[1]
assert.ok(patchCall)
for (const env of ['process.env', '{ ...hostEnv(), GIS_PACK_CONFIG: process.env.GIS_PACK_CONFIG }',
  packCompilerEnv.replace('devExtensions && JSON.stringify(devExtensions)', 'process.env.GIS_TRUSTED_DEV_EXTENSIONS')]) {
  const findings: Issue[] = []
  scan(packCompiler, read(packCompiler).replace(packCompilerEnv, env), findings)
  assert.deepEqual(findings.map(issue => issue.kind), ['process', 'missing host site ' + patchCall])
}
for (const [file, command, replacement] of [
  [packSwitchFile, "'packages/gis/bundle-manifest/compile.mjs'", "'compile-other.mjs'"],
  ['launcher-core/src/release.ts', 'execFileSync(trustedPython(),', "execFileSync('python3',"],
  ['ext-qgis-processing/src/custom.ts', "'-S', audit,", "'-S', otherHelper,"],
  ['qgis-studio/src/assets.ts', "['-IB', helper,", "['-IB', otherHelper,"],
  ['qgis-studio/src/mode-a-probe.ts', "['--version']", "['--other']"],
] as const) {
  const unexpectedCalls: Issue[] = []
  scan(file, read(file).replace(command, replacement), unexpectedCalls)
  assert.ok(unexpectedCalls.some(issue => issue.kind === 'process'))
}
const supervisorSource = read(supervisorFile)
for (const source of [
  supervisorSource.replace("'taskkill.exe'", "'other.exe'"),
  supervisorSource.replace("'/T', '/F'", "'/F'"),
  supervisorSource.replace('import { execFile, spawn,', 'import { exec, execFile, spawn,'),
  supervisorSource.replace('await promisify(execFile)', 'void promisify(execFile)'),
  supervisorSource + '\nawait ' + taskkillCall,
  supervisorSource + '\nconst other = promisify(execFile)',
]) {
  const findings: Issue[] = []
  scan(supervisorFile, source, findings)
  assert.ok(findings.some(issue => issue.kind === 'process'))
}
const brokerSource = read(brokerFile)
for (const source of [
  brokerSource.replace("db.exec('PRAGMA busy_timeout=250')", "db.exec('hostname')"),
  brokerSource.replace('const db = this.db = this.connection.db', 'const db = childProcess'),
  brokerSource.replace('PRAGMA foreign_keys=ON;', 'PRAGMA foreign_keys=OFF;'),
]) {
  const findings: Issue[] = []
  scan(brokerFile, source, findings)
  assert.ok(findings.some(issue => issue.kind === 'process'))
}
const brokerProcessIssues: Issue[] = []
scan(brokerFile, "import * as db from 'node:child_process'\ndb.exec('PRAGMA busy_timeout=250')", brokerProcessIssues)
assert.deepEqual(brokerProcessIssues.map(issue => issue.kind), ['process', 'process'])

// The installed registry checker validates XML from stdin. Match its complete call at the Python scanner's AST location.
const xmlResolver = 'qgis-studio/workers/resolve_assets.py'
const xmlCheck = [
  'subprocess.run([sys.executable, "-IB", str(HOST / "sanitize_xml.py"), "." + fmt],',
  'input=data, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=10)',
]

function reviewXmlCheck(source: string, findings: Issue[]) {
  const lines = source.split(/\r?\n/u)
  const sites = findings.filter(({ file, line, kind }) => file === xmlResolver && kind === 'process'
    && xmlCheck.every((text, offset) => lines[line - 1 + offset]?.trim() === text))
  const [site] = sites
  if (!site || sites.length !== 1) return [...findings, { file: xmlResolver, line: 1, kind: 'expected one registry XML check' }]
  reviewedHostCalls.push({ ...site, kind: xmlCheck.join(' ') })
  return findings.filter(issue => issue !== site)
}

const xmlFinding = { file: xmlResolver, line: 1, kind: 'process' }
assert.equal(reviewXmlCheck(xmlCheck.join('\n'), [xmlFinding]).length, 0)
assert.ok(reviewXmlCheck(xmlCheck.join('\n').replace('check=True', 'shell=True'), [xmlFinding]).includes(xmlFinding))
assert.ok(reviewXmlCheck([...xmlCheck, ...xmlCheck].join('\n'), [xmlFinding, { ...xmlFinding, line: 3 }]).includes(xmlFinding))

// The OCI binding replaces the runner's former bare-engine call with an endpoint-pinned argv prefix.
const ociRunner = 'sandbox-runner/host/runner.py'
const oldOciCall = 'missing reviewed site subprocess.run [engine, *args]'
const ociProbe = ['return subprocess.run(argv, env=launcher_env(), stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,',
  'stdout=subprocess.PIPE if capture else subprocess.DEVNULL, timeout=PROBE_SECONDS)']
const ociWorker = ['result = subprocess.run([*engine, *args], env=launcher_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,',
  'stderr=subprocess.DEVNULL, timeout=15, check=True)']
const ociChecks = [ociProbe, ociWorker]

function reviewOciChecks(source: string, findings: Issue[]) {
  const lines = source.split(/\r?\n/u)
  const retired = findings.filter(issue => issue.file === ociRunner && issue.kind === oldOciCall)
  const reviewed = ociChecks.map(signature => ({
    signature,
    sites: findings.filter(({ file, line, kind }) => file === ociRunner && kind === 'process'
      && signature.every((text, offset) => lines[line - 1 + offset]?.trim() === text)),
  }))
  if (retired.length !== 1 || reviewed.some(({ sites }) => sites.length !== 1)) {
    return [...findings, { file: ociRunner, line: 1, kind: 'expected one call per reviewed OCI site and no bare-engine call' }]
  }
  for (const { signature, sites } of reviewed) {
    for (const site of sites) reviewedHostCalls.push({ ...site, kind: signature.join(' ') })
  }
  return findings.filter(issue => !retired.includes(issue) && !reviewed.some(({ sites }) => sites.includes(issue)))
}

const ociFixture = ociChecks.flat().join('\n')
const ociProbeFinding = { file: ociRunner, line: 1, kind: 'process' }
const ociWorkerFinding = { file: ociRunner, line: 3, kind: 'process' }
const ociFindings = [ociProbeFinding, ociWorkerFinding, { file: ociRunner, line: 1, kind: oldOciCall }]
assert.deepEqual(reviewOciChecks(ociFixture, ociFindings), [])
assert.ok(reviewOciChecks(ociFixture.replace('check=True', 'shell=True'), ociFindings).includes(ociWorkerFinding))
assert.ok(reviewOciChecks(ociFixture, ociFindings.slice(0, 2)).length > 0)
assert.ok(reviewOciChecks(ociFixture + '\n' + ociProbe.join('\n'),
  [...ociFindings, { file: ociRunner, line: 5, kind: 'process' }]).includes(ociProbeFinding))
reviewedHostCalls.length = 0

function sources(dir: string, packageSources = true): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (packageSources && ['node_modules', '__pycache__', 'lib', 'tests', 'test', 'scripts', 'dist', 'coverage']
        .includes(entry.name)) return []
      return sources(path, packageSources)
    }
    if ((packageSources && ['tsdown.config.ts', 'test-isolated.py'].includes(entry.name)) || !/\.(?:[cm]?[jt]sx?|py)$/.test(entry.name)) return []
    return [path]
  })
}
const portable = (base: string, file: string) => relative(base, file).split(sep).join('/')
for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  const name = entry.name
  if (!entry.isDirectory() || !existsSync(join(root, name, 'package.json'))) continue
  const files = sources(join(root, name)).map(file => portable(root, file)).sort()
  if (name === 'sandbox-runner') {
    for (const file of files) {
      if (file === 'sandbox-runner/src/index.ts') trusted.push(file)
      else {
        audited.push(file)
        if (file.endsWith('.py')) workers.push([file, false])
        else scan(file, read(file), issues)
      }
    }
    continue
  }
  const manifest = JSON.parse(read(name + '/package.json')) as {
    dependencies?: Record<string, string>
    dshGis?: { domain?: string }
  }
  let adopted = false
  let hardware = false
  audited.push(...files)
  for (const file of files) if (!file.endsWith('.py')) {
    const observed = scan(file, read(file), issues)
    adopted ||= observed.adopted
    hardware ||= observed.hardware
  }
  for (const file of files) if (file.endsWith('.py')) workers.push([file, adopted])
  if (adopted || hardware || manifest.dependencies?.[runner]) {
    const config = name + (existsSync(join(root, name, 'tsconfig.host.json')) ? '/tsconfig.host.json' : '/tsconfig.json')
    const referenced = adopted
      && (JSON.parse(read(config)) as { references?: { path: string }[] }).references?.some(ref => ref.path === '../sandbox-runner')
    // The hardware entry ships native ESM and declarations directly and needs no TypeScript project reference.
    if ((!adopted && !hardware) || manifest.dependencies?.[runner] !== 'workspace:*' || (adopted && !referenced)) {
      issues.push({ file: name + '/package.json', line: 1, kind: 'adoption' })
    }
  }
  packages.push({ name, domain: manifest.dshGis?.domain ?? 'infrastructure', adopted })
}
// Library payloads have no package-owned Host command or secondary process allowances.
await verifyGisLibrary(library)
const libraryWorkers = new Map<string, string>()
for (const path of sources(library, false).sort()) {
  const file = 'lib/' + portable(library, path)
  audited.push(file)
  if (file.endsWith('.py')) {
    const worker = portable(root, path)
    libraryWorkers.set(worker, file)
    workers.push([worker, false])
  } else scan(file, readFileSync(path, 'utf8'), issues)
}
assert(libraryWorkers.size > 0, 'Missing Python payloads in root lib/')
for (const dir of ['asset-registry/host/', 'sandbox-runner/host/']) {
  assert(workers.some(([file]) => file.startsWith(dir)), `Missing GIS Python sources in ${dir}`)
}
const python = JSON.parse(execFileSync('python3', ['-I', '-B', join(import.meta.dirname, 'verify-gis-workers.py')],
  { cwd: root, input: JSON.stringify(workers), encoding: 'utf8' })) as { issues: Issue[]; secondary: object[] }
issues.push(...reviewOciChecks(read(ociRunner), reviewXmlCheck(read(xmlResolver), python.issues)))
for (const issue of issues) issue.file = libraryWorkers.get(issue.file) ?? issue.file
console.log(JSON.stringify({
  ok: !issues.length, root: 'packages/gis', libraryRoot: 'lib', packageCount: packages.length,
  runnerConsumers: packages.filter(pkg => pkg.adopted).length,
  files: audited.length, pythonFiles: workers.length, trustedRunnerFiles: trusted,
  excluded: ['tests', 'scripts', 'generated outputs', 'build configuration'],
  bwrap: issues.filter(issue => issue.kind === 'bwrap').length,
  bypass: issues.filter(issue => issue.kind === 'process').length,
  issues, packages, reviewedHostCalls, sandboxedSecondaryCalls: python.secondary, audited,
}, null, 2))
if (issues.length) process.exitCode = 1
