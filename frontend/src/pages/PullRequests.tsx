import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Box,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitMerge,
  History,
  Play,
  RefreshCw,
  Send,
  SkipForward,
  Terminal,
  User,
} from 'lucide-react'
import { api } from '../api/client'
import { formatRelative, ModalOverlay, StatusPill } from '../components/Shared'
import type { PostingMode, PRItem, PRStatus, RepoConfig } from '../types'

type ScopeFilter = 'all' | 'org' | 'personal'

const STATUS_TABS: { id: string; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'queued', label: 'Queued' },
  { id: 'reviewing', label: 'Active' },
  { id: 'approved', label: 'Approved' },
  { id: 'changes_requested', label: 'Changes Requested' },
  { id: 'discovered', label: 'Discovered' },
  { id: 'error', label: 'Errors' },
]

function statusTone(s: PRStatus): 'emerald' | 'cyan' | 'amber' | 'rose' | 'violet' | 'zinc' {
  switch (s) {
    case 'approved':
      return 'emerald'
    case 'reviewing':
    case 'smolvm_verifying':
      return 'cyan'
    case 'queued':
      return 'amber'
    case 'changes_requested':
    case 'error':
      return 'rose'
    case 'partial':
      return 'violet'
    default:
      return 'zinc'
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

export function PullRequests({
  githubUser,
  githubOrgs,
  includeForks,
  postingMode,
  prismAppConfigured,
  onGlobalRefresh,
}: {
  githubUser: string
  githubOrgs: string[]
  includeForks: boolean
  postingMode: PostingMode
  prismAppConfigured: boolean
  onGlobalRefresh: () => void
}) {
  const [prs, setPrs] = useState<PRItem[]>([])
  const [reposByName, setReposByName] = useState<Map<string, RepoConfig>>(new Map())
  const [filter, setFilter] = useState('all')
  const [scope, setScope] = useState<ScopeFilter>('all')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [polling, setPolling] = useState(false)
  const [selected, setSelected] = useState<PRItem | null>(null)
  const [detailTab, setDetailTab] = useState<'report' | 'logs' | 'smolvm'>('report')
  const [sandboxCmd, setSandboxCmd] = useState('')
  const [toast, setToast] = useState<string | null>(null)

  const load = async () => {
    const [list, repos] = await Promise.all([api.listPrs(), api.listRepos()])
    setPrs(list)
    setReposByName(new Map(repos.map((r) => [r.full_name.toLowerCase(), r])))
    if (selected) {
      const fresh = list.find((p) => p.id === selected.id)
      if (fresh) setSelected(fresh)
    }
  }

  useEffect(() => {
    load()
    const id = setInterval(load, 4000)
    return () => clearInterval(id)
  }, [])

  const flash = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 4000)
  }

  const handlePoll = async () => {
    setPolling(true)
    try {
      const res = await api.pollRepos()
      await load()
      onGlobalRefresh()
      flash(`Polled watched repos — ${res.seen_open_prs} open PR(s) synced.`)
    } catch (err) {
      flash(`Poll failed: ${err}`)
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
      flash(`${label} failed: ${err}`)
    }
  }

  const classified = prs
    .map((pr) => {
      const owner = pr.repo_full_name.split('/')[0] || ''
      const repoMeta = reposByName.get(pr.repo_full_name.toLowerCase())
      const isOrg = isOrgOwner(owner, repoMeta, githubUser, githubOrgs)
      return { pr, owner, isOrg, isFork: Boolean(repoMeta?.is_fork) }
    })
    .filter((x) => includeForks || !x.isFork)

  const orgPrCount = classified.filter((x) => x.isOrg).length
  const personalPrCount = classified.filter((x) => !x.isOrg).length

  const scoped = classified.filter(({ isOrg }) => {
    if (scope === 'org' && !isOrg) return false
    if (scope === 'personal' && isOrg) return false
    return true
  })

  const filtered = scoped.filter(({ pr }) => {
    if (filter === 'all') return true
    if (filter === 'reviewing') return pr.status === 'reviewing' || pr.status === 'smolvm_verifying'
    return pr.status === filter
  })

  // Group PRs by Organization first (alphabetical), then Personal; within each owner, grouped/sorted by repo & PR number
  const orgGroupsMap = new Map<string, { owner: string; isOrg: boolean; repos: Map<string, PRItem[]> }>()
  for (const { pr, owner, isOrg } of filtered) {
    const oKey = owner.toLowerCase()
    let grp = orgGroupsMap.get(oKey)
    if (!grp) {
      grp = { owner, isOrg, repos: new Map() }
      orgGroupsMap.set(oKey, grp)
    }
    const rList = grp.repos.get(pr.repo_full_name) || []
    rList.push(pr)
    grp.repos.set(pr.repo_full_name, rList)
  }

  const orgGroups = Array.from(orgGroupsMap.values())
    .map((g) => ({
      owner: g.owner,
      isOrg: g.isOrg,
      totalPrs: Array.from(g.repos.values()).reduce((sum, arr) => sum + arr.length, 0),
      repoBuckets: Array.from(g.repos.entries())
        .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .map(([repoFullName, items]) => ({
          repoFullName,
          items: items.sort((a, b) => b.number - a.number),
        })),
    }))
    .sort((a, b) => {
      if (a.isOrg !== b.isOrg) return a.isOrg ? -1 : 1
      return a.owner.toLowerCase().localeCompare(b.owner.toLowerCase())
    })

  const toggleGroup = (owner: string) =>
    setCollapsed((prev) => ({ ...prev, [owner]: !prev[owner] }))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Personal / Orgs / All Segmented Toggle */}
          <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
            {(
              [
                { id: 'all', label: 'All', count: classified.length },
                { id: 'org', label: 'Orgs', count: orgPrCount },
                { id: 'personal', label: 'Personal', count: personalPrCount },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setScope(opt.id)}
                className={`px-3 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  scope === opt.id
                    ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                    : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
                }`}
              >
                {opt.label} <span className="opacity-70 ml-1">{opt.count}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_TABS.map((t) => {
              const count =
                t.id === 'all'
                  ? scoped.length
                  : t.id === 'reviewing'
                    ? scoped.filter(({ pr }) => pr.status === 'reviewing' || pr.status === 'smolvm_verifying').length
                    : scoped.filter(({ pr }) => pr.status === t.id).length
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
                  {t.label} <span className="opacity-70 ml-1">{count}</span>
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
                  `Synced GitHub (${res.seen_open_prs} open PRs) & imported ${imp.imported_runs} local Prism workflow record(s).`,
                )
              } catch (err) {
                flash(`Sync failed: ${err}`)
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

      {postingMode === 'prism_app' && !prismAppConfigured && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
            <span>
              Posting Identity is <strong>Prism Bot App</strong>, but GitHub App credentials (
              <code>GITHUB_APP_ID</code> + <code>.pem</code>) are not configured yet — Prism verdicts stay local and
              won&apos;t approve on GitHub until configured or switched.
            </span>
          </div>
          <button
            type="button"
            onClick={async () => {
              await api.updateSettings({ posting_mode: 'user_gh' })
              onGlobalRefresh()
              flash('Switched Posting Identity to User via gh CLI — you can now approve PRs on GitHub.')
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

      {orgGroups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-10 text-center text-sm text-zinc-500">
          No pull requests in this view. Enable watched repos in the <strong>Repos & Rules</strong> tab and click{' '}
          <strong>Poll GitHub Now</strong>.
        </div>
      ) : (
        <div className="space-y-4">
          {orgGroups.map((group) => {
            const isCollapsed = !!collapsed[group.owner]
            return (
              <div key={group.owner} className="rounded-xl border border-zinc-800 bg-zinc-900/70 overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggleGroup(group.owner)}
                  className="w-full px-4 py-2.5 bg-zinc-950/80 border-b border-zinc-800 flex items-center justify-between gap-3 hover:bg-zinc-900/90 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    {isCollapsed ? (
                      <ChevronRight className="w-4 h-4 text-zinc-500" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-zinc-500" />
                    )}
                    {group.isOrg ? (
                      <Building2 className="w-4 h-4 text-cyan-400" />
                    ) : (
                      <User className="w-4 h-4 text-violet-400" />
                    )}
                    <span className="font-mono font-semibold text-sm text-zinc-100">{group.owner}</span>
                    <StatusPill tone={group.isOrg ? 'cyan' : 'violet'}>
                      {group.isOrg ? 'Organization' : 'Personal'}
                    </StatusPill>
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
                          <th className="px-3 py-2.5">Author</th>
                          <th className="px-3 py-2.5">CI</th>
                          <th className="px-3 py-2.5">Status & Verdict</th>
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
                          ...bucket.items.map((pr) => (
                            <tr
                              key={pr.id}
                              onClick={() => {
                                setSelected(pr)
                                setDetailTab('report')
                                setSandboxCmd('')
                              }}
                              className="hover:bg-zinc-800/40 transition-colors cursor-pointer"
                            >
                              <td className="px-4 py-3 max-w-md">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-cyan-300 font-medium">#{pr.number}</span>
                                  {pr.is_draft && <StatusPill tone="zinc">draft</StatusPill>}
                                  {pr.github_posted && (
                                    <StatusPill tone={pr.github_approved ? 'emerald' : 'cyan'}>
                                      {pr.github_approved ? 'GH Approved' : 'GH Posted'}
                                    </StatusPill>
                                  )}
                                </div>
                                <div className="text-zinc-100 font-medium mt-0.5 truncate">{pr.title}</div>
                                {pr.summary && (
                                  <div className="text-[11px] text-zinc-400 truncate mt-0.5">{pr.summary}</div>
                                )}
                              </td>
                              <td className="px-3 py-3">
                                <div className="text-zinc-200">@{pr.author}</div>
                                <span className="text-[10px] uppercase text-zinc-500">{pr.author_category}</span>
                              </td>
                              <td className="px-3 py-3">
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
                                  {pr.ci_status}
                                </StatusPill>
                              </td>
                              <td className="px-3 py-3">
                                <div className="flex flex-col items-start gap-1">
                                  <StatusPill tone={statusTone(pr.status)}>
                                    {pr.status === 'approved' ? 'Prism: APPROVE' : pr.status.replace('_', ' ')}
                                  </StatusPill>
                                  {pr.status === 'approved' && !pr.github_approved && (
                                    <span className="text-[10px] text-amber-300/90">Pending GH approval</span>
                                  )}
                                  {(pr.blocking_count > 0 || pr.advisory_count > 0) && (
                                    <div className="text-[11px] text-zinc-400">
                                      {pr.blocking_count} blocking · {pr.advisory_count} adv
                                    </div>
                                  )}
                                </div>
                              </td>
                              <td className="px-3 py-3">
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
                                  {pr.status === 'approved' && !pr.github_approved && (
                                    <button
                                      type="button"
                                      title="Manually approve this PR on GitHub now"
                                      onClick={() => runAction('Approve on GH', () => api.approvePr(pr))}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/40 text-[11px] font-medium cursor-pointer"
                                    >
                                      <Check className="w-3.5 h-3.5" /> Approve
                                    </button>
                                  )}
                                  {pr.github_approved && (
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
                                    title="Run Prism review now"
                                    onClick={() => runAction('Prism review', () => api.reviewNowPr(pr))}
                                    className="p-1.5 rounded-md bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/25 border border-cyan-500/30 cursor-pointer"
                                  >
                                    <Play className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    title="Verify in SmolVM sandbox"
                                    onClick={() => runAction('SmolVM check', () => api.sandboxPr(pr))}
                                    className="p-1.5 rounded-md bg-violet-500/15 text-violet-300 hover:bg-violet-500/25 border border-violet-500/30 cursor-pointer"
                                  >
                                    <Box className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    title="Skip PR"
                                    onClick={() => runAction('Skip', () => api.skipPr(pr))}
                                    className="p-1.5 rounded-md bg-zinc-800 text-zinc-400 hover:text-zinc-100 border border-zinc-700 cursor-pointer"
                                  >
                                    <SkipForward className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )),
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

      {selected && (
        <ModalOverlay
          title={`${selected.id} — ${selected.title}`}
          subtitle={`@${selected.author} (${selected.author_category}) · ${selected.head_ref} → ${selected.base_ref} · CI: ${selected.ci_status}`}
          onClose={() => setSelected(null)}
          maxWidth="max-w-4xl"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <StatusPill tone={statusTone(selected.status)}>{selected.status.replace('_', ' ')}</StatusPill>
                {selected.verdict && <StatusPill tone="cyan">Verdict: {selected.verdict}</StatusPill>}
                {selected.url && (
                  <a
                    href={selected.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-cyan-400 hover:underline ml-2"
                  >
                    Open on GitHub <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => runAction('Prism review', () => api.reviewNowPr(selected))}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" /> Review Now
                </button>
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
              </div>
            </div>

            <div className="flex items-center gap-2 border-b border-zinc-800 pb-2">
              {(['report', 'logs', 'smolvm'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setDetailTab(t)}
                  className={`px-3 py-1 rounded-md text-xs font-medium cursor-pointer ${
                    detailTab === t ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {t === 'report' ? 'Prism Report' : t === 'logs' ? 'Raw Prism Logs' : 'SmolVM Verification'}
                </button>
              ))}
            </div>

            {detailTab === 'report' && (
              <pre className="rounded-lg bg-zinc-950 border border-zinc-800 p-4 text-xs text-zinc-200 whitespace-pre-wrap font-mono max-h-[48vh] overflow-y-auto">
                {selected.report_markdown || 'No Prism report generated yet. Click "Review Now" to run Prism on this PR.'}
              </pre>
            )}

            {detailTab === 'logs' && (
              <pre className="rounded-lg bg-black/80 border border-zinc-800 p-4 text-[11px] text-zinc-300 whitespace-pre-wrap font-mono max-h-[48vh] overflow-y-auto">
                {selected.review_logs || 'No execution logs yet.'}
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
