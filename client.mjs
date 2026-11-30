export function faxClient(env = process.env) {
  const endpoint = new URL(env.FAX_URL || 'http://127.0.0.1:7331');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:'
        && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))) {
    throw new Error('FAX_URL requires HTTPS except on loopback and cannot embed credentials.');
  }
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.FAX_TOKEN ?? '')) {
    throw new Error('Set FAX_TOKEN to the authorized agent or operator token.');
  }
  const base = endpoint.href.replace(/\/+$/, '');
  async function request(path, { headers = {}, timeout = 30_000, signal, ...options } = {}) {
    const response = await fetch(base + path, {
      ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      headers: { ...headers, Authorization: `Bearer ${env.FAX_TOKEN}` },
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      const error = new Error(`Fax HTTP ${response.status}${payload.error ? `: ${payload.error}` : ''}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }
  return {
    request,
    async api(body, { signal, timeout } = {}) {
      const response = await request('/api', {
        method: 'POST', signal, timeout,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.json();
    },
  };
}
