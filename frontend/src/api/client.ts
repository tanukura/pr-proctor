import type {
  ControlOverview,
  EndpointConfig,
  EndpointTelemetry,
  LogEntry,
  ModelPerfSummary,
  PRItem,
  PRReviewLogEntry,
  PRReviewLogFacets,
  ProctorSettings,
  RepoConfig,
  ReviewRunMetric,
  SandboxStatus,
} from '../types'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  })
  if (!res.ok) {
    const txt = await res.text()
    try {
      const parsed = JSON.parse(txt) as { detail?: string }
      if (parsed?.detail) throw new Error(parsed.detail)
    } catch (e) {
      if (e instanceof Error && e.message && e.message !== txt && !txt.startsWith('{')) {
        throw e
      }
      try {
        const parsed2 = JSON.parse(txt) as { detail?: string }
        if (parsed2?.detail) throw new Error(parsed2.detail)
      } catch {
        // fall through to raw text
      }
    }
    throw new Error(txt || `HTTP ${res.status}`)
  }
  return res.json() as Promise<T>
}

export function splitPrPath(pr: PRItem): string {
  const [owner, name] = pr.repo_full_name.split('/')
  return `/api/prs/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${pr.number}`
}

export const api = {
  overview: () => req<ControlOverview>('/api/overview'),
  getSettings: () => req<ProctorSettings>('/api/settings'),
  updateSettings: (patch: Partial<ProctorSettings>) =>
    req<ProctorSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  toggle: (payload: { enabled?: boolean; auto_yield?: boolean; idle_cooldown_s?: number }) =>
    req<ControlOverview>('/api/toggle', { method: 'POST', body: JSON.stringify(payload) }),

  listEndpoints: () => req<EndpointConfig[]>('/api/endpoints'),
  saveEndpoint: (ep: EndpointConfig) =>
    req<{ endpoint: EndpointConfig; telemetry: EndpointTelemetry | null }>('/api/endpoints', {
      method: 'POST',
      body: JSON.stringify(ep),
    }),
  deleteEndpoint: (id: string) =>
    req<{ deleted: string }>(`/api/endpoints/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  probeAllEndpoints: () => req<EndpointTelemetry[]>('/api/endpoints/probe', { method: 'POST' }),
  probeEndpoint: (id: string) =>
    req<EndpointTelemetry>(`/api/endpoints/${encodeURIComponent(id)}/probe`, { method: 'POST' }),

  listRepos: () => req<RepoConfig[]>('/api/repos'),
  discoverRepos: () => req<RepoConfig[]>('/api/repos/discover', { method: 'POST' }),
  updateRepo: (owner: string, name: string, patch: Partial<RepoConfig>) =>
    req<RepoConfig>(`/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  pollRepos: () => req<{ ok: boolean; seen_open_prs: number }>('/api/repos/poll', { method: 'POST' }),

  listPrs: (params?: { repo?: string; status?: string; scope?: 'all' | 'external' | 'managed' }) => {
    const q = new URLSearchParams()
    if (params?.repo) q.set('repo', params.repo)
    if (params?.status) q.set('status', params.status)
    if (params?.scope) q.set('scope', params.scope)
    const qs = q.toString()
    return req<PRItem[]>(`/api/prs${qs ? `?${qs}` : ''}`)
  },
  queuePr: (pr: PRItem) => req<PRItem>(`${splitPrPath(pr)}/queue`, { method: 'POST' }),
  reviewNowPr: (pr: PRItem) => req<PRItem>(`${splitPrPath(pr)}/review-now`, { method: 'POST' }),
  skipPr: (pr: PRItem) => req<PRItem>(`${splitPrPath(pr)}/skip`, { method: 'POST' }),
  postPr: (pr: PRItem) =>
    req<{ ok: boolean; message: string; pr: PRItem }>(`${splitPrPath(pr)}/post`, { method: 'POST' }),
  approvePr: (pr: PRItem) =>
    req<{ ok: boolean; message: string; pr: PRItem }>(`${splitPrPath(pr)}/approve`, { method: 'POST' }),
  mergePr: (pr: PRItem, method = 'squash') =>
    req<{ ok: boolean; message: string; pr: PRItem }>(`${splitPrPath(pr)}/merge`, {
      method: 'POST',
      body: JSON.stringify({ method }),
    }),
  sandboxPr: (pr: PRItem, command = '') =>
    req<PRItem>(`${splitPrPath(pr)}/sandbox`, {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  cancelActive: () => req<{ cancelled: boolean }>('/api/prs/cancel-active', { method: 'POST' }),

  sandboxStatus: () => req<SandboxStatus>('/api/sandbox/status'),
  sandboxStart: () => req<SandboxStatus>('/api/sandbox/start', { method: 'POST' }),
  sandboxStop: () => req<SandboxStatus>('/api/sandbox/stop', { method: 'POST' }),
  importPrismHistory: () =>
    req<{ imported_runs: number; sources_checked: string[] }>('/api/prism/import', { method: 'POST' }),

  getMetricRuns: (params?: { model?: string; repo?: string; limit?: number }) => {
    const q = new URLSearchParams()
    if (params?.model) q.set('model', params.model)
    if (params?.repo) q.set('repo', params.repo)
    if (params?.limit) q.set('limit', String(params.limit))
    const qs = q.toString()
    return req<{ runs: ReviewRunMetric[]; by_model: ModelPerfSummary[] }>(
      `/api/metrics/runs${qs ? `?${qs}` : ''}`,
    )
  },

  getReviewLogs: (params?: { org?: string; repo?: string; pr_id?: string; verdict?: string; q?: string }) => {
    const q = new URLSearchParams()
    if (params?.org) q.set('org', params.org)
    if (params?.repo) q.set('repo', params.repo)
    if (params?.pr_id) q.set('pr_id', params.pr_id)
    if (params?.verdict) q.set('verdict', params.verdict)
    if (params?.q) q.set('q', params.q)
    const qs = q.toString()
    return req<{ entries: PRReviewLogEntry[]; total: number; facets: PRReviewLogFacets }>(
      `/api/review-logs${qs ? `?${qs}` : ''}`,
    )
  },

  getLogs: (sinceId = 0, level = 'ALL') =>
    req<{ entries: LogEntry[]; last_id: number; verbose: boolean; log_file: string }>(
      `/api/logs?since_id=${sinceId}&level=${encodeURIComponent(level)}`,
    ),
  setLogsVerbose: (verbose: boolean) =>
    req<{ verbose: boolean }>('/api/logs/verbose', { method: 'POST', body: JSON.stringify({ verbose }) }),
  clearLogs: () => req<{ ok: boolean }>('/api/logs/clear', { method: 'POST' }),
}
