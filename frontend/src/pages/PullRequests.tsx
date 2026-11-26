import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Box,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitMerge,
  Globe,
  History,
  Lock,
  MessageSquare,
  Play,
  RefreshCw,
  Send,
  SkipForward,
  Terminal,
  User,
  XCircle,
} from 'lucide-react'
import { api } from '../api/client'
import { formatRelative, ModalOverlay, StatusPill } from '../components/Shared'
import type { PostingMode, PRItem, RepoConfig, WorkflowStage } from '../types'

type ScopeFilter = 'all' | 'external' | 'org' | 'personal'

const WORKFLOW_FILTER_TABS: { id: string; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Needs Attention' },
  { id: 'queued_held', label: 'Queued / Held' },
  { id: 'active', label: 'Active Review' },
  { id: 'awaiting_upstream', label: 'Awaiting Upstream' },
  { id: 'ready_to_land', label: 'Ready to Land' },
  { id: 'closed_merged', label: 'Merged / Closed' },
]

const LIFECYCLE_STEPS: { idx: number; label: string; desc: string }[] = [
  { idx: 0, label: '1. Synced & Triage', desc: 'Discovered on GitHub & checked against repo policy' },
  { idx: 1, label: '2. Queued', desc: 'Waiting on Master Switch, Auto-Yield, or active slot' },
  { idx: 2, label: '3. Prism / SmolVM', desc: 'Local Finder + Verifier lenses & sandbox check' },
  { idx: 3, label: '4. Feedback & CI', desc: 'Upstream maintainer/bot reviews, inline notes & CI' },
  { idx: 4, label: '5. Ready / Landed', desc: 'Approved to merge or merged/closed upstream' },
]

function stageStepIndex(stage: WorkflowStage): number {
  switch (stage) {
    case 'discovered':
    case 'skipped':
      return 0
    case 'queued':
      return 1
    case 'reviewing':
    case 'sandbox_verifying':
    case 'error':
      return 2
    case 'changes_needed':
    case 'awaiting_upstream':
      return 3
    case 'ready_to_land':
    case 'merged':
    case 'closed':
      return 4
    default:
      return 0
  }
}

function stageLabel(stage: WorkflowStage): string {
  switch (stage) {
    case 'discovered':
      return 'Held at Triage'
    case 'queued':
      return 'Queued in Backlog'
    case 'reviewing':
      return 'Prism Reviewing'
    case 'sandbox_verifying':
      return 'SmolVM Checking'
    case 'changes_needed':
      return 'Needs Changes / Fix'
    case 'awaiting_upstream':
      return 'Awaiting Upstream / CI'
    case 'ready_to_land':
      return 'Ready to Land'
    case 'merged':
      return 'Merged'
    case 'closed':
      return 'Closed'
    case 'skipped':
      return 'Skipped'
    case 'error':
      return 'Review Error'
    default:
      return stage || 'Discovered'
  }
}

function stageTone(stage: WorkflowStage): 'emerald' | 'cyan' | 'amber' | 'rose' | 'violet' | 'zinc' {
  switch (stage) {
    case 'ready_to_land':
      return 'emerald'
    case 'merged':
      return 'violet'
    case 'reviewing':
    case 'sandbox_verifying':
      return 'cyan'
    case 'queued':
    case 'awaiting_upstream':
      return 'amber'
    case 'changes_needed':
    case 'error':
      return 'rose'
    default:
      return 'zinc'
  }
}

function matchesWorkflowFilter(pr: PRItem, filter: string): boolean {
  const st = pr.workflow_stage || pr.status
  switch (filter) {
    case 'all':
      return true
    case 'attention':
      return st === 'changes_needed' || st === 'error' || pr.status === 'changes_requested' || pr.status === 'error'
    case 'queued_held':
      return st === 'queued' || st === 'discovered'
    case 'active':
      return st === 'reviewing' || st === 'sandbox_verifying' || pr.status === 'reviewing' || pr.status === 'smolvm_verifying'
    case 'awaiting_upstream':
      return st === 'awaiting_upstream'
    case 'ready_to_land':
      return st === 'ready_to_land'
    case 'closed_merged':
      return st === 'merged' || st === 'closed' || pr.pr_state === 'merged' || pr.pr_state === 'closed'
    default:
      return true
  }
}

function isOrgOwner(
  owner: string,
  repoMeta: RepoConfig | undefined,
  githubUser: string,
  githubOrgs: string[],
): boolean {
  if (githubOrgs.some((o) => o.toLowerCase() === owner.toLowerCase())) return true
  if (githubUser && owner.toLowerCase() === githubUser.toLowerCase()) return false
  return repoMeta?.owner_type !== 'user'
}

function MiniStageProgress({ stage }: { stage: WorkflowStage }) {
  const activeIdx = stageStepIndex(stage)
  const tone = stageTone(stage)
  const activeDot =
    tone === 'emerald'
      ? 'bg-emerald-400'
      : tone === 'violet'
        ? 'bg-violet-400'
        : tone === 'cyan'
          ? 'bg-cyan-400 animate-pulse'
          : tone === 'rose'
            ? 'bg-rose-400'
            : tone === 'amber'
              ? 'bg-amber-400'
              : 'bg-zinc-400'

  return (
    <div className="inline-flex items-center gap-1" title={`Lifecycle step ${activeIdx + 1} of 5`}>
      {[0, 1, 2, 3, 4].map((idx) => (
        <span
          key={idx}
          className={`h-1.5 rounded-full transition-all ${
            idx === activeIdx
              ? `w-4 ${activeDot}`
              : idx < activeIdx
                ? 'w-2 bg-cyan-500/50'
                : 'w-2 bg-zinc-800'
          }`}
        />
      ))}
    </div>
  )
}

export function PullRequests({
  githubUser,
  githubOrgs,
  includeForks,
  postingMode,
  prismAppConfigured,
  initialScope = 'all',
  onGlobalRefresh,
}: {
  githubUser: string
  githubOrgs: string[]
  includeForks: boolean
  postingMode: PostingMode
  prismAppConfigured: boolean
  initialScope?: ScopeFilter
  onGlobalRefresh: () => void
}) {
  const [prs, setPrs] = useState<PRItem[]>([])
  const [reposByName, setReposByName] = useState<Map<string, RepoConfig>>(new Map())
  const [filter, setFilter] = useState('all')
  const [scope, setScope] = useState<ScopeFilter>(initialScope)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [polling, setPolling] = useState(false)
  const [selected, setSelected] = useState<PRItem | null>(null)
  const [detailTab, setDetailTab] = useState<'upstream' | 'report' | 'logs' | 'smolvm'>('report')
  const [sandboxCmd, setSandboxCmd] = useState('')
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    setScope(initialScope)
  }, [initialScope])

  const load = async () => {
    const [list, repos] = await Promise.all([api.listPrs(), api.listRepos()])
    setPrs(list)
    setReposByName(new Map(repos.map((r) => [r.full_name.toLowerCase(), r])))
    setSelected((prev) => {
      if (!prev) return null
      return list.find((p) => p.id === prev.id) || prev
    })
  }

  useEffect(() => {
    load()
    const id = setInterval(load, 4000)
    return () => clearInterval(id)
  }, [])

  const flash = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 4500)
  }

  const handlePoll = async () => {
    setPolling(true)
    try {
      const res = await api.pollRepos()
      await load()
      onGlobalRefresh()
      flash(`Synced watched repos & outgoing external PRs — ${res.seen_open_prs} PR(s) checked.`)
    } catch (err) {
      flash(`Poll failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPolling(false)
    }
  }

  const runAction = async (label: string, fn: () => Promise<unknown>) => {
    try {
      const res = (await fn()) as { message?: string } | undefined
      await load()
      onGlobalRefresh()
      flash(res?.message || `${label} completed.`)
    } catch (err) {
      flash(`${label} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const openModal = (pr: PRItem) => {
    setSelected(pr)
    const preferUpstream =
      pr.is_external_submission || (!pr.report_markdown && (pr.upstream_reviews?.length > 0 || pr.checks_summary?.length > 0))
    setDetailTab(preferUpstream ? 'upstream' : 'report')
    setSandboxCmd('')
  }

  const classified = prs
    .map((pr) => {
      const owner = pr.repo_full_name.split('/')[0] || ''
      const repoMeta = reposByName.get(pr.repo_full_name.toLowerCase())
      const isExternal = Boolean(pr.is_external_submission)
      const isOrg = !isExternal && isOrgOwner(owner, repoMeta, githubUser, githubOrgs)
      return { pr, owner, isExternal, isOrg, isFork: !isExternal && Boolean(repoMeta?.is_fork) }
    })
    .filter((x) => includeForks || !x.isFork)

  const externalCount = classified.filter((x) => x.isExternal).length
  const externalAttentionCount = classified.filter(
    (x) => x.isExternal && x.pr.pr_state === 'open' && x.pr.workflow_stage === 'changes_needed',
  ).length
  const orgPrCount = classified.filter((x) => !x.isExternal && x.isOrg).length
  const personalPrCount = classified.filter((x) => !x.isExternal && !x.isOrg).length

  const scoped = classified.filter(({ isExternal, isOrg }) => {
    if (scope === 'external') return isExternal
    if (scope === 'org') return !isExternal && isOrg
    if (scope === 'personal') return !isExternal && !isOrg
    return true
  })

  const filtered = scoped.filter(({ pr }) => matchesWorkflowFilter(pr, filter))

  // Stage counts across current scope for the interactive Workflow Bar
  const stageBucketCounts = [0, 1, 2, 3, 4].map(
    (stepIdx) => scoped.filter(({ pr }) => stageStepIndex(pr.workflow_stage || pr.status) === stepIdx).length,
  )

  // Group PRs: External Submitted groups vs Organization vs Personal
  const groupsMap = new Map<
    string,
    { key: string; owner: string; isExternal: boolean; isOrg: boolean; repos: Map<string, PRItem[]> }
  >()
  for (const { pr, owner, isExternal, isOrg } of filtered) {
    const gKey = `${isExternal ? 'ext' : 'mgd'}:${owner.toLowerCase()}`
    let grp = groupsMap.get(gKey)
    if (!grp) {
      grp = { key: gKey, owner, isExternal, isOrg, repos: new Map() }
      groupsMap.set(gKey, grp)
    }
    const rList = grp.repos.get(pr.repo_full_name) || []
    rList.push(pr)
    grp.repos.set(pr.repo_full_name, rList)
  }

  const ownerGroups = Array.from(groupsMap.values())
    .map((g) => ({
      key: g.key,
      owner: g.owner,
      isExternal: g.isExternal,
      isOrg: g.isOrg,
      totalPrs: Array.from(g.repos.values()).reduce((sum, arr) => sum + arr.length, 0),
      repoBuckets: Array.from(g.repos.entries())
        .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .map(([repoFullName, items]) => ({
          repoFullName,
          items: items.sort((a, b) => {
            // Open PRs before closed/merged, then highest PR number
            const aOpen = a.pr_state === 'open' ? 0 : 1
            const bOpen = b.pr_state === 'open' ? 0 : 1
            if (aOpen !== bOpen) return aOpen - bOpen
            return b.number - a.number
          }),
        })),
    }))
    .sort((a, b) => {
      // If user explicitly picked 'all', show Orgs -> Personal -> Submitted External (or External first if attention needed)
      const rank = (x: { isExternal: boolean; isOrg: boolean }) => (x.isOrg ? 0 : !x.isExternal ? 1 : 2)
      if (rank(a) !== rank(b)) return rank(a) - rank(b)
      return a.owner.toLowerCase().localeCompare(b.owner.toLowerCase())
    })

  const toggleGroup = (key: string) => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))

  return (
    <div className="space-y-4">
      {/* Top Scope & Workflow Filter Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Scope Segmented Toggle: All | Submitted (External) | Orgs | Personal */}
          <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
            {(
              [
                { id: 'all', label: 'All', count: classified.length, attn: 0 },
                { id: 'external', label: 'Submitted (External)', count: externalCount, attn: externalAttentionCount },
                { id: 'org', label: 'Orgs', count: orgPrCount, attn: 0 },
                { id: 'personal', label: 'Personal', count: personalPrCount, attn: 0 },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setScope(opt.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  scope === opt.id
                    ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
              >
                {opt.id === 'external' && <ArrowUpRight className="w-3.5 h-3.5 text-cyan-400" />}
                <span>{opt.label}</span>
                <span className="opacity-70 font-mono">{opt.count}</span>
                {opt.attn > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-rose-500/25 text-rose-200 border border-rose-500/40">
                    {opt.attn}!
                  </span>
                )}
              </button>
            ))}
          </div>

          {/* Workflow Stage Filter Pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            {WORKFLOW_FILTER_TABS.map((t) => {
              const count = scoped.filter(({ pr }) => matchesWorkflowFilter(pr, t.id)).length
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setFilter(t.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                    filter === t.id
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                      : 'bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-zinc-200'
                  }`}
                >
                  {t.label} <span className="opacity-70 ml-1 font-mono">{count}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={polling}
            onClick={async () => {
              setPolling(true)
              try {
                const imp = await api.importPrismHistory()
                const res = await api.pollRepos()
                await load()
                onGlobalRefresh()
                flash(
                  `Synced GitHub (${res.seen_open_prs} PRs) & imported ${imp.imported_runs} local Prism workflow record(s).`,
                )
              } catch (err) {
                flash(`Sync failed: ${err instanceof Error ? err.message : String(err)}`)
              } finally {
                setPolling(false)
              }
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-50 cursor-pointer"
          >
            <History className="w-3.5 h-3.5" />
            Sync Prism History
          </button>
          <button
            type="button"
            disabled={polling}
            onClick={handlePoll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${polling ? 'animate-spin' : ''}`} />
            Poll GitHub Now
          </button>
        </div>
      </div>

      {/* Visual 5-Stage Lifecycle Map across current scope */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
          {LIFECYCLE_STEPS.map((st, idx) => {
            const count = stageBucketCounts[idx]
            const targetFilter =
              idx === 0
                ? 'queued_held'
                : idx === 1
                  ? 'queued_held'
                  : idx === 2
                    ? 'active'
                    : idx === 3
                      ? 'attention'
                      : 'ready_to_land'
            return (
              <button
                key={st.idx}
                type="button"
                onClick={() => setFilter(filter === targetFilter ? 'all' : targetFilter)}
                className="text-left rounded-lg border border-zinc-800/90 bg-zinc-950/60 hover:border-zinc-700 px-3 py-2 transition-colors cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-zinc-200">{st.label}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded text-[10px] font-mono ${
                      count > 0 ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30' : 'bg-zinc-900 text-zinc-500'
                    }`}
                  >
                    {count}
                  </span>
                </div>
                <div className="text-[10px] text-zinc-500 mt-0.5 leading-snug">{st.desc}</div>
              </button>
            )
          })}
        </div>
      </div>

      {scope === 'external' && (
        <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/5 px-3.5 py-2.5 text-xs text-cyan-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-cyan-400 shrink-0" />
            <span>
              <strong>Dashboard-Only Safety Lock Active:</strong> Pull requests you submit to external repositories are
              monitored for upstream CI checks, bot reviews, and inline comments. You can run local Prism self-reviews (
              <strong>Play</strong>) and SmolVM repro checks anytime — PR Proctor will <strong>never</strong> post,
              approve, or merge on external repos.
            </span>
          </div>
        </div>
      )}

      {scope !== 'external' && postingMode === 'prism_app' && !prismAppConfigured && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
            <span>
              Posting Identity is <strong>Prism Bot App</strong>, but GitHub App credentials (
              <code>GITHUB_APP_ID</code> + <code>.pem</code>) are not configured yet — verdicts on managed repos stay
              local until configured or switched.
            </span>
          </div>
          <button
            type="button"
            onClick={async () => {
              await api.updateSettings({ posting_mode: 'user_gh' })
              onGlobalRefresh()
              flash('Switched Posting Identity to User via gh CLI — you can now approve managed PRs on GitHub.')
            }}
            className="px-2.5 py-1 rounded-md text-xs font-medium bg-amber-400 text-zinc-950 hover:bg-amber-300 cursor-pointer shrink-0"
          >
            Switch to User (gh CLI)
          </button>
        </div>
      )}

      {toast && (
        <div className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-2 text-xs text-cyan-200">
          {toast}
        </div>
      )}

      {ownerGroups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-10 text-center text-sm text-zinc-500">
          No pull requests match this workflow filter. Click <strong>Poll GitHub Now</strong> to sync watched repos and
          your outgoing external PRs.
        </div>
      ) : (
        <div className="space-y-4">
          {ownerGroups.map((group) => {
            const isCollapsed = !!collapsed[group.key]
            return (
              <div key={group.key} className="rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggleGroup(group.key)}
                  className="w-full px-4 py-2.5 bg-zinc-950/80 border-b border-zinc-800 flex items-center justify-between gap-3 hover:bg-zinc-900/90 transition-colors cursor-pointer"
                >
                  <div className="flex flex-wrap items-center gap-2.5">
                    {isCollapsed ? (
                      <ChevronRight className="w-4 h-4 text-zinc-500" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-zinc-500" />
                    )}
                    {group.isExternal ? (
                      <Globe className="w-4 h-4 text-emerald-400" />
                    ) : group.isOrg ? (
                      <Building2 className="w-4 h-4 text-cyan-400" />
                    ) : (
                      <User className="w-4 h-4 text-violet-400" />
                    )}
                    <span className="font-mono font-semibold text-sm text-zinc-100">{group.owner}</span>
                    {group.isExternal ? (
                      <>
                        <StatusPill tone="emerald">Submitted External</StatusPill>
                        <StatusPill tone="zinc">
                          <Lock className="w-3 h-3" /> Dashboard Only
                        </StatusPill>
                      </>
                    ) : (
                      <StatusPill tone={group.isOrg ? 'cyan' : 'violet'}>
                        {group.isOrg ? 'Organization' : 'Personal'}
                      </StatusPill>
                    )}
                  </div>
                  <span className="text-xs text-zinc-400">
                    <strong className="text-zinc-200">{group.totalPrs}</strong> PR{group.totalPrs === 1 ? '' : 's'} ·{' '}
                    {group.repoBuckets.length} repo{group.repoBuckets.length === 1 ? '' : 's'}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-950/40 border-b border-zinc-800/80 text-zinc-400 uppercase text-[10px] tracking-wider">
                        <tr>
                          <th className="px-4 py-2.5">Pull Request</th>
                          <th className="px-3 py-2.5">Author / State</th>
                          <th className="px-3 py-2.5">CI &amp; Upstream</th>
                          <th className="px-3 py-2.5">Workflow Stage &amp; Why</th>
                          <th className="px-3 py-2.5">SmolVM</th>
                          <th className="px-3 py-2.5">Updated</th>
                          <th className="px-4 py-2.5 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60">
                        {group.repoBuckets.flatMap((bucket) => [
                          <tr key={`hdr-${bucket.repoFullName}`} className="bg-zinc-950/35">
                            <td colSpan={7} className="px-4 py-1.5 font-mono text-[11px] font-semibold text-zinc-300">
                              {bucket.repoFullName}
                              <span className="ml-2 text-zinc-500 font-normal">({bucket.items.length})</span>
                            </td>
                          </tr>,
                          ...bucket.items.map((pr) => {
                            const stage = pr.workflow_stage || pr.status
                            const checksTotal = pr.checks_summary?.length || 0
                            const checksFailed =
                              pr.checks_summary?.filter((c) => c.conclusion === 'failure').length || 0
                            const feedbackCount = pr.upstream_reviews?.length || 0
                            const inlineCount =
                              pr.upstream_reviews?.filter((u) => u.kind === 'inline_comment').length || 0

                            return (
                              <tr
                                key={pr.id}
                                onClick={() => openModal(pr)}
                                className="hover:bg-zinc-800/40 transition-colors cursor-pointer align-top"
                              >
                                <td className="px-4 py-3 max-w-sm">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-cyan-300 font-medium">#{pr.number}</span>
                                    {pr.pr_state === 'merged' && <StatusPill tone="violet">merged</StatusPill>}
                                    {pr.pr_state === 'closed' && <StatusPill tone="zinc">closed</StatusPill>}
                                    {pr.is_draft && <StatusPill tone="zinc">draft</StatusPill>}
                                    {!pr.is_external_submission && pr.github_posted && (
                                      <StatusPill tone={pr.github_approved ? 'emerald' : 'cyan'}>
                                        {pr.github_approved ? 'GH Approved' : 'GH Posted'}
                                      </StatusPill>
                                    )}
                                    {pr.verdict && (
                                      <StatusPill
                                        tone={
                                          pr.verdict === 'APPROVE'
                                            ? 'emerald'
                                            : pr.verdict === 'REQUEST_CHANGES'
                                              ? 'rose'
                                              : 'cyan'
                                        }
                                      >
                                        Local Prism: {pr.verdict}
                                      </StatusPill>
                                    )}
                                  </div>
                                  <div className="text-zinc-100 font-medium mt-1 line-clamp-2">{pr.title}</div>
                                  <div className="text-[10px] font-mono text-zinc-500 mt-0.5 truncate">
                                    {pr.head_ref || pr.head_sha.slice(0, 7)} → {pr.base_ref}
                                  </div>
                                </td>

                                <td className="px-3 py-3 whitespace-nowrap">
                                  <div className="text-zinc-200">@{pr.author}</div>
                                  <span className="text-[10px] uppercase text-zinc-500">
                                    {pr.is_external_submission ? 'you → external' : pr.author_category}
                                  </span>
                                </td>

                                <td className="px-3 py-3 whitespace-nowrap">
                                  <div className="flex flex-col items-start gap-1">
                                    <StatusPill
                                      tone={
                                        pr.ci_status === 'success'
                                          ? 'emerald'
                                          : pr.ci_status === 'failure'
                                            ? 'rose'
                                            : pr.ci_status === 'pending'
                                              ? 'amber'
                                              : 'zinc'
                                      }
                                    >
                                      CI: {pr.ci_status}
                                    </StatusPill>
                                    {checksTotal > 0 && (
                                      <span className="text-[10px] font-mono text-zinc-400">
                                        {checksFailed > 0
                                          ? `${checksFailed}/${checksTotal} failed`
                                          : `${checksTotal} check${checksTotal === 1 ? '' : 's'}`}
                                      </span>
                                    )}
                                    {feedbackCount > 0 && (
                                      <span className="inline-flex items-center gap-1 text-[10px] text-cyan-300">
                                        <MessageSquare className="w-3 h-3" />
                                        {inlineCount > 0
                                          ? `${inlineCount} inline · ${feedbackCount} total`
                                          : `${feedbackCount} review note${feedbackCount === 1 ? '' : 's'}`}
                                      </span>
                                    )}
                                  </div>
                                </td>

                                <td className="px-3 py-3 max-w-md">
                                  <div className="space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <StatusPill tone={stageTone(stage)}>{stageLabel(stage)}</StatusPill>
                                      <MiniStageProgress stage={stage} />
                                    </div>
                                    {pr.stage_reason && (
                                      <div className="text-[11px] text-zinc-200 leading-snug">
                                        <span className="text-zinc-500 font-medium">Why: </span>
                                        {pr.stage_reason}
                                      </div>
                                    )}
                                    {pr.next_action && (
                                      <div className="text-[10px] text-zinc-400 leading-snug">
                                        <span className="text-cyan-400/80 font-medium">Next: </span>
                                        {pr.next_action}
                                      </div>
                                    )}
                                  </div>
                                </td>

                                <td className="px-3 py-3 whitespace-nowrap">
                                  {pr.smolvm_status ? (
                                    <StatusPill
                                      tone={
                                        pr.smolvm_status === 'passed'
                                          ? 'emerald'
                                          : pr.smolvm_status === 'running'
                                            ? 'cyan'
                                            : 'amber'
                                      }
                                    >
                                      {pr.smolvm_status}
                                    </StatusPill>
                                  ) : (
                                    <span className="text-zinc-600">—</span>
                                  )}
                                </td>

                                <td className="px-3 py-3 text-zinc-400 whitespace-nowrap">
                                  {formatRelative(pr.updated_at)}
                                  {pr.duration_s > 0 && <div className="text-[10px] text-zinc-500">{pr.duration_s}s</div>}
                                </td>

                                <td className="px-4 py-3 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                                  <div className="inline-flex items-center gap-1.5">
                                    {!pr.is_external_submission && pr.status === 'approved' && !pr.github_approved && (
                                      <button
                                        type="button"
                                        title="Manually approve this managed PR on GitHub now"
                                        onClick={() => runAction('Approve on GH', () => api.approvePr(pr))}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/40 text-[11px] font-medium cursor-pointer"
                                      >
                                        <Check className="w-3.5 h-3.5" /> Approve
                                      </button>
                                    )}
                                    {!pr.is_external_submission && pr.github_approved && pr.pr_state === 'open' && (
                                      <button
                                        type="button"
                                        title="Squash merge approved PR on GitHub"
                                        onClick={() => runAction('Squash Merge', () => api.mergePr(pr))}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-violet-500/20 text-violet-300 hover:bg-violet-500/30 border border-violet-500/40 text-[11px] font-medium cursor-pointer"
                                      >
                                        <GitMerge className="w-3.5 h-3.5" /> Merge
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      title={
                                        pr.is_external_submission
                                          ? 'Run local Prism self-review now (Dashboard Only — never posts upstream)'
                                          : 'Run Prism review now'
                                      }
                                      onClick={() => runAction('Prism self-review', () => api.reviewNowPr(pr))}
                                      className="p-1.5 rounded-md bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/25 border border-cyan-500/30 cursor-pointer"
                                    >
                                      <Play className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      title="Verify in isolated WSL2 SmolVM sandbox"
                                      onClick={() => runAction('SmolVM check', () => api.sandboxPr(pr))}
                                      className="p-1.5 rounded-md bg-violet-500/15 text-violet-300 hover:bg-violet-500/25 border border-violet-500/30 cursor-pointer"
                                    >
                                      <Box className="w-3.5 h-3.5" />
                                    </button>
                                    {!pr.is_external_submission && (
                                      <button
                                        type="button"
                                        title="Skip PR"
                                        onClick={() => runAction('Skip', () => api.skipPr(pr))}
                                        className="p-1.5 rounded-md bg-zinc-800 text-zinc-400 hover:text-zinc-100 border border-zinc-700 cursor-pointer"
                                      >
                                        <SkipForward className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )
                          }),
                        ])}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Workflow-Aware PR Detail Modal */}
      {selected && (
        <ModalOverlay
          title={`${selected.id} — ${selected.title}`}
          subtitle={`@${selected.author} (${selected.is_external_submission ? 'submitted to external repo' : selected.author_category}) · ${selected.head_ref || selected.head_sha.slice(0, 7)} → ${selected.base_ref} · State: ${selected.pr_state || 'open'} · CI: ${selected.ci_status}`}
          onClose={() => setSelected(null)}
          maxWidth="max-w-5xl"
        >
          <div className="space-y-4">
            {/* Lifecycle Stepper + Causal Why / Next Action Banner */}
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {LIFECYCLE_STEPS.map((st) => {
                  const curIdx = stageStepIndex(selected.workflow_stage || selected.status)
                  const isCurrent = st.idx === curIdx
                  const isDone = st.idx < curIdx
                  return (
                    <div
                      key={st.idx}
                      className={`rounded-lg border px-2.5 py-2 text-[11px] ${
                        isCurrent
                          ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-100 font-semibold'
                          : isDone
                            ? 'border-emerald-500/25 bg-emerald-500/5 text-emerald-300'
                            : 'border-zinc-800/80 bg-zinc-900/40 text-zinc-500'
                      }`}
                    >
                      <div className="truncate">{st.label}</div>
                    </div>
                  )
                })}
              </div>

              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 pt-1 border-t border-zinc-800/80 text-xs">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill tone={stageTone(selected.workflow_stage || selected.status)}>
                      {stageLabel(selected.workflow_stage || selected.status)}
                    </StatusPill>
                    {selected.verdict && <StatusPill tone="cyan">Local Prism: {selected.verdict}</StatusPill>}
                    {selected.review_decision && (
                      <StatusPill
                        tone={
                          selected.review_decision === 'APPROVED'
                            ? 'emerald'
                            : selected.review_decision === 'CHANGES_REQUESTED'
                              ? 'rose'
                              : 'amber'
                        }
                      >
                        GitHub: {selected.review_decision.replace('_', ' ')}
                      </StatusPill>
                    )}
                  </div>
                  {selected.stage_reason && (
                    <p className="text-zinc-200 leading-relaxed">
                      <strong className="text-zinc-400">Why it is here: </strong>
                      {selected.stage_reason}
                    </p>
                  )}
                  {selected.next_action && (
                    <p className="text-cyan-300/90 leading-relaxed flex items-center gap-1.5">
                      <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                      <span>{selected.next_action}</span>
                    </p>
                  )}
                </div>

                {selected.url && (
                  <a
                    href={selected.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 text-xs text-cyan-300 shrink-0"
                  >
                    Open on GitHub <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </div>

            {/* Action Bar (Enforces Dashboard-Only Lock on External PRs) */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => runAction('Local Prism review', () => api.reviewNowPr(selected))}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  {selected.is_external_submission ? 'Run Local Prism Self-Review' : 'Review Now'}
                </button>

                {selected.is_external_submission ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-zinc-800 bg-zinc-900/90 text-zinc-400">
                    <Lock className="w-3.5 h-3.5 text-cyan-400" />
                    Locked to Dashboard Only (External Repo — Never Posts Upstream)
                  </span>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => runAction('Post Review', () => api.postPr(selected))}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-zinc-700 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" /> Post Review
                    </button>
                    <button
                      type="button"
                      onClick={() => runAction('Approve PR', () => api.approvePr(selected))}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/40 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" /> Approve on GH
                    </button>
                    <button
                      type="button"
                      onClick={() => runAction('Merge PR', () => api.mergePr(selected))}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-violet-500/20 text-violet-300 hover:bg-violet-500/30 border border-violet-500/40 cursor-pointer"
                    >
                      <GitMerge className="w-3.5 h-3.5" /> Squash Merge
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Detail Tabs */}
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 pb-2">
              <button
                type="button"
                onClick={() => setDetailTab('upstream')}
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  detailTab === 'upstream' ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Upstream Feedback &amp; Checks
                <span className="px-1.5 py-0.2 rounded bg-zinc-900 text-[10px] font-mono text-zinc-300">
                  {(selected.upstream_reviews?.length || 0) + (selected.checks_summary?.length || 0)}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setDetailTab('report')}
                className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  detailTab === 'report' ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Local Prism Report
              </button>
              <button
                type="button"
                onClick={() => setDetailTab('logs')}
                className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  detailTab === 'logs' ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Raw Prism Logs
              </button>
              <button
                type="button"
                onClick={() => setDetailTab('smolvm')}
                className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                  detailTab === 'smolvm' ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                SmolVM Verification
              </button>
            </div>

            {detailTab === 'upstream' && (
              <div className="space-y-4 max-h-[50vh] overflow-y-auto pr-1">
                {/* GitHub CI Check Runs */}
                <div className="space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    GitHub Status Checks ({selected.checks_summary?.length || 0})
                  </div>
                  {!selected.checks_summary?.length ? (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-500">
                      No GitHub check-runs reported on this commit yet.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {selected.checks_summary.map((chk, idx) => (
                        <div
                          key={`${chk.name}-${idx}`}
                          className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {chk.conclusion === 'failure' ? (
                              <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                            ) : chk.status === 'pending' ? (
                              <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            )}
                            <span className="font-mono text-zinc-200 truncate">{chk.name}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <StatusPill
                              tone={
                                chk.conclusion === 'failure'
                                  ? 'rose'
                                  : chk.status === 'pending'
                                    ? 'amber'
                                    : chk.conclusion === 'success'
                                      ? 'emerald'
                                      : 'zinc'
                              }
                            >
                              {chk.conclusion}
                            </StatusPill>
                            {chk.details_url && (
                              <a
                                href={chk.details_url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-cyan-400 hover:underline text-[11px]"
                              >
                                Details ↗
                              </a>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Upstream Reviews, Bot Verdicts & Inline Code Comments */}
                <div className="space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Maintainer &amp; Bot Reviews / Inline Diff Comments ({selected.upstream_reviews?.length || 0})
                  </div>
                  {!selected.upstream_reviews?.length ? (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 text-xs text-zinc-500">
                      No upstream reviews or inline diff comments posted on GitHub yet.
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {selected.upstream_reviews.map((item, idx) => {
                        const tone =
                          item.state === 'APPROVED' || item.state === 'APPROVE'
                            ? 'emerald'
                            : item.state === 'CHANGES_REQUESTED' || item.state === 'REQUEST_CHANGES'
                              ? 'rose'
                              : item.kind === 'inline_comment'
                                ? 'cyan'
                                : 'zinc'
                        return (
                          <div
                            key={`${item.author}-${item.submitted_at}-${idx}`}
                            className="rounded-lg border border-zinc-800 bg-zinc-950/80 p-3 space-y-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-zinc-100">@{item.author}</span>
                                {item.is_bot && <StatusPill tone="violet">bot</StatusPill>}
                                <StatusPill tone={tone}>
                                  {item.kind === 'inline_comment' ? 'INLINE CODE COMMENT' : item.state}
                                </StatusPill>
                                {item.path && (
                                  <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-cyan-300">
                                    {item.path}
                                    {item.line ? `:${item.line}` : ''}
                                  </span>
                                )}
                                {item.commit_oid && (
                                  <span className="font-mono text-[10px] text-zinc-500">
                                    @{item.commit_oid.slice(0, 7)}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-2 text-[11px] text-zinc-500">
                                {item.submitted_at && <span>{formatRelative(item.submitted_at)}</span>}
                                {item.url && (
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-cyan-400 hover:underline"
                                  >
                                    View ↗
                                  </a>
                                )}
                              </div>
                            </div>
                            <pre className="whitespace-pre-wrap font-mono text-[11px] text-zinc-200 leading-relaxed bg-black/40 rounded p-2.5 border border-zinc-900 overflow-x-auto">
                              {item.body}
                            </pre>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {detailTab === 'report' && (
              <pre className="rounded-lg bg-zinc-950 border border-zinc-800 p-4 text-xs text-zinc-200 whitespace-pre-wrap font-mono max-h-[48vh] overflow-y-auto">
                {selected.report_markdown ||
                  (selected.is_external_submission
                    ? 'No local Prism self-review has been run on this external PR yet. Click "Run Local Prism Self-Review" above to run Finder + Verifier lenses locally on your Spark cluster (never posts upstream).'
                    : 'No Prism report generated yet. Click "Review Now" to run Prism on this PR.')}
              </pre>
            )}

            {detailTab === 'logs' && (
              <pre className="rounded-lg bg-black/80 border border-zinc-800 p-4 text-[11px] text-zinc-300 whitespace-pre-wrap font-mono max-h-[48vh] overflow-y-auto">
                {selected.review_logs || 'No local Prism execution logs yet.'}
              </pre>
            )}

            {detailTab === 'smolvm' && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={sandboxCmd}
                    onChange={(e) => setSandboxCmd(e.target.value)}
                    placeholder="Optional test command inside WSL2/SmolVM (blank = auto-detect pytest / bun test)"
                    className="flex-1 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-500"
                  />
                  <button
                    type="button"
                    onClick={() => runAction('SmolVM Sandbox', () => api.sandboxPr(selected, sandboxCmd))}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-violet-500 text-zinc-950 hover:bg-violet-400 cursor-pointer"
                  >
                    <Terminal className="w-3.5 h-3.5" /> Run in Sandbox
                  </button>
                </div>
                <pre className="rounded-lg bg-black/80 border border-zinc-800 p-4 text-[11px] text-zinc-300 whitespace-pre-wrap font-mono max-h-[42vh] overflow-y-auto">
                  {selected.smolvm_output || 'No sandbox verification has run for this PR yet.'}
                </pre>
              </div>
            )}
          </div>
        </ModalOverlay>
      )}
    </div>
  )
}
