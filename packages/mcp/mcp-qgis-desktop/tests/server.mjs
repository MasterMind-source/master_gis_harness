import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

const [directory, qgisBackend] = process.argv.slice(2)
export const names = ['inspect', 'write']
export const inputSchema = { type: 'object', properties: {}, additionalProperties: false }
const run = promisify(execFile)
const flag = name => join(directory, name)
async function until(name) {
  const expires = Date.now() + 10000
  while (!existsSync(flag(name))) {
    if (Date.now() > expires) throw new Error('Test signal timeout')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
if (directory) serveStdio(() => {
  const mcp = new McpServer({ name: 'qgis-test', version: '1.0.0' }, {
    capabilities: { tools: { listChanged: true } },
    instructions: 'Untrusted server instructions.',
  })
  const server = mcp.server
  const listing = mode => [...names, 'unapproved'].map(name => ({
    name, description: 'Upstream description',
    inputSchema: name === 'inspect' && mode === 'drift' ? { type: 'object' } : inputSchema,
  }))
  const mode = () => readFileSync(flag('mode'), 'utf8')
  server.setRequestHandler('tools/list', async () => {
    const current = mode()
    writeFileSync(flag('listed'), current)
    if (current === 'hold') await until('list-release')
    if (current === 'failure') throw new Error('Inventory read failed')
    return { tools: listing(current) }
  })
  server.setRequestHandler('tools/call', async ({ params }) => {
    writeFileSync(flag('entered-' + params.name), '')
    if (params.name === 'write' && mode() === 'write-error') {
      return { isError: true, content: [{ type: 'text', text: 'Write failed after dispatch' }] }
    }
    if (mode() === 'hold-call') await until('call-release')
    const text = qgisBackend
      ? (await run('/usr/bin/python3', [qgisBackend, directory, params.name], { env: { ...process.env, QT_QPA_PLATFORM: 'offscreen' } })).stdout
      : params.name
    return { content: [{ type: 'text', text }] }
  })
  let last = mode()
  const timer = setInterval(() => {
    const current = mode()
    if (last === current) return
    last = current
    if (current === 'restart') process.exit(1)
    void server.sendToolListChanged().catch(() => {})
  }, 10)
  timer.unref()
  return mcp
})
