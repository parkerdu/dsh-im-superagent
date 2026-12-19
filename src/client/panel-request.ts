/** Same-origin GET lacks Origin. Use the authenticated read-only POST route on Serve. */
export function panelRequest(path: string, method: string, options: RequestInit) {
  const serve = globalThis.location?.protocol === 'https:' && location.hostname.endsWith('.ts.net')
  const read = serve && method === 'GET'
  const target = read ? path.replace(/^\/orchestrator\/api\//, '/orchestrator/api/read/') : path
  return fetch(target, { ...options, method: read ? 'POST' : method, mode: 'same-origin', credentials: 'same-origin',
    redirect: 'error', referrerPolicy: serve ? 'origin' : options.referrerPolicy })
}
