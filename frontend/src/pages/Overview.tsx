import { Activity, Box, CheckCircle2, Cpu, GitPullRequest, PauseCircle, PlayCircle, ShieldAlert, Square, Zap } from 'lucide-react'
import { api } from '../api/client'
import { formatBytes, formatRelative, StatusPill } from '../components/Shared'
import type { ControlOverview, TelemetryPoint } from '../types'

function Sparkline({ points }: { points: TelemetryPoint[] }) {
  const width = 520
  const height = 96
  if (!points.length) {
    return (
      <div className="h-24 flex items-center justify-center text-xs text-zinc-500 border border-dashed border-zinc-800 rounded-lg">
        Collecting Spark telemetry samples...
      </div>
    )
  }
  const maxTps = Math.max(10, ...points.map((p) => Math.max(p.decode_tps, p.prefill_tps)))
  const step = points.length > 1 ? width / (points.length - 1) : width

  const toPath = (getter: (p: TelemetryPoint) => number) =>
    points
      .map((p, i) => {
        const x = i * step
        const y = height - 8 - (Math.min(getter(p), maxTps) / maxTps) * (height - 16)
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')

  const decodePath = toPath((p) => p.decode_tps)
  const prefillPath = toPath((p) => p.prefill_tps)
  const areaPath = `${decodePath} L${width},${height} L0,${height} Z`

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-24 overflow-visible">
        <defs>
          <linearGradient id="sparkDecodeGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.35" />
            <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill="url(#sparkDecodeGrad)" />
        <path d={prefillPath} fill="none" stroke="#a78bfa" strokeWidth="1.5" strokeDasharray="3 3" opacity="0.7" />
        <path d={decodePath} fill="none" stroke="#22d3ee" strokeWidth="2" />
      </svg>
      <div className="flex items-center justify-between text-[11px] text-zinc-500 mt-1">
        <span className="inline-flex items-center gap-3">
          <span className="inline-flex items-center gap-1 text-cyan-300">
            <span className="w-2 h-0.5 bg-cyan-400 inline-block" /> Decode tok/s
          </span>
          <span className="inline-flex items-center gap-1 text-violet-300">
            <span className="w-2 h-0.5 bg-violet-400 inline-block" /> Prefill tok/s
          </span>
        </span>
        <span>Peak scale: {maxTps.toFixed(0)} tok/s · {points.length} samples</span>
      </div>
    </div>
  )
}

export function Overview({
  overview,
  onRefresh,
  onNavigate,
}: {
  overview: ControlOverview
  onRefresh: () => void
  onNavigate: (tab: 'prs' | 'repos' | 'models' | 'performance' | 'sandbox') => void
}) {
  const { settings, auto_yield: ay, endpoints, telemetry_history, sandbox, counts, active_pr } = overview
  const activeMetrics = overview.extra?.active_run_metrics
  const primary = endpoints.find((e) => e.endpoint_id === ay.primary_endpoint_id) || endpoints[0]

  const ayTone =
    ay.state === 'ready'
      ? 'emerald'
      : ay.state === 'yielding_busy' || ay.state === 'cooling_down'
        ? 'amber'
        : ay.state === 'offline'
          ? 'rose'
          : 'zinc'

  const handleCancelActive = async () => {
    await api.cancelActive()
    onRefresh()
  }

  return (
    <div className="space-y-5">
      {/* Top KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400 uppercase tracking-wider">Dispatcher State</span>
            {settings.enabled ? (
              <PlayCircle className="w-4 h-4 text-emerald-400" />
            ) : (
              <PauseCircle className="w-4 h-4 text-amber-400" />
            )}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-lg font-semibold text-zinc-100">
              {settings.enabled ? 'Active' : 'Paused (Backlogging)'}
            </span>
          </div>
          <div className="mt-2">
            <StatusPill tone={ayTone}>{ay.state.replace('_', ' ')}</StatusPill>
          </div>
          <p className="text-xs text-zinc-400 mt-2 leading-relaxed">{ay.reason}</p>
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400 uppercase tracking-wider">Primary LLM Cluster</span>
            <Cpu className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-lg font-semibold text-zinc-100 truncate">
              {primary?.active_model || primary?.name || 'None'}
            </span>
            <StatusPill tone={primary?.online ? (primary.status === 'active' ? 'cyan' : 'emerald') : 'rose'}>
              {primary?.status || 'offline'}
            </StatusPill>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-lg bg-zinc-950/70 p-2 border border-zinc-800/80">
              <div className="text-zinc-500 text-[10px]">CONNS</div>
              <div className="font-mono font-semibold text-zinc-100">
                {primary?.connections ?? 0}
                {primary?.max_batch_size ? `/${primary.max_batch_size}` : ''}
              </div>
            </div>
            <div className="rounded-lg bg-zinc-950/70 p-2 border border-zinc-800/80">
              <div className="text-zinc-500 text-[10px]">DECODE</div>
              <div className="font-mono font-semibold text-cyan-300">{primary?.decode_tps ?? 0} t/s</div>
            </div>
            <div className="rounded-lg bg-zinc-950/70 p-2 border border-zinc-800/80">
              <div className="text-zinc-500 text-[10px]">VRAM</div>
              <div className="font-mono font-semibold text-zinc-100">
                {primary?.memory_active_bytes ? formatBytes(primary.memory_active_bytes) : '—'}
              </div>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('prs')}
          className="text-left rounded-xl border border-zinc-800 bg-zinc-900/70 hover:border-zinc-700 p-4 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400 uppercase tracking-wider">PR Backlog & Verdicts</span>
            <GitPullRequest className="w-4 h-4 text-violet-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-zinc-100">{counts.queued ?? 0}</span>
            <span className="text-xs text-zinc-400">queued in backlog</span>
          </div>
          <div className="mt-3 flex flex-wrap gap-2 text-xs">
            <StatusPill tone="emerald">
              <CheckCircle2 className="w-3 h-3" /> {counts.approved ?? 0} approved
            </StatusPill>
            <StatusPill tone="rose">
              <ShieldAlert className="w-3 h-3" /> {counts.changes_requested ?? 0} blocked
            </StatusPill>
            <StatusPill tone="zinc">{counts.total ?? 0} total</StatusPill>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('sandbox')}
          className="text-left rounded-xl border border-zinc-800 bg-zinc-900/70 hover:border-zinc-700 p-4 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-400 uppercase tracking-wider">SmolVM Sandbox (WSL2)</span>
            <Box className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-lg font-semibold text-zinc-100">
              {sandbox.daemon_running ? 'Daemon Ready' : sandbox.kvm_available ? 'KVM Standby' : 'Unavailable'}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <StatusPill tone={sandbox.kvm_available ? 'emerald' : 'rose'}>
              /dev/kvm {sandbox.kvm_available ? 'OK' : 'Missing'}
            </StatusPill>
            <StatusPill tone={settings.smolvm_on_blocking ? 'cyan' : 'zinc'}>
              Auto-repro {settings.smolvm_on_blocking ? 'ON' : 'OFF'}
            </StatusPill>
          </div>
          <p className="text-[11px] text-zinc-500 mt-2 truncate">{sandbox.kvm_detail || 'WSL2 Ubuntu'}</p>
        </button>
      </div>

      {/* Throughput Sparkline + Active Review */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Activity className="w-4 h-4 text-cyan-400" />
                Live Spark Cluster Throughput
              </h2>
              <p className="text-xs text-zinc-400">
                Real-time decode/prefill activity driving Smart Auto-Yield ({settings.idle_cooldown_s}s idle cooldown)
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onNavigate('performance')}
                className="px-2.5 py-1 rounded-lg text-xs border border-cyan-500/30 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 cursor-pointer"
              >
                Model t/s History →
              </button>
              <button
                type="button"
                onClick={() => api.probeAllEndpoints().then(onRefresh)}
                className="px-2.5 py-1 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer"
              >
                Probe Now
              </button>
            </div>
          </div>
          <Sparkline points={telemetry_history} />
        </div>

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 flex flex-col">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <Zap className="w-4 h-4 text-amber-400" />
              Active Prism Review
            </h2>
            {active_pr && (
              <button
                type="button"
                onClick={handleCancelActive}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs bg-rose-500/15 text-rose-300 border border-rose-500/30 hover:bg-rose-500/25 cursor-pointer"
              >
                <Square className="w-3 h-3" /> Stop
              </button>
            )}
          </div>

          {active_pr ? (
            <div className="flex-1 flex flex-col gap-2 min-h-0">
              <div className="text-xs font-mono text-cyan-300">{active_pr.id}</div>
              <div className="text-sm font-medium text-zinc-100 line-clamp-2">{active_pr.title}</div>
              <div className="text-xs text-zinc-400">
                by @{active_pr.author} · started {formatRelative(active_pr.started_at)}
              </div>
              {activeMetrics && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusPill tone="cyan">{activeMetrics.avg_decode_tps} avg t/s</StatusPill>
                  <StatusPill tone="emerald">{activeMetrics.peak_decode_tps} peak t/s</StatusPill>
                </div>
              )}
              <pre className="mt-1 flex-1 max-h-36 overflow-y-auto rounded-lg bg-black/60 border border-zinc-800 p-2 font-mono text-[10px] text-zinc-300 whitespace-pre-wrap">
                {active_pr.review_logs || 'Waiting for Prism output...'}
              </pre>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-6 text-xs text-zinc-500">
              <p>No Prism review currently executing.</p>
              <p className="mt-1 text-zinc-600">
                {settings.enabled
                  ? 'Waiting for next queued PR when Sparks are idle.'
                  : 'Master switch is OFF — flip ON in the header to drain the backlog.'}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Registered Endpoints Quick Strip */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold text-zinc-100">Connected LLM Endpoints</h2>
          <button
            type="button"
            onClick={() => onNavigate('models')}
            className="text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer"
          >
            Configure Finder / Checker →
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {endpoints.map((ep) => (
            <div
              key={ep.endpoint_id}
              className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-100 truncate">{ep.name}</div>
                <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                  {ep.active_model || (ep.online ? `${ep.available_models.length} models` : ep.error || 'Offline')}
                </div>
              </div>
              <StatusPill tone={ep.online ? (ep.status === 'active' ? 'cyan' : 'emerald') : 'zinc'}>
                {ep.status}
              </StatusPill>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
