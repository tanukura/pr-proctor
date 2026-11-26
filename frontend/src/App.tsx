import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  Box,
  Cpu,
  FolderGit2,
  Gauge,
  GitPullRequest,
  Power,
  ScrollText,
  Settings,
  Shield,
  Sliders,
} from 'lucide-react'
import { api } from './api/client'
import { LogDrawer } from './components/LogDrawer'
import { ModalOverlay, StatusPill, ToggleSwitch } from './components/Shared'
import { Logs } from './pages/Logs'
import { Models } from './pages/Models'
import { Overview } from './pages/Overview'
import { Performance } from './pages/Performance'
import { PullRequests } from './pages/PullRequests'
import { Repos } from './pages/Repos'
import { Sandbox } from './pages/Sandbox'
import type { ControlOverview, PostingMode, ProctorSettings } from './types'

type NavTab = 'overview' | 'prs' | 'repos' | 'models' | 'performance' | 'logs' | 'sandbox'

export default function App() {
  const [tab, setTab] = useState<NavTab>('overview')
  const [prScopeJump, setPrScopeJump] = useState<'all' | 'external' | 'org' | 'personal'>('all')
  const [overview, setOverview] = useState<ControlOverview | null>(null)
  const [logsOpen, setLogsOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftSettings, setDraftSettings] = useState<ProctorSettings | null>(null)
  const [initialSettingsJson, setInitialSettingsJson] = useState('')
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const data = await api.overview()
      setOverview(data)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const hasActivePr = Boolean(overview?.active_pr)
  useEffect(() => {
    refresh()
    const id = setInterval(refresh, hasActivePr ? 1500 : 3000)
    return () => clearInterval(id)
  }, [refresh, hasActivePr])

  const handleToggleMaster = async () => {
    if (!overview) return
    const next = await api.toggle({ enabled: !overview.settings.enabled })
    setOverview(next)
  }

  const handleToggleAutoYield = async () => {
    if (!overview) return
    const next = await api.toggle({ auto_yield: !overview.settings.auto_yield })
    setOverview(next)
  }

  const openSettingsModal = () => {
    if (!overview) return
    const copy = { ...overview.settings }
    setDraftSettings(copy)
    setInitialSettingsJson(JSON.stringify(copy))
    setSettingsOpen(true)
  }

  const saveSettingsModal = async () => {
    if (!draftSettings) return
    await api.updateSettings(draftSettings)
    await refresh()
  }

  const primary = overview?.endpoints.find((e) => e.endpoint_id === overview.auto_yield.primary_endpoint_id) || overview?.endpoints[0]
  const prActionCount = (overview?.counts.queued || 0) + (overview?.counts.outgoing_attention || 0)
  const navItems: { id: NavTab; label: string; icon: typeof Activity; badge?: number }[] = [
    { id: 'overview', label: 'Overview', icon: Activity },
    { id: 'prs', label: 'Pull Requests', icon: GitPullRequest, badge: prActionCount || undefined },
    { id: 'repos', label: 'Repos & Rules', icon: FolderGit2 },
    { id: 'models', label: 'Models & Sparks', icon: Cpu },
    { id: 'performance', label: 'Performance', icon: Gauge },
    { id: 'logs', label: 'Logs', icon: ScrollText },
    { id: 'sandbox', label: 'SmolVM Sandbox', icon: Box },
  ]

  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100">
      {/* Persistent Mission Control Header */}
      <header className="sticky top-0 z-30 border-b border-zinc-800 bg-zinc-950/95 backdrop-blur-md">
        <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-400 to-violet-500 flex items-center justify-center shadow-lg shadow-cyan-500/20">
              <Shield className="w-4 h-4 text-zinc-950" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold tracking-tight text-zinc-100">PR Proctor</h1>
                <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">
                  Tanukura
                </span>
              </div>
              <div className="text-[11px] text-zinc-500">
                {overview?.github_user ? `@${overview.github_user}` : 'Local Prism & Spark Mission Control'}
              </div>
            </div>
          </div>

          {/* Live Telemetry Mini-Strip & Master Controls */}
          {overview && (
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="hidden lg:flex items-center gap-2 px-3 py-1 rounded-lg border border-zinc-800 bg-zinc-900/80 text-xs">
                <span
                  className={`w-2 h-2 rounded-full ${
                    primary?.online
                      ? primary.status === 'active'
                        ? 'bg-cyan-400 animate-pulse'
                        : 'bg-emerald-400'
                      : 'bg-rose-500'
                  }`}
                />
                <span className="text-zinc-300 font-medium">{primary?.active_model || 'Spark'}</span>
                <span className="text-zinc-600">|</span>
                <span className="font-mono text-cyan-300">{primary?.decode_tps ?? 0} t/s</span>
                <span className="text-zinc-600">|</span>
                <span className="font-mono text-zinc-400">{primary?.connections ?? 0} conn</span>
              </div>

              <button
                type="button"
                onClick={handleToggleAutoYield}
                title="Automatically pause Prism dispatch when interactive workloads (e.g. code-puppy) use the Sparks"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                  overview.settings.auto_yield
                    ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                    : 'border-zinc-800 bg-zinc-900 text-zinc-400'
                }`}
              >
                <Sliders className="w-3.5 h-3.5" />
                Auto-Yield: {overview.settings.auto_yield ? 'ON' : 'OFF'}
              </button>

              {/* Master ON / OFF Switch */}
              <button
                type="button"
                onClick={handleToggleMaster}
                className={`inline-flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold tracking-wide border transition-all cursor-pointer ${
                  overview.settings.enabled
                    ? 'border-emerald-400/50 bg-emerald-500 text-zinc-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                {overview.settings.enabled ? 'PROCTOR ON' : 'PROCTOR OFF (BACKLOG)'}
              </button>

              <button
                type="button"
                onClick={openSettingsModal}
                className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
                title="Global Settings"
              >
                <Settings className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>

        {/* Navigation Bar */}
        <nav className="px-4 flex items-center gap-1 overflow-x-auto border-t border-zinc-900">
          {navItems.map((item) => {
            const Icon = item.icon
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 px-3 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'border-cyan-400 text-cyan-200'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-amber-500/20 text-amber-300 border border-amber-500/30">
                    {item.badge}
                  </span>
                )}
              </button>
            )
          })}
          {overview && (
            <div className="ml-auto hidden sm:flex items-center gap-2 py-1.5">
              <StatusPill tone="zinc">Identity: {overview.settings.posting_mode}</StatusPill>
            </div>
          )}
        </nav>
      </header>

      {/* Main Content */}
      <main className="flex-1 p-5 max-w-[1600px] w-full mx-auto">
        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            Backend connection issue: {error}
          </div>
        )}

        {!overview ? (
          <div className="py-20 text-center text-sm text-zinc-500">Connecting to PR Proctor backend...</div>
        ) : (
          <>
            {tab === 'overview' && (
              <Overview
                overview={overview}
                onRefresh={refresh}
                onNavigate={(next, prScope) => {
                  if (prScope) setPrScopeJump(prScope)
                  setTab(next)
                }}
              />
            )}
            {tab === 'prs' && (
              <PullRequests
                githubUser={overview.github_user}
                githubOrgs={overview.github_orgs}
                includeForks={overview.settings.include_forks}
                postingMode={overview.settings.posting_mode}
                prismAppConfigured={Boolean(overview.extra?.prism_app_configured)}
                initialScope={prScopeJump}
                onGlobalRefresh={refresh}
              />
            )}
            {tab === 'repos' && (
              <Repos
                globalPostingMode={overview.settings.posting_mode}
                githubUser={overview.github_user}
                githubOrgs={overview.github_orgs}
                includeForks={overview.settings.include_forks}
                onGlobalRefresh={refresh}
              />
            )}
            {tab === 'models' && (
              <Models settings={overview.settings} telemetry={overview.endpoints} onGlobalRefresh={refresh} />
            )}
            {tab === 'performance' && (
              <Performance activeRunMetrics={overview.extra?.active_run_metrics} />
            )}
            {tab === 'logs' && <Logs />}
            {tab === 'sandbox' && (
              <Sandbox sandbox={overview.sandbox} settings={overview.settings} onGlobalRefresh={refresh} />
            )}
          </>
        )}
      </main>

      {/* Collapsible Live Log Drawer */}
      <LogDrawer open={logsOpen} onToggle={() => setLogsOpen((o) => !o)} />

      {/* Global Settings Modal (with Click-Outside & Unsaved-Changes Guard) */}
      {settingsOpen && draftSettings && (
        <ModalOverlay
          title="PR Proctor Global Settings"
          subtitle="Configure posting identity, Smart Auto-Yield cooldown, polling cadence, and WSL2 Prism path."
          onClose={() => setSettingsOpen(false)}
          hasUnsavedChanges={JSON.stringify(draftSettings) !== initialSettingsJson}
          onSave={saveSettingsModal}
          maxWidth="max-w-xl"
        >
          <div className="space-y-4 text-xs">
            <div>
              <label className="block text-zinc-400 mb-1">Default GitHub Posting Identity</label>
              <select
                value={draftSettings.posting_mode}
                onChange={(e) =>
                  setDraftSettings({ ...draftSettings, posting_mode: e.target.value as PostingMode })
                }
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 text-zinc-100"
              >
                <option value="prism_app">Prism Bot App (default — dedicated GitHub App identity)</option>
                <option value="user_gh">User Account via gh CLI (local token, zero secrets on disk)</option>
                <option value="dashboard_only">Dashboard Only (local only — never post to GitHub)</option>
              </select>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className="block text-zinc-400 mb-1">Idle Probe (s)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={draftSettings.telemetry_interval_s}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      telemetry_interval_s: Math.max(1, Number(e.target.value) || 5),
                    })
                  }
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                />
                <div className="text-[10px] text-zinc-500 mt-0.5">Spark check when idle</div>
              </div>
              <div>
                <label className="block text-zinc-400 mb-1">Active Job Probe (s)</label>
                <input
                  type="number"
                  step={0.5}
                  min={0.5}
                  max={15}
                  value={draftSettings.active_probe_interval_s ?? 1.5}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      active_probe_interval_s: Math.max(0.5, Number(e.target.value) || 1.5),
                    })
                  }
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                />
                <div className="text-[10px] text-zinc-500 mt-0.5">tok/s sampling in job</div>
              </div>
              <div>
                <label className="block text-zinc-400 mb-1">GitHub Poll (s)</label>
                <input
                  type="number"
                  min={15}
                  max={3600}
                  value={draftSettings.poll_interval_s}
                  onChange={(e) =>
                    setDraftSettings({ ...draftSettings, poll_interval_s: Math.max(15, Number(e.target.value) || 60) })
                  }
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                />
                <div className="text-[10px] text-zinc-500 mt-0.5">PR discovery interval</div>
              </div>
              <div>
                <label className="block text-zinc-400 mb-1">Auto-Yield Cooldown</label>
                <input
                  type="number"
                  min={5}
                  max={600}
                  value={draftSettings.idle_cooldown_s}
                  onChange={(e) =>
                    setDraftSettings({ ...draftSettings, idle_cooldown_s: Math.max(5, Number(e.target.value) || 60) })
                  }
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                />
                <div className="text-[10px] text-zinc-500 mt-0.5">Wait (s) after busy</div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2">
                <label className="block text-zinc-400 mb-1">Prism Workspace Path</label>
                <input
                  type="text"
                  value={draftSettings.prism_workspace_dir}
                  onChange={(e) =>
                    setDraftSettings({ ...draftSettings, prism_workspace_dir: e.target.value })
                  }
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100 font-mono"
                />
              </div>
              <div>
                <label className="block text-zinc-400 mb-1">WSL2 Distro</label>
                <input
                  type="text"
                  value={draftSettings.wsl_distro}
                  onChange={(e) => setDraftSettings({ ...draftSettings, wsl_distro: e.target.value })}
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100 font-mono"
                />
              </div>
            </div>

            <div className="pt-1 space-y-3">
              <div className="flex flex-wrap items-center gap-6">
                <ToggleSwitch
                  label="Smart Auto-Yield"
                  checked={draftSettings.auto_yield}
                  onChange={(v) => setDraftSettings({ ...draftSettings, auto_yield: v })}
                />
                <ToggleSwitch
                  label="Auto-SmolVM on P0/P1"
                  checked={draftSettings.smolvm_on_blocking}
                  onChange={(v) => setDraftSettings({ ...draftSettings, smolvm_on_blocking: v })}
                />
                <ToggleSwitch
                  label="Include Forked Repos"
                  checked={draftSettings.include_forks}
                  onChange={(v) => setDraftSettings({ ...draftSettings, include_forks: v })}
                />
              </div>

              <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 space-y-2">
                <div className="text-[11px] font-medium text-zinc-200">
                  Submitted External PRs (Dashboard-Only Safety Lock)
                </div>
                <div className="flex flex-wrap items-center gap-6">
                  <ToggleSwitch
                    label="Track My External PRs"
                    checked={draftSettings.track_outgoing_prs ?? true}
                    onChange={(v) => setDraftSettings({ ...draftSettings, track_outgoing_prs: v })}
                  />
                  <ToggleSwitch
                    label="Include Closed / Merged External PRs"
                    checked={draftSettings.include_closed_outgoing ?? true}
                    onChange={(v) => setDraftSettings({ ...draftSettings, include_closed_outgoing: v })}
                  />
                </div>
                <p className="text-[11px] text-zinc-500">
                  Monitors PRs you submit to external repositories (CI checks, upstream bot/maintainer reviews, inline
                  comments) and enables 1-click local Prism self-reviews without ever posting upstream.
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-800">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="px-3 py-1.5 rounded-lg text-zinc-400 hover:bg-zinc-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  await saveSettingsModal()
                  setSettingsOpen(false)
                }}
                className="px-4 py-1.5 rounded-lg font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
              >
                Save Settings
              </button>
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  )
}
