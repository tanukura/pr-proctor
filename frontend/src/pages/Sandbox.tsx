import { useState } from 'react'
import { Box, Play, RefreshCw, ShieldCheck, Square, Terminal } from 'lucide-react'
import { api } from '../api/client'
import { formatRelative, StatusPill, ToggleSwitch } from '../components/Shared'
import type { ProctorSettings, SandboxStatus } from '../types'

export function Sandbox({
  sandbox,
  settings,
  onGlobalRefresh,
}: {
  sandbox: SandboxStatus
  settings: ProctorSettings
  onGlobalRefresh: () => void
}) {
  const [busy, setBusy] = useState(false)

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      onGlobalRefresh()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <Box className="w-4 h-4 text-violet-400" />
              SmolVM / WSL2 MicroVM Isolation ({settings.wsl_distro})
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Static Prism reviews run first with zero code execution. SmolVM launches on-demand or automatically when
              P0/P1 blocking issues need reproduction in an isolated microVM.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => run(api.sandboxStatus)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} /> Refresh
            </button>
            {sandbox.daemon_running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => run(api.sandboxStop)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-rose-500/20 text-rose-300 border border-rose-500/40 hover:bg-rose-500/30 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" /> Stop sandboxd
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || !sandbox.smolmachines_installed}
                onClick={() => run(api.sandboxStart)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500 text-zinc-950 hover:bg-emerald-400 disabled:opacity-40 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" /> Start sandboxd
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="text-zinc-500 text-[10px] uppercase">WSL2 Distro</div>
            <div className="mt-1 flex items-center justify-between">
              <span className="font-mono text-zinc-100">{settings.wsl_distro}</span>
              <StatusPill tone={sandbox.wsl_available ? 'emerald' : 'rose'}>
                {sandbox.wsl_available ? 'Ready' : 'Offline'}
              </StatusPill>
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="text-zinc-500 text-[10px] uppercase">Hardware KVM</div>
            <div className="mt-1 flex items-center justify-between">
              <span className="font-mono text-zinc-100">/dev/kvm</span>
              <StatusPill tone={sandbox.kvm_available ? 'emerald' : 'rose'}>
                {sandbox.kvm_available ? 'Present' : 'Missing'}
              </StatusPill>
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 truncate" title={sandbox.kvm_detail}>
              {sandbox.kvm_detail || '—'}
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="text-zinc-500 text-[10px] uppercase">smolmachines Engine</div>
            <div className="mt-1 flex items-center justify-between">
              <span className="font-mono text-zinc-100">prism-venv</span>
              <StatusPill tone={sandbox.smolmachines_installed ? 'emerald' : 'amber'}>
                {sandbox.smolmachines_installed ? 'Installed' : 'Missing'}
              </StatusPill>
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
            <div className="text-zinc-500 text-[10px] uppercase">autoreviewer-sandboxd</div>
            <div className="mt-1 flex items-center justify-between">
              <span className="font-mono text-zinc-100">
                {sandbox.daemon_pid ? `PID ${sandbox.daemon_pid}` : 'Stopped'}
              </span>
              <StatusPill tone={sandbox.daemon_running ? 'emerald' : 'zinc'}>
                {sandbox.daemon_running ? 'Running' : 'Idle'}
              </StatusPill>
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">checked {formatRelative(sandbox.checked_at)}</div>
          </div>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-cyan-400 shrink-0 mt-0.5" />
            <div>
              <div className="text-xs font-semibold text-zinc-100">
                Auto-verify P0/P1 blocking findings in SmolVM
              </div>
              <div className="text-xs text-zinc-400 mt-0.5">
                When Prism returns <code>REQUEST_CHANGES</code> with blocking findings, automatically check out the PR
                and run its test suite in an isolated WSL2/SmolVM sandbox.
              </div>
            </div>
          </div>
          <ToggleSwitch
            checked={settings.smolvm_on_blocking}
            onChange={async (v) => {
              await api.updateSettings({ smolvm_on_blocking: v })
              onGlobalRefresh()
            }}
          />
        </div>
      </div>

      {/* Code Puppy Integration Card */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-3">
        <h3 className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
          <Terminal className="w-4 h-4 text-cyan-400" />
          Code Puppy `/sandbox` Skill Combo
        </h3>
        <p className="text-xs text-zinc-400 leading-relaxed">
          The installed <code>prism-sandbox-review</code> skill lets <strong>code-puppy</strong> check live Spark
          capacity via PR Proctor, run static Prism review first, and open an interactive <code>/sandbox</code> SmolVM
          session whenever you want to inspect, patch, or test an untrusted PR hands-on without risking your Windows
          host.
        </p>
        <div className="rounded-lg bg-black/70 border border-zinc-800 p-3 font-mono text-[11px] text-cyan-300 space-y-1">
          <div># Inside code-puppy:</div>
          <div>/sandbox</div>
          <div>Review tanukura/model-mapper#1 using prism-sandbox-review</div>
        </div>
      </div>
    </div>
  )
}
