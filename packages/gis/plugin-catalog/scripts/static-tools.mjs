/** Read GIS defineTool names without importing any plugin or running its backend. */
import { globSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'

function nodes(root, predicate) {
  const matches = []
  function visit(node) {
    if (predicate(node)) matches.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return matches
}

function tools(directory) {
  const modules = new Map()
  const names = []
  for (const file of globSync('src/**/*.ts', { cwd: directory }).sort()) {
    if (file.endsWith('.generated.ts')) continue
    const path = join(directory, file)
    const text = readFileSync(path, 'utf8')
    if (!text.includes('defineTool')) continue
    const source = parse(path)
    for (const call of calls(source, 'defineTool')) {
      const object = call.arguments[0]
      const name = ts.isObjectLiteralExpression(object) && object.properties.find(p => p.name?.getText() === 'name')
      if (!name?.initializer) throw new Error(`Missing static tool name in ${path}`)
      names.push(...evaluate(name.initializer))
    }
  }
  return names.sort()

  function parse(path) {
    if (!modules.has(path)) {
      const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
      if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${path}`)
      modules.set(path, source)
    }
    return modules.get(path)
  }

  function calls(scope, name) {
    return nodes(scope, n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name)
  }

  function evaluate(node) {
    if (ts.isStringLiteralLike(node)) return [node.text]
    const source = node.getSourceFile()
    if (ts.isIdentifier(node)) {
      for (const statement of source.statements) {
        if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
          const match = statement.declarationList.declarations.find(d => d.name.getText() === node.text)
          if (match?.initializer && ts.isStringLiteralLike(match.initializer)) return [match.initializer.text]
        }
        if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith('./')) {
          const binding = statement.importClause?.namedBindings?.elements?.find(b => b.name.text === node.text)
          if (binding) {
            const imported = parse(resolve(dirname(source.fileName), statement.moduleSpecifier.text))
            const declaration = imported.statements.filter(ts.isVariableStatement)
              .flatMap(s => [...s.declarationList.declarations])
              .find(d => d.name.getText() === (binding.propertyName ?? binding.name).text)
            if (declaration?.initializer && ts.isStringLiteralLike(declaration.initializer)) return [declaration.initializer.text]
          }
        }
      }
      // Local register helpers take a literal name or operation as their first argument.
      const fn = ts.findAncestor(node, n => ts.isFunctionDeclaration(n) && n.parameters[0]?.name.getText() === node.text)
      if (fn?.name) {
        const args = calls(fn.parent, fn.name.text).map(c => c.arguments[0])
        if (args.length && args.every(ts.isStringLiteralLike)) return args.map(arg => arg.text)
      }
      const loop = ts.findAncestor(node, ts.isForOfStatement)
      if (loop?.initializer.declarations?.[0].name.getText() === node.text) {
        const values = ts.isAsExpression(loop.expression) ? loop.expression.expression : loop.expression
        if (ts.isArrayLiteralExpression(values) && values.elements.length && values.elements.every(ts.isStringLiteralLike)) {
          return values.elements.map(value => value.text)
        }
      }
    }
    if (ts.isTemplateExpression(node) && node.templateSpans.length === 1) {
      const span = node.templateSpans[0]
      return evaluate(span.expression).map(value => node.head.text + value + span.literal.text)
    }
    if (ts.isConditionalExpression(node)) {
      const { condition, whenTrue, whenFalse } = node
      if (ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
          && ts.isIdentifier(condition.left) && ts.isStringLiteral(condition.right) && ts.isStringLiteral(whenTrue)
          && ts.isBinaryExpression(whenFalse) && whenFalse.operatorToken.kind === ts.SyntaxKind.PlusToken
          && ts.isStringLiteral(whenFalse.left) && whenFalse.right.getText() === condition.left.text) {
        return evaluate(condition.left).map(v => v === condition.right.text ? whenTrue.text : whenFalse.left.text + v)
      }
    }
    throw new Error(`Unsupported tool name ${node.getText()} in ${source.fileName}`)
  }
}

const root = resolve(process.argv[2], 'packages/gis')
const result = {}
for (const manifest of globSync('*/package.json', { cwd: root }).sort()) {
  const directory = dirname(manifest)
  result[directory] = tools(join(root, directory))
}
result['mcp-qgis-desktop'] = tools(join(root, '../mcp/mcp-qgis-desktop'))
console.log(JSON.stringify(result))
