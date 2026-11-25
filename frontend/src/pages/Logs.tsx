import { useEffect, useMemo, useState } from 'react'
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Layers,
  RefreshCw,
  ScrollText,
  Search,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import { formatRelative, StatusPill } from '../components/Shared'
import type { PRReviewLogEntry, PRReviewLogFacets } from '../types'

function verdictTone(v: string): 'emerald' | 'cyan' | 'amber' | 'rose' | 'violet' | 'zinc' {
  const up = v.toUpperCase()
  if (up === 'APPROVE') return 'emerald'
  if (up === 'REVIEWING') return 'cyan'
  if (up === 'REQUEST_CHANGES' || up === 'ERROR') return 'rose'
  if (up === 'PARTIALLY REVIEWED') return 'violet'
  if (up === 'CANCELLED') return 'amber'
  return 'zinc'
}

function buildHolisticText(entries: PRReviewLogEntry[]): string {
  if (!entries.length) return 'No PR review logs match the current filters.'
  return entries
    .map((e) => {
      const header = [
        '========================================================================',
        `PR: ${e.pr_id} — ${e.pr_title}`,
        `Verdict: ${e.verdict} | Model: ${e.finder_model} | Duration: ${e.duration_s}s | Avg Decode: ${e.avg_decode_tps} t/s`,
        `Finished: ${e.finished_at || e.started_at || 'in-progress'}`,
        '------------------------------------------------------------------------',
      ].join('\n')
      const report = e.report_markdown ? `[PRISM REPORT]\n${e.report_markdown}\n` : ''
      const raw = e.review_logs ? `\n[RAW PRISM LOG]\n${e.review_logs}\n` : ''
      const smol = e.smolvm_output ? `\n[SMOLVM SANDBOX (${e.smolvm_status})]\n${e.smolvm_output}\n` : ''
      return `${header}\n${report}${raw}${smol}`.trimEnd()
    })
    .join('\n\n')
}

export function Logs() {
  const [entries, setEntries] = useState<PRReviewLogEntry[]>([])
  const [facets, setFacets] = useState<PRReviewLogFacets>({ orgs: [], repos_by_org: {}, prs_by_repo: {} })
  const [org, setOrg] = useState('')
  const [repo, setRepo] = useState('')
  const [prId, setPrId] = useState('')
  const [verdict, setVerdict] = useState('')
  const [query, setQuery] = useState('')
  const [viewMode, setViewMode] = useState<'inspector' | 'holistic'>('inspector')
  const [selectedId, setSelectedId] = useState<string>('')
  const [detailTab, setDetailTab] = useState<'report' | 'raw' | 'smolvm'>('report')
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const res = await api.getReviewLogs({
        org: org || undefined,
        repo: repo || undefined,
        pr_id: prId || undefined,
        verdict: verdict || undefined,
        q: query.trim() || undefined,
      })
      setEntries(res.entries)
      setFacets(res.facets)
      setSelectedId((prev) => {
        if (prev && res.entries.some((e) => e.id === prev)) return prev
        return res.entries[0]?.id || ''
      })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    const id = setInterval(load, 5000)
    return () => clearInterval(id)
  }, [org, repo, prId, verdict, query])

  // Cascading filter options: Org -> Repo -> PR
  const availableRepos = useMemo(() => {
    if (org) return facets.repos_by_org[org] || []
    return Array.from(new Set(Object.values(facets.repos_by_org).flat())).sort((a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()),
    )
  }, [facets, org])

  const availablePrs = useMemo(() => {
    if (repo) return facets.prs_by_repo[repo] || []
    const reposToUse = availableRepos
    const list = reposToUse.flatMap((rp) => facets.prs_by_repo[rp] || [])
    return list.sort((a, b) => a.pr_id.localeCompare(b.pr_id))
  }, [facets, repo, availableRepos])

  const selected = entries.find((e) => e.id === selectedId) || entries[0] || null
  const holisticText = useMemo(() => buildHolisticText(entries), [entries])

  const activeTextToExport =
    viewMode === 'holistic'
      ? holisticText
      : selected
        ? detailTab === 'report'
          ? selected.report_markdown || selected.summary
          : detailTab === 'raw'
            ? selected.review_logs
            : selected.smolvm_output
        : ''

  const handleCopy = async () => {
    if (!activeTextToExport) return
    await navigator.clipboard.writeText(activeTextToExport)
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  const handleDownload = () => {
    if (!activeTextToExport) return
    const blob = new Blob([activeTextToExport], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const slug =
      viewMode === 'holistic'
        ? `pr-proctor-holistic${org ? `-${org}` : ''}${repo ? `-${repo.replace('/', '_')}` : ''}.log`
        : `${(selected?.pr_id || 'review').replace(/[^a-zA-Z0-9_-]+/g, '_')}-${detailTab}.log`
    a.href = url
    a.download = slug
    a.click()
    URL.revokeObjectURL(url)
  }

  const hasFilters = Boolean(org || repo || prId || verdict || query)

  return (
    <div className="space-y-4">
      {/* Cascading Filter Bar: Org -> Repo -> PR */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setViewMode('inspector')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                viewMode === 'inspector'
                  ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              <FileText className="w-3.5 h-3.5" /> Per-PR Inspector
            </button>
            <button
              type="button"
              onClick={() => setViewMode('holistic')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                viewMode === 'holistic'
                  ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              <Layers className="w-3.5 h-3.5" /> Holistic Combined Log ({entries.length})
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopy}
              disabled={!activeTextToExport}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-40 cursor-pointer"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              disabled={!activeTextToExport}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-40 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Download .log
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={load}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>

        {/* Cascading Dropdowns: 1. Org -> 2. Repo -> 3. PR -> Verdict -> Search */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
          <div>
            <label className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">1. Organization</label>
            <select
              value={org}
              onChange={(e) => {
                setOrg(e.target.value)
                setRepo('')
                setPrId('')
              }}
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-zinc-100"
            >
              <option value="">All Orgs ({facets.orgs.length})</option>
              {facets.orgs.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">2. Repository</label>
            <select
              value={repo}
              onChange={(e) => {
                setRepo(e.target.value)
                setPrId('')
              }}
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-zinc-100"
            >
              <option value="">All Repos ({availableRepos.length})</option>
              {availableRepos.map((rp) => (
                <option key={rp} value={rp}>
                  {org ? rp.split('/')[1] || rp : rp}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">3. Pull Request</label>
            <select
              value={prId}
              onChange={(e) => setPrId(e.target.value)}
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-zinc-100"
            >
              <option value="">All PRs ({availablePrs.length})</option>
              {availablePrs.map((p) => (
                <option key={p.pr_id} value={p.pr_id}>
                  {repo ? `#${p.pr_number}` : p.pr_id} — {p.pr_title.slice(0, 36)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Verdict</label>
            <select
              value={verdict}
              onChange={(e) => setVerdict(e.target.value)}
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-zinc-100"
            >
              <option value="">All Verdicts</option>
              <option value="APPROVE">APPROVE</option>
              <option value="REQUEST_CHANGES">REQUEST_CHANGES</option>
              <option value="PARTIALLY REVIEWED">PARTIALLY REVIEWED</option>
              <option value="REVIEWING">REVIEWING (Live)</option>
              <option value="ERROR">ERROR</option>
            </select>
          </div>

          <div>
            <label className="block text-[10px] uppercase tracking-wider text-zinc-500 mb-1">Search Logs</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search findings or logs..."
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 pl-8 pr-7 py-1.5 text-zinc-100 placeholder-zinc-500"
              />
              {hasFilters && (
                <button
                  type="button"
                  title="Clear all filters"
                  onClick={() => {
                    setOrg('')
                    setRepo('')
                    setPrId('')
                    setVerdict('')
                    setQuery('')
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Empty State */}
      {entries.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-12 text-center text-sm text-zinc-500">
          <ScrollText className="w-8 h-8 mx-auto mb-2 text-zinc-600" />
          No Prism review logs match the current filters yet. Run a PR review to build your holistic audit log.
        </div>
      ) : viewMode === 'holistic' ? (
        /* Holistic Combined Stream */
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-zinc-800 bg-zinc-950/70 flex items-center justify-between text-xs">
            <span className="font-semibold text-zinc-200">
              Holistic Review Log Stream · {entries.length} run{entries.length === 1 ? '' : 's'}
              {org && ` · org:${org}`}
              {repo && ` · repo:${repo}`}
              {prId && ` · ${prId}`}
            </span>
            <span className="text-zinc-500">Newest first</span>
          </div>
          <pre className="p-4 bg-black/75 font-mono text-[11px] leading-relaxed text-zinc-200 whitespace-pre-wrap max-h-[68vh] overflow-y-auto">
            {holisticText}
          </pre>
        </div>
      ) : (
        /* Per-PR Split Inspector */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Review Run List */}
          <div className="lg:col-span-4 rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden flex flex-col max-h-[70vh]">
            <div className="px-3.5 py-2.5 border-b border-zinc-800 bg-zinc-950/70 text-xs font-semibold text-zinc-300 flex items-center justify-between">
              <span>Reviewed PR Runs ({entries.length})</span>
              <span className="text-[11px] font-normal text-zinc-500">Click to inspect</span>
            </div>
            <div className="divide-y divide-zinc-800/70 overflow-y-auto flex-1">
              {entries.map((e) => {
                const isActive = selected?.id === e.id
                return (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => setSelectedId(e.id)}
                    className={`w-full text-left px-3.5 py-3 transition-colors cursor-pointer ${
                      isActive ? 'bg-cyan-500/10 border-l-2 border-l-cyan-400' : 'hover:bg-zinc-800/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-cyan-300 truncate">{e.pr_id}</span>
                      <StatusPill tone={verdictTone(e.verdict)}>{e.verdict}</StatusPill>
                    </div>
                    <div className="text-xs text-zinc-100 font-medium truncate mt-1">{e.pr_title || 'Untitled PR'}</div>
                    <div className="flex items-center justify-between text-[11px] text-zinc-500 mt-1.5 font-mono">
                      <span className="truncate max-w-[60%]">{e.finder_model}</span>
                      <span>
                        {e.duration_s > 0 ? `${e.duration_s}s` : 'live'}
                        {e.avg_decode_tps > 0 ? ` · ${e.avg_decode_tps} t/s` : ''}
                      </span>
                    </div>
                    <div className="text-[10px] text-zinc-500 mt-0.5">{formatRelative(e.finished_at || e.started_at)}</div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Right: Selected PR Run Log Detail */}
          <div className="lg:col-span-8 rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden flex flex-col max-h-[70vh]">
            {selected && (
              <>
                <div className="px-4 py-3 border-b border-zinc-800 bg-zinc-950/70 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-cyan-300">{selected.pr_id}</span>
                        <StatusPill tone={verdictTone(selected.verdict)}>{selected.verdict}</StatusPill>
                        {selected.url && (
                          <a
                            href={selected.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-xs text-cyan-400 hover:underline"
                          >
                            GitHub <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                      <div className="text-xs text-zinc-200 mt-0.5 truncate">{selected.pr_title}</div>
                    </div>
                    <div className="text-right font-mono text-[11px] text-zinc-400">
                      <div>{selected.finder_model}</div>
                      <div>
                        {selected.duration_s}s
                        {selected.avg_decode_tps > 0 && ` · ${selected.avg_decode_tps}/${selected.peak_decode_tps} t/s`}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    {(
                      [
                        { id: 'report', label: 'Prism Report' },
                        { id: 'raw', label: 'Raw Prism Log' },
                        { id: 'smolvm', label: `SmolVM${selected.smolvm_status ? ` (${selected.smolvm_status})` : ''}` },
                      ] as const
                    ).map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setDetailTab(t.id)}
                        className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                          detailTab === t.id ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <pre className="flex-1 p-4 bg-black/75 font-mono text-[11px] leading-relaxed text-zinc-200 whitespace-pre-wrap overflow-y-auto">
                  {detailTab === 'report'
                    ? selected.report_markdown || selected.summary || 'No Prism report recorded for this run.'
                    : detailTab === 'raw'
                      ? selected.review_logs || 'No raw Prism stdout/stderr recorded for this run.'
                      : selected.smolvm_output || 'No SmolVM sandbox output recorded for this run.'}
                </pre>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
