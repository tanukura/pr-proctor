import { useEffect, useState } from 'react'
import { BarChart3, Download, Gauge, RefreshCw, Zap } from 'lucide-react'
import { api } from '../api/client'
import { formatBytes, formatRelative, StatusPill } from '../components/Shared'
import type { ActiveRunMetrics, ModelPerfSummary, ReviewRunMetric } from '../types'

function formatTokens(n: number): string {
  if (!n || n <= 0) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function verdictTone(v: string): 'emerald' | 'rose' | 'violet' | 'amber' | 'zinc' {
  if (v === 'APPROVE') return 'emerald'
  if (v === 'REQUEST_CHANGES' || v === 'ERROR') return 'rose'
  if (v === 'PARTIALLY REVIEWED') return 'violet'
  if (v === 'CANCELLED') return 'amber'
  return 'zinc'
}

export function Performance({ activeRunMetrics }: { activeRunMetrics?: ActiveRunMetrics | null }) {
  const [runs, setRuns] = useState<ReviewRunMetric[]>([])
  const [byModel, setByModel] = useState<ModelPerfSummary[]>([])
  const [modelFilter, setModelFilter] = useState('')
  const [repoFilter, setRepoFilter] = useState('')
  const [loading, setLoading] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const res = await api.getMetricRuns({
        model: modelFilter || undefined,
        repo: repoFilter || undefined,
        limit: 250,
      })
      setRuns(res.runs)
      setByModel(res.by_model)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    const id = setInterval(load, 6000)
    return () => clearInterval(id)
  }, [modelFilter, repoFilter])

  const allRepos = Array.from(new Set(runs.map((r) => r.repo_full_name))).sort()
  const maxAvgTps = Math.max(1, ...byModel.map((m) => Math.max(m.avg_decode_tps, m.peak_decode_tps)))

  return (
    <div className="space-y-5">
      {/* Live Active Run Meter */}
      {activeRunMetrics && (
        <div className="rounded-xl border border-cyan-500/40 bg-cyan-500/10 p-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold text-cyan-200 flex items-center gap-2">
              <Zap className="w-4 h-4 text-cyan-300 animate-pulse" />
              Live Benchmark Sampling — <span className="font-mono">{activeRunMetrics.pr_id}</span>
            </div>
            <div className="text-xs text-cyan-300/80 mt-0.5 font-mono">
              {activeRunMetrics.model} · {activeRunMetrics.sample_count} samples collected
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs font-mono">
            <div className="rounded-lg bg-zinc-950/70 border border-cyan-500/30 px-3 py-1.5">
              <div className="text-[10px] text-zinc-400">AVG DECODE</div>
              <div className="text-cyan-300 font-semibold">{activeRunMetrics.avg_decode_tps} t/s</div>
            </div>
            <div className="rounded-lg bg-zinc-950/70 border border-cyan-500/30 px-3 py-1.5">
              <div className="text-[10px] text-zinc-400">PEAK DECODE</div>
              <div className="text-emerald-300 font-semibold">{activeRunMetrics.peak_decode_tps} t/s</div>
            </div>
            <div className="rounded-lg bg-zinc-950/70 border border-cyan-500/30 px-3 py-1.5">
              <div className="text-[10px] text-zinc-400">PREFILL</div>
              <div className="text-violet-300 font-semibold">{activeRunMetrics.avg_prefill_tps} t/s</div>
            </div>
            <div className="rounded-lg bg-zinc-950/70 border border-cyan-500/30 px-3 py-1.5">
              <div className="text-[10px] text-zinc-400">EST. TOKENS</div>
              <div className="text-zinc-100 font-semibold">{formatTokens(activeRunMetrics.estimated_decode_tokens)}</div>
            </div>
          </div>
        </div>
      )}

      {/* Per-Model Throughput Leaderboard */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <Gauge className="w-4 h-4 text-cyan-400" />
              Model Throughput & Performance Summary
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Aggregated decode &amp; prefill tok/s, latency, and verdicts per model across all recorded Prism reviews.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={load}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
            <a
              href="/api/metrics/export.csv"
              download="pr-proctor-metrics.csv"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </a>
          </div>
        </div>

        {byModel.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/40 p-8 text-center text-xs text-zinc-500">
            <BarChart3 className="w-7 h-7 mx-auto mb-2 text-zinc-600" />
            No completed Prism review runs recorded yet. Trigger a PR review (or flip <strong>PROCTOR ON</strong>) to
            start capturing live tok/s benchmarks per model and PR.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {byModel.map((m) => {
              const avgPct = Math.min(100, (m.avg_decode_tps / maxAvgTps) * 100)
              const peakPct = Math.min(100, (m.peak_decode_tps / maxAvgTps) * 100)
              return (
                <div
                  key={m.model}
                  onClick={() => setModelFilter((cur) => (cur === m.model ? '' : m.model))}
                  className={`rounded-xl border p-4 space-y-3 transition-colors cursor-pointer ${
                    modelFilter === m.model
                      ? 'border-cyan-500/50 bg-cyan-500/[0.06]'
                      : 'border-zinc-800 bg-zinc-950/70 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono text-sm font-semibold text-zinc-100 truncate">{m.model}</div>
                      <div className="text-[11px] text-zinc-500 mt-0.5">
                        {m.runs} run{m.runs === 1 ? '' : 's'} · last {formatRelative(m.last_run_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <StatusPill tone="emerald">{m.approved_count} OK</StatusPill>
                      {m.changes_requested_count > 0 && (
                        <StatusPill tone="rose">{m.changes_requested_count} blk</StatusPill>
                      )}
                    </div>
                  </div>

                  {/* Decode tok/s visual bar */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-zinc-400">Decode Speed</span>
                      <span className="font-mono text-cyan-300">
                        {m.avg_decode_tps} avg / <span className="text-emerald-300">{m.peak_decode_tps} peak</span> t/s
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-zinc-900 overflow-hidden relative">
                      <div
                        className="absolute inset-y-0 left-0 bg-emerald-500/30 rounded-full"
                        style={{ width: `${peakPct}%` }}
                      />
                      <div
                        className="absolute inset-y-0 left-0 bg-cyan-400 rounded-full"
                        style={{ width: `${avgPct}%` }}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div className="rounded-lg bg-zinc-900/80 border border-zinc-800/80 p-2">
                      <div className="text-[10px] text-zinc-500">PREFILL AVG</div>
                      <div className="font-mono text-violet-300 font-semibold">{m.avg_prefill_tps} t/s</div>
                    </div>
                    <div className="rounded-lg bg-zinc-900/80 border border-zinc-800/80 p-2">
                      <div className="text-[10px] text-zinc-500">AVG DURATION</div>
                      <div className="font-mono text-zinc-100 font-semibold">{m.avg_duration_s}s</div>
                    </div>
                    <div className="rounded-lg bg-zinc-900/80 border border-zinc-800/80 p-2">
                      <div className="text-[10px] text-zinc-500">EST. DECODE TOK</div>
                      <div className="font-mono text-zinc-100 font-semibold">
                        {formatTokens(m.total_estimated_decode_tokens)}
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Per-PR Review Benchmark History Table */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden">
        <div className="px-4 py-3 border-b border-zinc-800 bg-zinc-950/70 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs font-semibold text-zinc-100">
            Per-PR Model Execution Log <span className="text-zinc-500 font-normal">({runs.length})</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              className="rounded-lg bg-zinc-900 border border-zinc-800 px-2.5 py-1 text-xs text-zinc-200"
            >
              <option value="">All Models</option>
              {byModel.map((m) => (
                <option key={m.model} value={m.model}>
                  {m.model}
                </option>
              ))}
            </select>
            <select
              value={repoFilter}
              onChange={(e) => setRepoFilter(e.target.value)}
              className="rounded-lg bg-zinc-900 border border-zinc-800 px-2.5 py-1 text-xs text-zinc-200"
            >
              <option value="">All Repos</option>
              {allRepos.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
        </div>

        {runs.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-500">No review runs match the current filters.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-950/40 border-b border-zinc-800 text-zinc-400 uppercase text-[10px] tracking-wider">
                <tr>
                  <th className="px-4 py-2.5">Pull Request</th>
                  <th className="px-3 py-2.5">Model (Finder / Checker)</th>
                  <th className="px-3 py-2.5">Verdict</th>
                  <th className="px-3 py-2.5 text-right">Decode t/s (Avg / Peak)</th>
                  <th className="px-3 py-2.5 text-right">Prefill t/s</th>
                  <th className="px-3 py-2.5 text-right">Duration</th>
                  <th className="px-3 py-2.5 text-right">Est. Tokens</th>
                  <th className="px-3 py-2.5 text-right">Peak VRAM</th>
                  <th className="px-4 py-2.5 text-right">Finished</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {runs.map((r) => (
                  <tr key={r.id} className="hover:bg-zinc-800/30">
                    <td className="px-4 py-2.5 max-w-xs">
                      <div className="font-mono text-cyan-300 font-medium">{r.pr_id}</div>
                      <div className="text-[11px] text-zinc-400 truncate">{r.pr_title || '—'}</div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px]">
                      <div className="text-zinc-100">{r.finder_model}</div>
                      {r.checker_model && r.checker_model !== r.finder_model && (
                        <div className="text-zinc-500">chk: {r.checker_model}</div>
                      )}
                      {(r.llm_requests > 0 || r.tool_calls > 0) && (
                        <div className="text-[10px] text-zinc-500">
                          {r.llm_requests} req · {r.tool_calls} tools
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusPill tone={verdictTone(r.verdict)}>{r.verdict || '—'}</StatusPill>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono whitespace-nowrap">
                      <span className="text-cyan-300 font-semibold">{r.avg_decode_tps}</span>
                      <span className="text-zinc-600"> / </span>
                      <span className="text-emerald-300">{r.peak_decode_tps}</span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-violet-300 whitespace-nowrap">
                      {r.avg_prefill_tps} / {r.peak_prefill_tps}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-zinc-200 whitespace-nowrap">
                      {r.duration_s}s
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-zinc-300 whitespace-nowrap">
                      {formatTokens(r.estimated_decode_tokens)}
                      {r.estimated_prefill_tokens > 0 && (
                        <div className="text-[10px] text-zinc-500">pre: {formatTokens(r.estimated_prefill_tokens)}</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-zinc-400 whitespace-nowrap">
                      {r.peak_vram_bytes ? formatBytes(r.peak_vram_bytes) : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-500 whitespace-nowrap">
                      {formatRelative(r.finished_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
