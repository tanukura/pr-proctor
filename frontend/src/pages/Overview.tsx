import { useState } from 'react'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Box,
  CheckCircle2,
  Cpu,
  GitPullRequest,
  Lock,
  PauseCircle,
  PlayCircle,
  ScrollText,
  ShieldAlert,
  Square,
  Zap,
} from 'lucide-react'
import { api } from '../api/client'
import { formatBytes, formatRelative, StatusPill } from '../components/Shared'
import type { ControlOverview, TelemetryPoint, WorkflowPipelineNode } from '../types'

function formatAxisTick(v: number): string {
  if (v <= 0) return '0'
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`
  if (v >= 100) return Math.round(v).toString()
  if (v >= 10) return v.toFixed(0)
  return v.toFixed(1)
}

function computeNiceMax(rawMax: number, floor: number): number {
  const m = Math.max(floor, rawMax)
  const mag = Math.pow(10, Math.floor(Math.log10(m)))
  const norm = m / mag
  const nice = norm <= 1.2 ? 1.2 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10
  return nice * mag
}

function buildTicks(maxVal: number, logScale: boolean): number[] {
  if (logScale) {
    const logMax = Math.log10(1 + maxVal)
    return [0, 0.33, 0.66, 1].map((frac) => (frac === 0 ? 0 : Math.pow(10, frac * logMax) - 1))
  }
  return [0, maxVal / 3, (2 * maxVal) / 3, maxVal]
}

function DualAxisSparkChart({
  points,
  logScale,
}: {
  points: TelemetryPoint[]
  logScale: boolean
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  if (!points.length) {
    return (
      <div className="h-44 flex items-center justify-center text-xs text-zinc-500 border border-dashed border-zinc-800 rounded-lg">
        Collecting Spark telemetry samples...
      </div>
    )
  }

  const width = 620
  const height = 168
  const padL = 48
  const padR = 48
  const padT = 14
  const padB = 20
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const rawMaxPrefill = Math.max(0, ...points.map((p) => p.prefill_tps))
  const rawMaxDecode = Math.max(0, ...points.map((p) => p.decode_tps))
  const maxPrefill = computeNiceMax(rawMaxPrefill, 100)
  const maxDecode = computeNiceMax(rawMaxDecode, 20)

  const scaleNorm = (val: number, maxVal: number) => {
    const clamped = Math.max(0, Math.min(val, maxVal))
    if (logScale) {
      return Math.log10(1 + clamped) / Math.log10(1 + maxVal)
    }
    return maxVal > 0 ? clamped / maxVal : 0
  }

  const xAt = (i: number) => (points.length > 1 ? padL + (i / (points.length - 1)) * plotW : padL + plotW / 2)
  const yPrefill = (v: number) => padT + plotH - scaleNorm(v, maxPrefill) * plotH
  const yDecode = (v: number) => padT + plotH - scaleNorm(v, maxDecode) * plotH

  const prefillPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yPrefill(p.prefill_tps).toFixed(1)}`)
    .join(' ')
  const decodePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yDecode(p.decode_tps).toFixed(1)}`)
    .join(' ')
  const decodeArea = `${decodePath} L${xAt(points.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`

  const prefillTicks = buildTicks(maxPrefill, logScale)
  const decodeTicks = buildTicks(maxDecode, logScale)
  const hovered = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : null

  return (
    <div className="relative select-none">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-44 overflow-visible"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          const relX = ((e.clientX - rect.left) / rect.width) * width
          const clamped = Math.max(padL, Math.min(padL + plotW, relX))
          const ratio = (clamped - padL) / plotW
          setHoverIdx(Math.round(ratio * (points.length - 1)))
        }}
      >
        <defs>
          <linearGradient id="sparkDecodeGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.32" />
            <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {/* Horizontal Gridlines + Left (Prefill) & Right (Decode) Y-Axis Tick Marks */}
        {[0, 1, 2, 3].map((idx) => {
          const y = padT + plotH - (idx / 3) * plotH
          const pTick = prefillTicks[idx]
          const dTick = decodeTicks[idx]
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={y}
                x2={padL + plotW}
                y2={y}
                stroke="#27272a"
                strokeWidth="1"
                strokeDasharray={idx === 0 ? undefined : '2 3'}
              />
              {/* Left tick mark: Prefill t/s */}
              <line x1={padL - 4} y1={y} x2={padL} y2={y} stroke="#a78bfa" strokeWidth="1" opacity="0.7" />
              <text
                x={padL - 7}
                y={y + 3}
                textAnchor="end"
                fill="#c4b5fd"
                fontSize="9.5"
                fontFamily="ui-monospace,SFMono-Regular,monospace"
              >
                {formatAxisTick(pTick)}
              </text>
              {/* Right tick mark: Decode t/s */}
              <line
                x1={padL + plotW}
                y1={y}
                x2={padL + plotW + 4}
                y2={y}
                stroke="#22d3ee"
                strokeWidth="1"
                opacity="0.7"
              />
              <text
                x={padL + plotW + 7}
                y={y + 3}
                textAnchor="start"
                fill="#67e8f9"
                fontSize="9.5"
                fontFamily="ui-monospace,SFMono-Regular,monospace"
              >
                {formatAxisTick(dTick)}
              </text>
            </g>
          )
        })}

        {/* Vertical axis rails */}
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#5b21b6" strokeWidth="1" opacity="0.55" />
        <line
          x1={padL + plotW}
          y1={padT}
          x2={padL + plotW}
          y2={padT + plotH}
          stroke="#155e75"
          strokeWidth="1"
          opacity="0.55"
        />

        {/* Axis headers */}
        <text x={padL - 4} y={9} textAnchor="end" fill="#a78bfa" fontSize="8.5" fontWeight="600">
          PREFILL t/s
        </text>
        <text x={padL + plotW + 4} y={9} textAnchor="start" fill="#22d3ee" fontSize="8.5" fontWeight="600">
          DECODE t/s
        </text>

        {/* Series */}
        <path d={decodeArea} fill="url(#sparkDecodeGrad)" />
        <path d={prefillPath} fill="none" stroke="#a78bfa" strokeWidth="1.6" strokeDasharray="4 2.5" opacity="0.85" />
        <path d={decodePath} fill="none" stroke="#22d3ee" strokeWidth="2.1" />

        {/* Interactive Hover Crosshair */}
        {hovered && hoverIdx !== null && (
          <g>
            <line
              x1={xAt(hoverIdx)}
              y1={padT}
              x2={xAt(hoverIdx)}
              y2={padT + plotH}
              stroke="#71717a"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle cx={xAt(hoverIdx)} cy={yPrefill(hovered.prefill_tps)} r="3.5" fill="#a78bfa" stroke="#09090b" />
            <circle cx={xAt(hoverIdx)} cy={yDecode(hovered.decode_tps)} r="3.5" fill="#22d3ee" stroke="#09090b" />
          </g>
        )}

        {/* Bottom time bounds */}
        <text x={padL} y={height - 4} textAnchor="start" fill="#71717a" fontSize="9" fontFamily="ui-monospace,monospace">
          {points[0]?.timestamp?.slice(11, 19) || ''}
        </text>
        <text
          x={padL + plotW}
          y={height - 4}
          textAnchor="end"
          fill="#71717a"
          fontSize="9"
          fontFamily="ui-monospace,monospace"
        >
          {points[points.length - 1]?.timestamp?.slice(11, 19) || ''}
        </text>
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 mt-1">
        <span className="inline-flex items-center gap-3">
          <span className="inline-flex items-center gap-1 text-violet-300">
            <span className="w-2.5 h-0.5 bg-violet-400 inline-block" /> Left: Prefill t/s
          </span>
          <span className="inline-flex items-center gap-1 text-cyan-300">
            <span className="w-2.5 h-0.5 bg-cyan-400 inline-block" /> Right: Decode t/s
          </span>
        </span>
        {hovered ? (
          <span className="font-mono text-zinc-300">
            {hovered.timestamp.slice(11, 19)} · Pre: <span className="text-violet-300">{hovered.prefill_tps}</span> ·
            Dec: <span className="text-cyan-300">{hovered.decode_tps}</span> t/s
            {hovered.active_pr_id && <span className="text-zinc-400"> · {hovered.active_pr_id}</span>}
          </span>
        ) : (
          <span>
            Scale: {logScale ? 'log₁₀(1 + t/s)' : 'Linear'} · {points.length} samples
          </span>
        )}
      </div>
    </div>
  )
}

function pipelineNodeTone(
  status: WorkflowPipelineNode['status'],
): 'cyan' | 'emerald' | 'amber' | 'rose' | 'zinc' {
  switch (status) {
    case 'active':
      return 'cyan'
    case 'ready':
      return 'emerald'
    case 'holding':
      return 'amber'
    case 'attention':
      return 'rose'
    default:
      return 'zinc'
  }
}

export function Overview({
  overview,
  onRefresh,
  onNavigate,
}: {
  overview: ControlOverview
  onRefresh: () => void
  onNavigate: (
    tab: 'prs' | 'repos' | 'models' | 'performance' | 'logs' | 'sandbox',
    prScope?: 'all' | 'external' | 'org' | 'personal',
  ) => void
}) {
  const [logScale, setLogScale] = useState(false)
  const { settings, auto_yield: ay, endpoints, telemetry_history, sandbox, counts, active_pr } = overview
  const activeMetrics = overview.extra?.active_run_metrics
  const latestRun = overview.extra?.latest_run
  const pipeline = overview.extra?.workflow_pipeline || []
  const primary = endpoints.find((e) => e.endpoint_id === ay.primary_endpoint_id) || endpoints[0]

  // Compute active-window (non-idle!) Decode & Prefill stats from active job, else latest completed job, else active chart samples
  const activeDecodePts = telemetry_history.filter((p) => p.decode_tps > 0.1).map((p) => p.decode_tps)
  const activePrefillPts = telemetry_history.filter((p) => p.prefill_tps > 0.1).map((p) => p.prefill_tps)
  const chartAvgDecode = activeDecodePts.length
    ? Number((activeDecodePts.reduce((a, b) => a + b, 0) / activeDecodePts.length).toFixed(1))
    : 0
  const chartPeakDecode = activeDecodePts.length ? Number(Math.max(...activeDecodePts).toFixed(1)) : 0
  const chartAvgPrefill = activePrefillPts.length
    ? Number((activePrefillPts.reduce((a, b) => a + b, 0) / activePrefillPts.length).toFixed(1))
    : 0
  const chartPeakPrefill = activePrefillPts.length ? Number(Math.max(...activePrefillPts).toFixed(1)) : 0

  const jobStats = activeMetrics
    ? {
        label: `Active Job (${activeMetrics.pr_id})`,
        avgDecode: activeMetrics.avg_decode_tps,
        peakDecode: activeMetrics.peak_decode_tps,
        avgPrefill: activeMetrics.avg_prefill_tps,
        peakPrefill: activeMetrics.peak_prefill_tps,
      }
    : latestRun && (latestRun.peak_decode_tps > 0 || latestRun.peak_prefill_tps > 0)
      ? {
          label: `Last Job (${latestRun.pr_id})`,
          avgDecode: latestRun.avg_decode_tps,
          peakDecode: latestRun.peak_decode_tps,
          avgPrefill: latestRun.avg_prefill_tps,
          peakPrefill: latestRun.peak_prefill_tps,
        }
      : {
          label: 'Active Window (idle excluded)',
          avgDecode: chartAvgDecode,
          peakDecode: chartPeakDecode,
          avgPrefill: chartAvgPrefill,
          peakPrefill: chartPeakPrefill,
        }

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
      {/* Live End-to-End Workflow Pipeline */}
      {pipeline.length > 0 && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/75 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <ArrowRight className="w-4 h-4 text-cyan-400" />
                Live End-to-End Workflow Pipeline — What Stage Things Are At &amp; Why
              </h2>
              <p className="text-xs text-zinc-400">
                Every stage below shows its real-time gate state and the exact reason PRs are advancing or holding. Click
                any stage to inspect or configure it.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('prs', 'external')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-cyan-500/35 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 cursor-pointer"
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              Submitted External PRs ({counts.outgoing_open ?? 0} open
              {(counts.outgoing_attention ?? 0) > 0 ? ` · ${counts.outgoing_attention} need attention` : ''})
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-6 gap-2.5">
            {pipeline.map((node) => {
              const tone = pipelineNodeTone(node.status)
              const borderCls =
                node.status === 'active'
                  ? 'border-cyan-500/50 bg-cyan-500/10'
                  : node.status === 'holding'
                    ? 'border-amber-500/35 bg-amber-500/5'
                    : node.status === 'attention'
                      ? 'border-rose-500/40 bg-rose-500/5'
                      : 'border-zinc-800 bg-zinc-950/65'
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() =>
                    onNavigate(node.target_tab, node.id === 'verdict' && (counts.outgoing_attention ?? 0) > 0 ? 'external' : 'all')
                  }
                  className={`text-left rounded-lg border ${borderCls} hover:border-zinc-600 p-3 flex flex-col justify-between gap-2 transition-colors cursor-pointer`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-zinc-800 text-[10px] font-mono font-bold text-zinc-200">
                        {node.step}
                      </span>
                      <StatusPill tone={tone}>{node.badge}</StatusPill>
                    </div>
                    <div className="text-xs font-semibold text-zinc-100 leading-snug">{node.title}</div>
                  </div>
                  <p className="text-[11px] text-zinc-400 leading-relaxed border-t border-zinc-800/80 pt-1.5">
                    <span className="text-zinc-500 font-medium">Why: </span>
                    {node.why}
                  </p>
                </button>
              )
            })}
          </div>
        </div>
      )}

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

        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400 uppercase tracking-wider">PR Workflow &amp; Outgoing</span>
              <GitPullRequest className="w-4 h-4 text-violet-400" />
            </div>
            <div className="mt-2 flex items-baseline gap-3">
              <button
                type="button"
                onClick={() => onNavigate('prs', 'all')}
                className="flex items-baseline gap-1.5 hover:opacity-80 cursor-pointer"
              >
                <span className="text-2xl font-bold text-zinc-100">{counts.queued ?? 0}</span>
                <span className="text-xs text-zinc-400">queued</span>
              </button>
              <span className="text-zinc-700">·</span>
              <button
                type="button"
                onClick={() => onNavigate('prs', 'external')}
                className="flex items-baseline gap-1.5 hover:opacity-80 cursor-pointer"
              >
                <span className="text-xl font-bold text-cyan-300">{counts.outgoing_open ?? 0}</span>
                <span className="text-xs text-zinc-400">external open</span>
              </button>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
            <StatusPill tone="emerald">
              <CheckCircle2 className="w-3 h-3" /> {counts.approved ?? 0} approved
            </StatusPill>
            {(counts.changes_requested ?? 0) > 0 && (
              <StatusPill tone="rose">
                <ShieldAlert className="w-3 h-3" /> {counts.changes_requested} blocked
              </StatusPill>
            )}
            {(counts.outgoing_attention ?? 0) > 0 ? (
              <button type="button" onClick={() => onNavigate('prs', 'external')} className="cursor-pointer">
                <StatusPill tone="rose">
                  <ArrowUpRight className="w-3 h-3" /> {counts.outgoing_attention} ext attention
                </StatusPill>
              </button>
            ) : (
              <StatusPill tone="zinc">
                <Lock className="w-3 h-3" /> Ext: Dashboard Only
              </StatusPill>
            )}
          </div>
        </div>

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

      {/* Throughput Dual-Axis Graph + Active / Latest Review */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
                <Activity className="w-4 h-4 text-cyan-400" />
                Live Spark Cluster Throughput
              </h2>
              <p className="text-xs text-zinc-400">
                Idle probe {settings.telemetry_interval_s}s · Active job probe {settings.active_probe_interval_s ?? 1.5}
                s · Auto-Yield cooldown {settings.idle_cooldown_s}s
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setLogScale(false)}
                  className={`px-2 py-0.5 rounded font-medium cursor-pointer ${
                    !logScale ? 'bg-cyan-500/20 text-cyan-200' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Linear
                </button>
                <button
                  type="button"
                  onClick={() => setLogScale(true)}
                  className={`px-2 py-0.5 rounded font-mono font-medium cursor-pointer ${
                    logScale ? 'bg-cyan-500/20 text-cyan-200' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  log()
                </button>
              </div>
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

          <DualAxisSparkChart points={telemetry_history} logScale={logScale} />

          {/* Active-Window (Idle Excluded) Peak & Avg Stats Bar */}
          <div className="pt-2 border-t border-zinc-800/80">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-zinc-500 mb-2">
              <span>{jobStats.label}</span>
              <span>Start → End (idle excluded)</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
              <div className="rounded-lg bg-zinc-950/70 border border-violet-500/20 px-3 py-2">
                <div className="text-[10px] text-zinc-500">AVG PREFILL</div>
                <div className="text-violet-300 font-semibold">{jobStats.avgPrefill} t/s</div>
              </div>
              <div className="rounded-lg bg-zinc-950/70 border border-violet-500/30 px-3 py-2">
                <div className="text-[10px] text-zinc-500">PEAK PREFILL</div>
                <div className="text-violet-200 font-semibold">{jobStats.peakPrefill} t/s</div>
              </div>
              <div className="rounded-lg bg-zinc-950/70 border border-cyan-500/20 px-3 py-2">
                <div className="text-[10px] text-zinc-500">AVG DECODE</div>
                <div className="text-cyan-300 font-semibold">{jobStats.avgDecode} t/s</div>
              </div>
              <div className="rounded-lg bg-zinc-950/70 border border-emerald-500/30 px-3 py-2">
                <div className="text-[10px] text-zinc-500">PEAK DECODE</div>
                <div className="text-emerald-300 font-semibold">{jobStats.peakDecode} t/s</div>
              </div>
            </div>
          </div>
        </div>

        {/* Active / Latest Prism Review Card */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 flex flex-col">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <Zap className={`w-4 h-4 ${active_pr ? 'text-cyan-400 animate-pulse' : 'text-amber-400'}`} />
              {active_pr ? 'Active Prism Review' : 'Prism Review Activity'}
            </h2>
            {active_pr ? (
              <button
                type="button"
                onClick={handleCancelActive}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs bg-rose-500/15 text-rose-300 border border-rose-500/30 hover:bg-rose-500/25 cursor-pointer"
              >
                <Square className="w-3 h-3" /> Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onNavigate('logs')}
                className="inline-flex items-center gap-1 text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer"
              >
                <ScrollText className="w-3.5 h-3.5" /> Logs
              </button>
            )}
          </div>

          {active_pr ? (
            <div className="flex-1 flex flex-col gap-2 min-h-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-mono text-cyan-300 truncate">{active_pr.id}</span>
                <StatusPill tone="cyan">reviewing</StatusPill>
              </div>
              <div className="text-sm font-medium text-zinc-100 line-clamp-2">{active_pr.title}</div>
              <div className="text-xs text-zinc-400">
                by @{active_pr.author} · started {formatRelative(active_pr.started_at)}
              </div>
              {activeMetrics && (
                <div className="grid grid-cols-2 gap-1.5 text-[11px] font-mono">
                  <div className="rounded bg-zinc-950/70 border border-zinc-800 px-2 py-1 text-cyan-300">
                    Dec: {activeMetrics.avg_decode_tps} / {activeMetrics.peak_decode_tps} t/s
                  </div>
                  <div className="rounded bg-zinc-950/70 border border-zinc-800 px-2 py-1 text-violet-300">
                    Pre: {activeMetrics.avg_prefill_tps} / {activeMetrics.peak_prefill_tps} t/s
                  </div>
                </div>
              )}
              <pre className="mt-1 flex-1 max-h-48 overflow-y-auto rounded-lg bg-black/70 border border-zinc-800 p-2.5 font-mono text-[10px] leading-relaxed text-zinc-300 whitespace-pre-wrap">
                {active_pr.review_logs || 'Waiting for Prism output...'}
              </pre>
            </div>
          ) : latestRun ? (
            <div className="flex-1 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="text-[11px] uppercase tracking-wider text-zinc-500">
                  Standby · Last Completed Review
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-mono text-cyan-300 truncate">{latestRun.pr_id}</span>
                  <StatusPill
                    tone={
                      latestRun.verdict === 'APPROVE'
                        ? 'emerald'
                        : latestRun.verdict === 'REQUEST_CHANGES' || latestRun.verdict === 'ERROR'
                          ? 'rose'
                          : 'violet'
                    }
                  >
                    {latestRun.verdict}
                  </StatusPill>
                </div>
                <div className="text-xs font-medium text-zinc-100 line-clamp-2">{latestRun.pr_title}</div>
                <div className="text-[11px] text-zinc-400 font-mono">
                  {latestRun.finder_model} · {latestRun.duration_s}s · {formatRelative(latestRun.finished_at)}
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] font-mono pt-1">
                  <div className="rounded-lg bg-zinc-950/70 border border-zinc-800 p-2">
                    <div className="text-[9px] text-zinc-500">DECODE AVG / PEAK</div>
                    <div className="text-cyan-300 font-semibold">
                      {latestRun.avg_decode_tps} / {latestRun.peak_decode_tps} t/s
                    </div>
                  </div>
                  <div className="rounded-lg bg-zinc-950/70 border border-zinc-800 p-2">
                    <div className="text-[9px] text-zinc-500">PREFILL AVG / PEAK</div>
                    <div className="text-violet-300 font-semibold">
                      {latestRun.avg_prefill_tps} / {latestRun.peak_prefill_tps} t/s
                    </div>
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-zinc-500 border-t border-zinc-800/80 pt-2">
                {settings.enabled
                  ? 'Dispatcher ON — next queued PR will stream live here as soon as it starts.'
                  : 'Master switch is OFF — flip PROCTOR ON or click Play on any PR to watch live.'}
              </p>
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
