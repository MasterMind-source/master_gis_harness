/** Mount a disposable stdio MCP connector inside each Journey E agent scope. */
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const serverName = 'v17_matrix'

/**
 * @param ctx - The built GIS Web Host test context.
 * @param config - The installed runtime and private connector barrier directory.
 * @returns Completion of connector plugin setup.
 */
export async function apply(ctx, { runtime, barrier }) {
  const { apply, inject } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js')).href)
  const server = fileURLToPath(new URL('../../packages/mcp/mcp-qgis-desktop/tests/server.mjs', import.meta.url))
  ctx.on('agent/created', async ({ agent }) => {
    await agent.ctx.plugin({ name: 'v17-matrix-mcp', apply, inject }, {
      serverName, transport: 'stdio', command: process.execPath, args: [server, barrier],
      env: {}, cwd: barrier, toolCallTimeoutMs: 30000, failOnStartupError: true,
    })
  })
}
