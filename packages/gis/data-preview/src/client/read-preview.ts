/**
 * Retry a busy Host while a superseded preview releases its subprocess slot.
 * @param read - Performs one preview request.
 * @param signal - Cancels the operation.
 * @returns Preview response after bounded retries for a busy host.
 */
export async function readWithBusyRetry<T extends { ok: true } | { ok: false; code: string }>(
  read: () => Promise<T>, signal: AbortSignal,
): Promise<T | { ok: false; code: string }> {
  try {
    for (const delay of [40, 80, 160, 320, 640]) {
      signal.throwIfAborted()
      const result = await read()
      if (result.ok || result.code !== 'BUSY') return result
      signal.throwIfAborted()
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, delay)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    signal.throwIfAborted()
    return await read()
  } catch {
    return { ok: false, code: signal.aborted ? 'CANCELLED' : 'READ_FAILED' }
  }
}
