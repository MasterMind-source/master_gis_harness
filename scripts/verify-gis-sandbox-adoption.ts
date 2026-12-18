/** Audit production sources, including job-file workers. Run from the repository root with Node 24. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'

const root = join(import.meta.dirname, '../packages/gis')
const runner = '@deepseek-ai/dsh-gis-sandbox-runner'
const read = (path: string) => readFileSync(join(root, path), 'utf8')
interface Issue { file: string; line: number; kind: string }
const issues: Issue[] = []
const workers: [string, boolean][] = []
const audited: string[] = []
const trusted: string[] = []
// These launcher commands manage host services. Each reviewed site may occur only once.
const hostCalls = new Map([
  ['launcher-core/src/containers.ts', ['execFileSync(engine, args,']],
  ['launcher-core/src/credentials.ts', ['promisify(execFile)']],
  ['launcher-core/src/doctor.ts', ['spawnSync(command, args,']],
  ['launcher-core/src/packs.ts', ["execFileSync(process.platform === 'win32' ? 'python.exe' : 'python3',", 'execFileSync(process.execPath, [join(checkout,']],
  ['launcher-core/src/supervisor.ts', ["execFileSync('taskkill.exe',", 'spawn(process.execPath, args,']],
])
const reviewedHostCalls: Issue[] = []

function reviewedImport(file: string, node: ts.Node): boolean {
  if (!ts.isImportDeclaration(node) || !hostCalls.has(file) || node.importClause?.name) return false
  const names = node.importClause?.namedBindings
  if (!names || !ts.isNamedImports(names)) return false
  return names.elements.every(item => !item.propertyName && (item.isTypeOnly
    || hostCalls.get(file)?.some(site => site.startsWith(item.name.text + '(') || site === `promisify(${item.name.text})`)))
}
const packages: { name: string; domain: string; adopted: boolean }[] = []

function scan(file: string, source: string, violations: Issue[]) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const remaining = new Set(hostCalls.get(file))
  const patterns = new Set<string>()
  const imports = new Set<string>()
  const strings = new Map<string, string>()
  let adopted = false
  function literal(node: ts.Node): string {
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return strings.get(node.text) ?? ''
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
      return literal(node.left) + literal(node.right)
    return ''
  }
  function visit(node: ts.Node) {
    const deny = (kind: string) => violations.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind })
    if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier) === runner) {
      const names = node.importClause?.namedBindings
      if (names && ts.isNamedImports(names)) for (const item of names.elements) {
        if (['runStaged', 'withWorkspace', 'withSandbox'].includes((item.propertyName ?? item.name).text)) imports.add(item.name.text)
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
      if (!validation && !probe && /(?:^|[\s/])bwrap(?:\s|$)|--unshare-all/.test(text)) deny('bwrap')
    }
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'subprocess') deny('process')
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      if (['spawn', 'spawnSync', 'subprocess', 'execFile', 'execFileSync', 'execSync', 'fork'].includes(key)) deny('process')
      const sqlite = file === 'launcher-core/src/ledger.ts' && node.expression.getText() === 'this.#db'
      if (key === 'exec' && !sqlite && !ts.isRegularExpressionLiteral(node.expression) && !patterns.has(node.expression.getText())) deny('process')
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (imports.has(node.expression.text)) adopted = true
      const site = remaining.size ? [...remaining].find(prefix => node.getText().startsWith(prefix)) : undefined
      if (site) {
        remaining.delete(site)
        reviewedHostCalls.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, kind: site })
      } else if (/^(?:spawn|exec|execFile|fork)(?:Sync)?$/.test(node.expression.text)) deny('process')
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const site of remaining) violations.push({ file, line: 1, kind: 'missing host site ' + site })
  return adopted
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
reviewedHostCalls.length = 0
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ['lib', 'node_modules', 'tests', 'test', 'scripts', '__pycache__', 'dist', 'coverage'].includes(entry.name) ? [] : sources(path)
    if (['tsdown.config.ts', 'test-isolated.py'].includes(entry.name) || !/\.(?:[cm]?[jt]sx?|py)$/.test(entry.name)) return []
    return [relative(root, path).split(sep).join('/')]
  })
}
for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  const name = entry.name
  if (!entry.isDirectory() || !existsSync(join(root, name, 'package.json'))) continue
  const files = sources(join(root, name)).sort()
  if (name === 'sandbox-runner') {
    for (const file of files) {
      if (file === 'sandbox-runner/src/index.ts' || file.startsWith('sandbox-runner/host/')) trusted.push(file)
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
  audited.push(...files)
  for (const file of files) if (!file.endsWith('.py')) adopted = scan(file, read(file), issues) || adopted
  for (const file of files) if (file.endsWith('.py')) workers.push([file, adopted])
  if (adopted || manifest.dependencies?.[runner]) {
    const config = name + (existsSync(join(root, name, 'tsconfig.host.json')) ? '/tsconfig.host.json' : '/tsconfig.json')
    if (!adopted || manifest.dependencies?.[runner] !== 'workspace:*' ||
        !(JSON.parse(read(config)) as { references?: { path: string }[] }).references?.some(ref => ref.path === '../sandbox-runner')) {
      issues.push({ file: name + '/package.json', line: 1, kind: 'adoption' })
    }
  }
  packages.push({ name, domain: manifest.dshGis?.domain ?? 'infrastructure', adopted })
}
const python = JSON.parse(execFileSync('python3', ['-I', '-B', join(import.meta.dirname, 'verify-gis-workers.py')],
  { cwd: root, input: JSON.stringify(workers), encoding: 'utf8' })) as { issues: Issue[]; secondary: object[] }
issues.push(...python.issues)
console.log(JSON.stringify({
  ok: !issues.length, root: 'packages/gis', packageCount: packages.length,
  runnerConsumers: packages.filter(pkg => pkg.adopted).length,
  files: audited.length, pythonFiles: workers.length, trustedRunnerFiles: trusted,
  excluded: ['tests', 'scripts', 'generated outputs', 'build configuration'],
  bwrap: issues.filter(issue => issue.kind === 'bwrap').length,
  bypass: issues.filter(issue => issue.kind === 'process').length,
  issues, packages, reviewedHostCalls, sandboxedSecondaryCalls: python.secondary, audited,
}, null, 2))
if (issues.length) process.exitCode = 1
