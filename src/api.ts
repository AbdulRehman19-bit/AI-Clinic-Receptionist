export class ApiError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status } }

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(`/api/${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  } catch { throw new ApiError(0, 'The server cannot be reached.') }
  const data = await r.json().catch(() => null)
  if (!r.ok) {
    if (r.status === 401 && path !== 'login' && path !== 'me') window.dispatchEvent(new Event('signed-out'))
    throw new ApiError(r.status, data?.error ?? 'Something went wrong.')
  }
  return data
}
