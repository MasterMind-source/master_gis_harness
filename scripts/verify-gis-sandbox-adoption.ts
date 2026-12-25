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
const extensionAuditCall = "promisify(execFile)('/usr/bin/python3', [ '-I', '-S', '-B', "
  + "join(import.meta.dirname, '../host/audit.py'), snapshotDirectory, entry, name, ], "
  + "{ env: {}, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 20 })"
// The installed release verifier and compiler use verified paths and a controlled environment.
const packCompilerEnv = '{ ...hostEnv(), GIS_PACK_CONFIG: configPath, '
  + 'GIS_TRUSTED_DEV_EXTENSIONS: devExtensions && JSON.stringify(devExtensions) }'
const launcherReleaseCalls = new Map([
  ['launcher-core/src/packs.ts', [
    "execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler), '--pack-options'], "
      + '{ ...opts, cwd: runtime, env: hostEnv() })',
    "execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler), "
      + "'--patch', ...choices, ...authorize ? ['--authorize-geoai-dev'] : [], "
      + "...devExtensions ? ['--trusted-dev-extensions'] : []], "
      + '{ ...opts, cwd: runtime, env: ' + packCompilerEnv + ' })',
  ]],
  ['launcher-core/src/release.ts', [
    'execFileSync(trustedPython(), '
      + "['-I', '-B', '-S', '-c', inspect, join(runtime, 'scripts/gis-pack'), join(root, 'balanced')], "
      + "{ cwd: runtime, env: { ...hostEnv(), GIS_PACK_NODE: process.execPath }, stdio: 'pipe', timeout: 60_000, windowsHide: true })",
  ]],
])
// Reviewed host commands manage fixed services. Each site may occur only once.
const hostCalls = new Map([
  ...launcherReleaseCalls,
  [extensionAuditFile, [extensionAuditCall]],
  ['asset-registry/src/sanitize.ts', ["execFile(hostPython(), ['-IB', xmlHelper, extension],"]],
  ['asset-registry/src/storage.ts', ["spawn(hostPython(), ['-IBc', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],"]],
  // Processing parses signed bytes from stdin. Only a sandbox worker loads the artifact.
  ['ext-qgis-processing/src/custom.ts', ["execFile('/usr/bin/python3', ['-I', '-B', '-S', audit, kind], "
    + '{ env: {}, signal, timeout: 5000, maxBuffer: 1024 }, (cause, stdout) =>']],
  ['sandbox-runner/hardware/index.mjs', ['spawnSync(command, args,']],
  ['sandbox-runner/src/gpu-telemetry.ts', ["execFileSync('nvidia-smi', args,"]],
  ['launcher-core/src/containers.ts', ['execFileSync(engine, args,']],
  ['launcher-core/src/credentials.ts', ['promisify(execFile)']],
  ['launcher-core/src/doctor.ts', ['spawnSync(command, args,']],
  ['launcher-core/src/supervisor.ts', ["execFileSync('taskkill.exe',", 'spawn(process.execPath, args,']],
  ['qgis-studio/src/assets.ts', ["execFile(process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3', "
    + "['-IB', helper, root, join(registry, '../host')], "
    + "{ signal: options.signal, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 },"]],
  ['qgis-studio/src/lock.ts', ["spawn(binding.python, ['-I', '-B', '-S', '-c', code],"]],
  ['qgis-studio/src/mode-a-probe.ts', ["execFile(path, ['--version'], { "
    + "cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', "
    + "timeout: 1000, maxBuffer: 4096, killSignal: 'SIGKILL', },"]],
  ['qgis-studio/src/mode-a.ts', ["spawn(binding.python, ['-I', '-B', join(import.meta.dirname, '../workers/mode_a.py'), binding.workspaceRoot, binding.projectPath, String(lease.privateCopyPath), ...args],"]],
  ['qgis-studio/src/worker.ts', ["spawn(binding.python, ['-I', '-B', '-u', script, binding.workspaceRoot, binding.projectPath],"]],
])
const reviewedHostCalls: Issue[] = []

function reviewedImport(file: string, node: ts.Node): boolean {
  if (!ts.isImportDeclaration(node) || !hostCalls.has(file) || node.importClause?.name) return false
  const names = node.importClause?.namedBindings
  if (!names || !ts.isNamedImports(names)) return false
  return names.elements.every(item => !item.propertyName && (item.isTypeOnly
    || hostCalls.get(file)?.some(site => site.startsWith(item.name.text + '(') || site === `promisify(${item.name.text})`
      || (file === extensionAuditFile && item.name.text === 'execFile'))))
}
const packages: { name: string; domain: string; adopted: boolean }[] = []

function scan(file: string, source: string, violations: Issue[]) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const remaining = new Set(hostCalls.get(file))
  const patterns = new Set<string>()
  const imports = new Set<string>()
  const strings = new Map<string, string>()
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
      const probe = file === 'launcher-core/src/doctor.ts' && ts.isCallExpression(node.parent)
        && (node.parent.getText() === "available('/usr/bin/bwrap', '--version')"
          || (text === 'bwrap' && node.parent.expression.getText() === 'check' && node === node.parent.arguments[0]))
      const hardwareProbe = file === 'sandbox-runner/hardware/index.mjs' && ts.isCallExpression(node.parent)
        && node.parent.expression.getText() === 'host.run' && node.parent.arguments[0]?.getText() === "'/usr/bin/bwrap'"
        && ((text === '/usr/bin/bwrap' && node.parent.arguments[0] === node)
          || (text === '--unshare-all' && node.parent.arguments[1] === node))
      const description = file === 'sandbox-runner/hardware/index.mjs'
        && ['Passed the bwrap CPU probe', 'The GIS bwrap worker exposes no GPU devices.'].includes(text)
      if (!validation && !probe && !hardwareProbe && !description && !ts.isLiteralTypeNode(node.parent)
        && /(?:^|[\s/])bwrap(?:\s|$)|--unshare-all/.test(text)) deny('bwrap')
    }
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'subprocess') deny('process')
    if (file === extensionAuditFile && ts.isIdentifier(node) && node.text === 'execFile' && !ts.isImportSpecifier(node.parent)) {
      // The fixed Host helper parses measured Python sources as ASTs. Payload execution uses the sandbox runner.
      const call = node.parent.parent
      if (!ts.isCallExpression(call) || call.getText().replace(/\s+/g, ' ') !== extensionAuditCall
        || !remaining.delete(extensionAuditCall)) deny('process')
      else reviewedHostCalls.push({ file, line: tree.getLineAndCharacterOfPosition(call.getStart()).line + 1, kind: extensionAuditCall })
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      if (['spawn', 'spawnSync', 'subprocess', 'execFile', 'execFileSync', 'execSync', 'fork'].includes(key)) deny('process')
      const database = node.expression.getText()
      const sql = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent.arguments[0] : undefined
      const brokerSql = sql && ((database === 'db' && ts.isTemplateExpression(sql) && sql.head.text.trimStart().startsWith('PRAGMA busy_timeout=250;'))
        || (database === 'this.db' && ['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(literal(sql))))
      const sqlite = (file === 'launcher-core/src/ledger.ts' && database === 'this.#db')
        || (file === 'sandbox-runner/src/resource-broker.ts' && brokerSql)
      if (key === 'exec' && !sqlite && !ts.isRegularExpressionLiteral(node.expression) && !patterns.has(node.expression.getText())) deny('process')
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text
      const enclosing = ts.findAncestor(node.parent, ts.isFunctionLike)
      if (imports.has(callee) || enclosing?.parameters.some(({ name, initializer }) =>
        ts.isIdentifier(name) && name.text === callee && initializer && ts.isIdentifier(initializer) && imports.has(initializer.text),
      )) adopted = true
      const call = remaining.size ? node.getText().replace(/\s+/g, ' ') : ''
      const site = [...remaining].find(site => launcherReleaseCalls.has(file) ? call === site : call.startsWith(site))
      if (site) {
        remaining.delete(site)
        reviewedHostCalls.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind: site })
      } else if (/^(?:spawn|exec|execFile|fork)(?:Sync)?$/.test(node.expression.text)) deny('process')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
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
scan('launcher-core/src/doctor.ts', `
  import { spawnSync, spawn as extra } from 'node:child_process'
  spawnSync(command, args, {})
  spawnSync(command, args, {})
  available('/usr/bin/bwrap', '--unshare-all')
`, unexpected)
assert.deepEqual(unexpected.map(issue => issue.kind), ['process', 'process', 'bwrap', 'bwrap'])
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
const auditImport = "import { execFile } from 'node:child_process'\n"
const auditIssues: Issue[] = []
scan(extensionAuditFile, auditImport + extensionAuditCall, auditIssues)
assert.deepEqual(auditIssues, [])
for (const source of [extensionAuditCall.replace('env: {}', 'env: process.env'),
  extensionAuditCall.replace('../host/audit.py', '../host/worker.py'),
  `${extensionAuditCall}\n${extensionAuditCall}`, `${extensionAuditCall}\nconst alternate = promisify(execFile)`]) {
  const findings: Issue[] = []
  scan(extensionAuditFile, auditImport + source, findings)
  assert.ok(findings.some(issue => issue.kind === 'process'))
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
  ['launcher-core/src/release.ts', 'execFileSync(trustedPython(),', "execFileSync('python3',"],
  ['ext-qgis-processing/src/custom.ts', "'-S', audit,", "'-S', otherHelper,"],
  ['qgis-studio/src/assets.ts', "['-IB', helper,", "['-IB', otherHelper,"],
  ['qgis-studio/src/mode-a-probe.ts', "['--version']", "['--other']"],
] as const) {
  const unexpectedCalls: Issue[] = []
  scan(file, read(file).replace(command, replacement), unexpectedCalls)
  assert.ok(unexpectedCalls.some(issue => issue.kind === 'process'))
}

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
issues.push(...reviewXmlCheck(read(xmlResolver), python.issues))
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
