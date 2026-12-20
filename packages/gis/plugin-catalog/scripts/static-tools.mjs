/** Read GIS tool names from static Cordis definitions without importing plugins. */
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

function inspect(directory) {
  const modules = new Map()
  const names = []
  const contracts = []
  const budgets = []
  const inlineBudgets = []
  for (const file of globSync('src/**/*.ts', { cwd: directory }).sort()) {
    if (file.endsWith('.generated.ts')) continue
    const path = join(directory, file)
    const text = readFileSync(path, 'utf8')
    if (!/defineTool|ToolDefinition|workflowContract|resourceBudget|governance|cpuThreads/u.test(text)) continue
    const source = parse(path)
    const toolTypes = new Set(source.statements.filter(ts.isImportDeclaration)
      .filter(statement => statement.moduleSpecifier.text === '@deepseek-ai/dsh-tools')
      .flatMap(statement => {
        const bindings = statement.importClause?.namedBindings
        return bindings && ts.isNamedImports(bindings) ? [...bindings.elements] : []
      }).filter(binding => (binding.propertyName ?? binding.name).text === 'ToolDefinition')
      .map(binding => binding.name.text))
    for (const factory of source.statements.filter(ts.isFunctionDeclaration)) {
      if (!factory.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
        || !factory.type || !ts.isTypeReferenceNode(factory.type) || !toolTypes.has(factory.type.typeName.getText())) continue
      for (const result of factory.body?.statements.filter(ts.isReturnStatement) ?? []) {
        const name = nameProperty(result.expression)
        if (name?.initializer) names.push(...evaluate(name.initializer))
      }
    }
    for (const statement of source.statements.filter(ts.isVariableStatement)) {
      if (!statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue
      for (const declaration of statement.declarationList.declarations) {
        switch (declaration.name.getText()) {
          case 'workflowContract': contracts.push(constant(declaration.initializer)); break
          case 'resourceBudget':
          case 'governance': budgets.push(constant(declaration.initializer)); break
        }
      }
    }
    for (const prop of nodes(source, node => ts.isPropertyAssignment(node) && node.name.getText() === 'governance')) {
      if (ts.isObjectLiteralExpression(prop.initializer)) inlineBudgets.push(prop.initializer)
    }
    for (const call of calls(source, 'defineTool')) {
      const name = nameProperty(call.arguments[0])
      if (!name?.initializer) throw new Error(`Missing static tool name in ${path}`)
      names.push(...evaluate(name.initializer))
    }
  }
  const budget = budgets.length ? budgets : contracts.length ? inlineBudgets.map(constant) : []
  return { tools: names.sort(), contracts, budgets: budget }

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

  function nameProperty(object) {
    if (!object || !ts.isObjectLiteralExpression(object)) return
    return object.properties.find(prop => prop.name?.getText() === 'name')
  }

  // Only literal data and references to local constant declarations are evaluated.
  function constant(node) {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return constant(node.expression)
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      return node.kind === ts.SyntaxKind.TrueKeyword
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(constant)
    if (ts.isObjectLiteralExpression(node) && node.properties.every(ts.isPropertyAssignment)) {
      const entries = node.properties.map(prop => {
        if (!ts.isIdentifier(prop.name) && !ts.isStringLiteralLike(prop.name)) throw new Error('Expected static property')
        return [prop.name.text, constant(prop.initializer)]
      })
      if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error('Duplicate static property')
      return Object.fromEntries(entries)
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'Object.freeze' && node.arguments.length === 1) {
      return constant(node.arguments[0])
    }
    if (ts.isBinaryExpression(node)) {
      const left = constant(node.left), right = constant(node.right)
      if (typeof left === 'number' && typeof right === 'number') {
        if (node.operatorToken.kind === ts.SyntaxKind.SlashToken) return left / right
        if (node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken) return left ** right
      }
    }
    if (ts.isPropertyAccessExpression(node)) return property(constant(node.expression), node.name.text)
    if (ts.isElementAccessExpression(node)) return property(constant(node.expression), constant(node.argumentExpression))
    if (ts.isIdentifier(node)) {
      const source = node.getSourceFile()
      for (const statement of source.statements) {
        if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
          const match = statement.declarationList.declarations.find(d => d.name.getText() === node.text)
          if (match?.initializer) return constant(match.initializer)
        }
        if (!ts.isImportDeclaration(statement) || !statement.moduleSpecifier.text.startsWith('./')) continue
        const path = resolve(dirname(source.fileName), statement.moduleSpecifier.text)
        if (statement.importClause?.name?.text === node.text && path.endsWith('.json')) {
          return JSON.parse(readFileSync(path, 'utf8'))
        }
        const binding = statement.importClause?.namedBindings?.elements?.find(item => item.name.text === node.text)
        if (binding) {
          const imported = parse(path)
          const match = imported.statements.filter(ts.isVariableStatement)
            .filter(item => item.declarationList.flags & ts.NodeFlags.Const)
            .flatMap(item => [...item.declarationList.declarations])
            .find(item => item.name.getText() === (binding.propertyName ?? binding.name).text)
          if (match?.initializer) return constant(match.initializer)
        }
      }
    }
    throw new Error(`Unsupported static metadata ${node.getText()} in ${node.getSourceFile().fileName}`)
  }

  function property(object, key) {
    if (object === null || typeof object !== 'object' || !Object.hasOwn(object, key)) {
      throw new Error(`Missing static property ${key}`)
    }
    return object[key]
  }

  function evaluate(node) {
    if (ts.isStringLiteralLike(node)) return [node.text]
    const source = node.getSourceFile()
    if (ts.isIdentifier(node)) {
      for (const statement of source.statements) {
        if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
          const match = statement.declarationList.declarations.find(d => d.name.getText() === node.text)
          if (match?.initializer) {
            const value = constant(match.initializer)
            if (typeof value === 'string') return [value]
          }
        }
        if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith('./')) {
          const binding = statement.importClause?.namedBindings?.elements?.find(b => b.name.text === node.text)
          if (binding) {
            const imported = parse(resolve(dirname(source.fileName), statement.moduleSpecifier.text))
            const declaration = imported.statements.filter(ts.isVariableStatement)
              .flatMap(s => [...s.declarationList.declarations])
              .find(d => d.name.getText() === (binding.propertyName ?? binding.name).text)
            if (declaration?.initializer) {
              const value = constant(declaration.initializer)
              if (typeof value === 'string') return [value]
            }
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
  result[directory] = inspect(join(root, directory))
}
result['mcp-qgis-desktop'] = inspect(join(root, '../mcp/mcp-qgis-desktop'))
console.log(JSON.stringify(result))
