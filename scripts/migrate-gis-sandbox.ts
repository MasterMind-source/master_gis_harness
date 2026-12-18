/** One-time W2 to W3 codemod. Run on the W2 tree before applying the hand-reviewed adapters. */
import ts from 'typescript'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = 'packages/gis'
const dependency = '@deepseek-ai/dsh-gis-sandbox-runner'
const read = (file: string) => readFileSync(file, 'utf8')
const write = (file: string, value: string) => { writeFileSync(file, value.trimEnd() + '\n') }

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Unexpected W2 source structure')
  return value
}

const direct: Record<string, [string, string, string?]> = {
  'map-layout': ['zones statistics style', 'output'],
  'map-compliance': ['map metadata rules', 'compliance-report.json'],
  'map-production': ['raster overlay style qaRaster', 'output'],
  'terrain-visibility': ['dem', 'output'],
  'terrain-surface-model': ['observations dem surface_a surface_b profile_line', 'output'],
  'terrain-derivatives': ['dem', 'output'],
  'pointcloud-processing': ['input', 'output', 'positional: true'],
  'pointcloud-surface': ['input', 'output'],
  'pointcloud-io': ['input', 'output_dir', "directory: true, extras: ['manifest.json']"],
  'hydro-watershed': ['flow_bundle', 'output_dir', 'directory: true'],
  'hydro-terrainflow': ['dem', 'output_dir', 'directory: true'],
  'hydro-flood': ['dem', 'output_dir', 'directory: true'],
  'ext-gdal-ogr': ['input', 'output'],
  'io-convert': ['items', 'outputDir', "directory: true, extras: ['receipt.json']"],
  'raster-io': ['input', '', 'runtime: this.runtimePath'],
  'raster-grid': ['input target reference polygon', 'output', 'runtime: this.runtimePath, directory: true'],
  'raster-classification': ['input', 'output'],
  'raster-algebra': ['inputs explicitMask input mask', 'output', 'runtime: this.runtimePath, directory: true'],
  'raster-statistics': ['input mask table raster zones', 'output'],
}
function nodes(node: ts.Node, test: (n: ts.Node) => boolean): ts.Node[] {
  const result: ts.Node[] = []
  function walk(n: ts.Node) {
    if (test(n)) result.push(n)
    n.forEachChild(walk)
  }
  walk(node)
  return result
}
function calls(node: ts.Node, name: string) {
  return nodes(node, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
    && n.expression.name.text === name) as ts.CallExpression[]
}
function declaration(node: ts.Node, name: string) {
  return nodes(node, n => ts.isVariableDeclaration(n) && n.name.getText() === name)[0] as ts.VariableDeclaration | undefined
}
function statement(n: ts.Node): ts.Statement {
  while (!ts.isStatement(n)) n = n.parent
  return n
}
function strings(n: ts.Node) {
  return nodes(n, ts.isStringLiteral).map(x => (x as ts.StringLiteral).text)
}
function option(n: ts.Node, key: string) {
  return (nodes(n, v => ts.isPropertyAssignment(v) && v.name.getText() === key)[0] as ts.PropertyAssignment).initializer
}
function removeGates(e: ts.Expression): string | undefined {
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    const parts = [removeGates(e.left), removeGates(e.right)].filter(Boolean)
    return parts.length ? parts.join(' || ') : undefined
  }
  if (nodes(e, n => ts.isIdentifier(n) && n.text === 'LocalSubprocessRuntime'
    || ts.isPropertyAccessExpression(n) && ['process.platform', 'process.arch'].includes(n.getText())).length) return
  return e.getText()
}
function migrate(pkg: string, file: string) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
  const edits: { start: number; end: number; value: string }[] = []
  const imports = new Set<string>()
  function edit(first: ts.Node, value = '', last = first) {
    edits.push({ start: first.getStart(), end: last.end, value })
  }
  function body(m: ts.MethodDeclaration, text: string) {
    edit(required(m.body), `{\n    ${text}\n  }`)
  }
  const methods = nodes(source, ts.isMethodDeclaration) as ts.MethodDeclaration[]
  const method = (name: string) => methods.find(m => m.name.getText() === name)
  const spawn = calls(source, 'spawn')[0]
  const local = method('local') ?? method('runLocal')
  const worker = method('worker') ?? method('runGdal')
  const publish = method('publish')
  if (spawn && local && worker) {
    imports.add('runStaged')
    const max = option(option(spawn, 'stdout'), 'maxBytes').getText()
    const useLocal = local.name.getText() === 'local'
    const statements = required(worker.body).statements
    const stage = required(worker.parameters[0]).name.getText()
    const literals = strings(worker)
    const input = useLocal ? "join(stage, 'input')" : stage
    const out = literals.includes('/result') ? 'result' : literals.includes('/output') ? 'output' : literals.includes('/job/out') ? 'out' : ''
    const param = worker.parameters[2]?.name.getText()
    const switches = param === 'maximum' ? "args: [maximum === undefined ? '--probe' : String(maximum)]"
      : param === 'mode' ? "args: mode === 'prepare' ? [] : ['--' + mode]"
        : param === 'probe' ? 'probe' : 'probe: false'
    const call = required(calls(worker, local.name.getText())[0])
    const expression = `await runStaged({ worker: ${pkg === 'trajectory' ? 'backend' : "join(app, 'backend.py')"}, root: ${input},
      ${out ? `output: join(${stage}, '${out}'), ` : ''}${switches}, stdoutBytes: ${max}${out === 'out' ? ", cwd: 'scratch'" : useLocal ? '' : ", cwd: 'input'"} }, signal)`
    edit(required(statements[0]), `const stdout = ${expression}`, statement(call))
    for (const s of statements.slice(statements.indexOf(statement(call)) + 1)) {
      if (ts.isIfStatement(s) && ts.isBinaryExpression(s.expression) &&
          ['reply.code', 'exitCode'].includes(s.expression.left.getText()) && s.expression.right.getText() === '0') edit(s)
      else for (const ref of nodes(s, n => ts.isPropertyAccessExpression(n) && n.getText() === 'reply.text')) edit(ref, 'stdout')
    }
    edit(local)
  }
  if (spawn && publish) {
    imports.add('publishArtifacts')
    const names = publish.parameters.map(p => p.name.getText())
    const expected = names[0] === 'workspace' ? '' : ', ' + required(names[1])
    const data = names.includes('raster') ? `{ '${pkg === 'ext-ogc-processes' ? 'subset' : 'filtered'}.tif': raster, 'receipt.json': receipt }`
      : names.includes('matches') ? "{ 'matches.json': matches, 'receipt.json': receipt }"
        : names.includes('bytes') ? 'bytes' : names.includes('products') ? 'products'
          : pkg === '3d-analysis' ? 'data' : 'Object.fromEntries(data)'
    const cap = declaration(publish, 'remaining')?.initializer
    const check = cap ? `if (Object.values(${data}).reduce((n, file) => n + file.length, 0) > ${cap.getText()}) throw new Error('BUDGET_EXCEEDED')\n    ` : ''
    body(publish, `${check}await publishArtifacts(${names[0]}, ${names[0] === 'workspace' ? names[1] : names[2]}, ${data}, signal, ${names.at(-1)}${expected})${pkg === '3d-web' ? "\n    return lstat(join(parent, output, 'viewer.html'), { bigint: true })" : ''}`)
  }
  if (spawn && direct[pkg]) {
    const [fields, target, opts] = direct[pkg]
    const run = required(method('run'))
    const statements = required(run.body).statements
    const nested = ['io-convert', 'pointcloud-io'].includes(pkg)
    const start = nested ? statement(spawn)
      : required(statements.find(s => nodes(s, n => ts.isCallExpression(n) && n.expression.getText() === 'mkdtemp').length))
    const max = option(option(spawn, 'stdout'), 'maxBytes').getText()
    const argv = option(spawn, 'argv') as ts.ArrayLiteralExpression
    const script = required(argv.elements[3]).getText()
    const workerName = script === 'this.runtimePath' ? 'this.modulePath' : script
    const job = calls(run, 'stringify').find(call => call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0]))
    const hasJob = job && statement(job).getStart() < start.getStart()
    const payload = pkg === 'io-convert' ? 'job' : hasJob ? 'JSON.parse(job) as object' : required(job?.arguments[0]).getText()
    const parse = required(nodes(run, n => ts.isCallExpression(n) && ['parseReceipt', 'parseDescriptor'].includes(n.expression.getText()))[0])
    const block = statement(parse).parent as ts.Block
    const list = block.statements
    const first = list.findIndex(s => ts.isVariableStatement(s)
      && ['value', 'result', 'receipt'].includes(required(s.declarationList.declarations[0]).name.getText()))
    if (first < 0) throw new Error(pkg)
    const receiver = (calls(block, 'parse').at(-1)?.arguments[0] as ts.PropertyAccessExpression | undefined)?.expression.getText() ?? 'stdout'
    const callback = list.slice(first, list.indexOf(statement(parse)) + 1).filter(s =>
      !(pkg === 'pointcloud-io' && ts.isIfStatement(s))).map(s => s.getText()).join('\n      ')
    const signal = declaration(run, 'combined') ? 'combined' : 'signal'
    const prefix = pkg === 'pointcloud-processing' ? 'const { maxFileBytes, maxPoints } = this.config\n    ' : payload.includes('tempRoot') ? "const temp = '/output/.scratch'\n    " : ''
    const code = `${prefix}return await withWorkspace({ worker: ${workerName}, fields: ${JSON.stringify(fields.split(' '))},
      target: '${target}', stdoutBytes: ${max}${opts ? ', ' + opts : ''} }, ${payload}, ${signal}, async text => {
      const ${receiver} = { text }
      ${callback}${ts.isReturnStatement(statement(parse)) ? '' : '\n      return receipt'}
    })`
    edit(start, code, nested ? required((start.parent as ts.Block).statements.at(-1)) : required(statements.at(-1)))
    imports.add('withWorkspace')
    if (nested) {
      body(required(method('dispose')), 'this.disposed = true\n    this.lifetime.abort()\n    await Promise.allSettled([this.pending])')
    }
  }
  if (pkg === 'stat-pattern' && worker && spawn) {
    imports.add('runStaged')
    body(worker, `const text = await runStaged({ root: stage, worker, probe, cwd: 'input', stdoutBytes: this.config.maxOutputBytes }, signal)
    return JSON.parse(text)`)
  }
  if (pkg === 'temporal-query' && spawn) {
    imports.add('runStaged')
    const block = statement(spawn).parent as ts.Block
    edit(statement(required(declaration(block, 'argv'))), `const stdout = { text: await runStaged({ root: stage, worker: backendPath,
        cwd: 'input', stdoutBytes: maxResultBytes + 1 }, signal) }`, required(block.statements[block.statements.indexOf(statement(required(declaration(block, 'parsed')))) - 1]))
  }
  if (method('isolate') && spawn) {
    imports.add('runStaged')
    const grass = pkg === 'ext-grass-gis'
    body(required(method('isolate')), `const stdout = await runStaged({ root: cwd, worker, stdoutBytes: 8192, output: cwd,
      ${grass ? 'probe: !result, grassCrs: args[1]' : 'probe'}${pkg === 'ext-saga-gis' ? ", image: 'gis-oci-saga'" : ''} }, signal)
    return { code: 0, stdout }`)
    edit(required(local))
  }
  for (const n of nodes(source, () => true)) {
    if (edits.some(e => n.getStart() >= e.start && n.end <= e.end)) continue
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith('@deepseek-ai/dsh-subprocess')) edit(n)
    if (ts.isIfStatement(n)) {
      const condition = removeGates(n.expression)
      if (!condition) edit(n)
      else if (condition !== n.expression.getText() && condition.length < n.expression.getText().length && nodes(n.expression, x => ts.isIdentifier(x) && ['platform','arch','LocalSubprocessRuntime'].includes(x.text)).length) edit(n.expression, condition)
    }
    if (ts.isExpressionStatement(n) && (calls(n, 'resolveExecutable').length || ts.isBinaryExpression(n.expression) && n.expression.left.getText() === 'this.runtime')) edit(n)
    if (ts.isArrayLiteralExpression(n) && n.elements.some(x => ts.isStringLiteral(x) && x.text === 'subprocess')) {
      edit(n, '[' + n.elements.filter(x => !ts.isStringLiteral(x) || x.text !== 'subprocess').map(x => x.getText()).join(', ') + ']')
    }
    if (ts.isParameter(n) && n.name.getText() === 'ctx' && spawn && direct[pkg]) edit(n, '_ctx: Context')
    if (ts.isPropertyDeclaration(n) && ['child','children','runtime'].includes(n.name.getText()) && direct[pkg]) edit(n)
    if (ts.isFunctionDeclaration(n) && ['verifyOutput','verifyReport','couldHavePublished'].includes(n.name?.text ?? '') && direct[pkg]) edit(n)
    if (ts.isCallExpression(n) && ['real','realpath','safeRealpath'].includes(n.expression.getText()) && n.arguments[0]?.getText().includes('/proc/self/fd/')) {
      const eq = n.parent.parent
      const fd = nodes(n.arguments[0], x => ts.isPropertyAccessExpression(x) && x.name.text === 'fd')[0]
      if (fd && ts.isPropertyAccessExpression(fd) && ts.isBinaryExpression(eq)
        && eq.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        imports.add('pinnedPath')
        edit(n, `pinnedPath(${fd.expression.getText()}, ${eq.right.getText()})`)
      }
    }
  }
  if (imports.size) edits.push({ start: required(source.statements[0]).getStart(), end: required(source.statements[0]).getStart(), value: `import { ${[...imports].join(', ')} } from '${dependency}'\n` })
  if (!edits.length) return
  let code = source.text
  let limit = code.length
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (end > limit) throw new Error('Overlapping edits in ' + file)
    code = code.slice(0, start) + value + code.slice(end)
    limit = start
  }
  write(file, code)
}
for (const pkg of readdirSync(root, { withFileTypes: true })) {
  if (!pkg.isDirectory() || ['sandbox-runner','launcher-core','raster-runtime'].includes(pkg.name)) continue
  const dir = join(root, pkg.name)
  const files = readdirSync(join(dir, 'src')).filter(f => f.endsWith('.ts')).map(f => join(dir, 'src', f))
  if (!files.some(file => calls(ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true), 'spawn').length)) continue
  for (const file of files) migrate(pkg.name, file)
  const manifest = join(dir, 'package.json'), config = join(dir, pkg.name === 'data-preview' ? 'tsconfig.host.json' : 'tsconfig.json')
  const data = JSON.parse(read(manifest)) as Partial<Record<
    'dependencies' | 'devDependencies' | 'peerDependencies', Record<string, string>
  >>
  const project = JSON.parse(read(config)) as { references: { path: string }[] }
  for (const group of [data.dependencies, data.devDependencies, data.peerDependencies]) {
    if (!group) continue
    delete group['@deepseek-ai/dsh-subprocess']
    delete group['@deepseek-ai/dsh-subprocess-local']
  }
  data.dependencies ??= {}
  data.dependencies[dependency] = 'workspace:*'
  project.references = project.references.filter((ref: { path: string }) => !ref.path.startsWith('../../subprocess/'))
  if (!project.references.some((ref: { path: string }) => ref.path === '../sandbox-runner')) project.references.push({ path: '../sandbox-runner' })
  write(manifest, JSON.stringify(data, null, 2))
  write(config, JSON.stringify(project, null, 2))
  console.log(pkg.name)
}
