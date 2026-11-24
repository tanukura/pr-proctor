import { useEffect, useState } from 'react'
import {
  Building2,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FolderGit2,
  Globe,
  Lock,
  RefreshCw,
  Search,
  User,
} from 'lucide-react'
import { api } from '../api/client'
import { formatRelative, InfoHover, StatusPill, ToggleSwitch } from '../components/Shared'
import type { PostingMode, RepoConfig } from '../types'

type ScopeFilter = 'all' | 'org' | 'personal'

function isOrgOwner(
  owner: string,
  ownerType: 'org' | 'user' | undefined,
  githubUser: string,
  githubOrgs: string[],
): boolean {
  if (githubOrgs.some((o) => o.toLowerCase() === owner.toLowerCase())) return true
  if (githubUser && owner.toLowerCase() === githubUser.toLowerCase()) return false
  return ownerType !== 'user'
}

function modeLabel(mode: PostingMode): string {
  if (mode === 'dashboard_only') return 'Dashboard Only'
  if (mode === 'user_gh') return 'User via gh CLI'
  return 'Prism Bot App'
}

export function Repos({
  globalPostingMode,
  githubUser,
  githubOrgs,
  includeForks,
  onGlobalRefresh,
}: {
  globalPostingMode: PostingMode
  githubUser: string
  githubOrgs: string[]
  includeForks: boolean
  onGlobalRefresh: () => void
}) {
  const [repos, setRepos] = useState<RepoConfig[]>([])
  const [discovering, setDiscovering] = useState(false)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<ScopeFilter>('all')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

  const load = async () => {
    const list = await api.listRepos()
    setRepos(list)
  }

  useEffect(() => {
    load()
  }, [])

  const handleDiscover = async () => {
    setDiscovering(true)
    try {
      const list = await api.discoverRepos()
      setRepos(list)
      onGlobalRefresh()
    } finally {
      setDiscovering(false)
    }
  }

  const patchRepo = async (repo: RepoConfig, patch: Partial<RepoConfig>) => {
    const updated = await api.updateRepo(repo.owner, repo.name, patch)
    setRepos((prev) => prev.map((r) => (r.full_name === updated.full_name ? updated : r)))
  }

  const hiddenForkCount = includeForks ? 0 : repos.filter((r) => r.is_fork).length
  const activeRepos = includeForks ? repos : repos.filter((r) => !r.is_fork)

  const classified = activeRepos.map((repo) => ({
    repo,
    isOrg: isOrgOwner(repo.owner, repo.owner_type, githubUser, githubOrgs),
  }))

  const orgCount = classified.filter((x) => x.isOrg).length
  const personalCount = classified.filter((x) => !x.isOrg).length

  const visible = classified.filter(({ repo, isOrg }) => {
    if (scope === 'org' && !isOrg) return false
    if (scope === 'personal' && isOrg) return false
    if (query && !repo.full_name.toLowerCase().includes(query.toLowerCase())) return false
    return true
  })

  // Group by owner: Orgs first (alphabetical), then Personal (alphabetical)
  const groupMap = new Map<string, { owner: string; isOrg: boolean; items: RepoConfig[] }>()
  for (const { repo, isOrg } of visible) {
    const key = repo.owner.toLowerCase()
    let grp = groupMap.get(key)
    if (!grp) {
      grp = { owner: repo.owner, isOrg, items: [] }
      groupMap.set(key, grp)
    }
    grp.items.push(repo)
  }

  const groups = Array.from(groupMap.values())
    .map((g) => ({
      ...g,
      items: g.items.sort((a, b) => {
        if (a.watched !== b.watched) return a.watched ? -1 : 1
        if (a.private !== b.private) return a.private ? 1 : -1
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      }),
    }))
    .sort((a, b) => {
      if (a.isOrg !== b.isOrg) return a.isOrg ? -1 : 1
      return a.owner.toLowerCase().localeCompare(b.owner.toLowerCase())
    })

  const toggleGroup = (owner: string) =>
    setCollapsed((prev) => ({ ...prev, [owner]: !prev[owner] }))

  const userHandle = githubUser ? `@${githubUser}` : 'your GitHub account'

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-64">
          {/* Personal / Orgs / All Segmented Toggle */}
          <div className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
            {(
              [
                { id: 'all', label: 'All', count: activeRepos.length },
                { id: 'org', label: 'Orgs', count: orgCount },
                { id: 'personal', label: 'Personal', count: personalCount },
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

          <div className="relative flex-1 max-w-sm min-w-48">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter repositories..."
              className="w-full rounded-lg bg-zinc-900 border border-zinc-800 pl-8 pr-3 py-1.5 text-xs text-zinc-100 placeholder-zinc-500"
            />
          </div>
        </div>

        <button
          type="button"
          disabled={discovering}
          onClick={handleDiscover}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${discovering ? 'animate-spin' : ''}`} />
          Discover GitHub Repos
        </button>
      </div>

      <div className="text-[11px] text-zinc-400 bg-zinc-900/50 border border-zinc-800/80 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <span>
          Default policy on discovery: <strong className="text-zinc-200">Public repos</strong> auto-enable{' '}
          <strong className="text-cyan-300">Watch</strong> + <strong className="text-cyan-300">Bots</strong> review,
          with <strong className="text-amber-300">Auto-Approve & Auto-Merge disabled</strong>.
          {hiddenForkCount > 0 && (
            <span className="ml-1.5 text-zinc-500">
              ({hiddenForkCount} forked repo{hiddenForkCount === 1 ? '' : 's'} hidden — enable in Settings)
            </span>
          )}
        </span>
        {globalPostingMode === 'dashboard_only' && (
          <span className="inline-flex items-center gap-1.5 text-amber-300 font-medium">
            <EyeOff className="w-3.5 h-3.5" />
            Global identity is Dashboard Only — no GitHub reviews or approvals will be posted unless overridden.
          </span>
        )}
      </div>

      {groups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 p-10 text-center text-sm text-zinc-500">
          <FolderGit2 className="w-8 h-8 mx-auto mb-2 text-zinc-600" />
          No repositories match this filter. Click <strong>Discover GitHub Repos</strong> to sync all repos accessible
          to your <code>gh</code> CLI account.
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((group) => {
            const isCollapsed = !!collapsed[group.owner]
            const watchedCount = group.items.filter((r) => r.watched).length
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
                  <div className="flex items-center gap-2 text-xs text-zinc-400">
                    <span>
                      <strong className="text-zinc-200">{watchedCount}</strong> / {group.items.length} watched
                    </span>
                  </div>
                </button>

                {!isCollapsed && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-zinc-950/40 border-b border-zinc-800/80 text-zinc-400 uppercase text-[10px] tracking-wider">
                        <tr>
                          <th className="px-4 py-2.5">Repository</th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Watch Repository"
                              description="When ON, PR Proctor polls this repository for open pull requests and tracks them in your durable SQLite backlog."
                              note="Public repos default ON; private repos default OFF."
                            >
                              Watch
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Auto-Review Bot PRs"
                              description="Automatically queue PRs opened by bots (Dependabot, Renovate, GitHub Actions, etc.) for static Prism review."
                            >
                              Bots
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Auto-Review Own PRs"
                              description={`Automatically queue PRs authored by ${userHandle} for a Prism AI second opinion.`}
                              note="Kept OFF by default so Prism doesn't spend Spark cycles on your own WIP branches. GitHub forbids approving your own PR, so reviews post as comments."
                            >
                              Own PRs
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Auto-Review External PRs"
                              description="Automatically queue PRs opened by other human contributors or collaborators for static Prism review."
                              note="Prism inspects diffs statically with zero untrusted code execution."
                            >
                              External
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Auto-Approve Bot PRs"
                              description="Submit an official GitHub Approval on bot PRs when Prism returns APPROVE (0 blocking issues) and CI is not failing."
                              note="Disabled by default on public repos. Blocked while Posting Identity is Dashboard Only."
                            >
                              Auto-Approve Bots
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5 text-center">
                            <InfoHover
                              title="Auto-Merge Bot PRs"
                              description="Automatically squash-merge approved bot PRs once Prism approves AND GitHub CI checks report success."
                              note="Requires Auto-Approve Bots ON and a GitHub posting identity (User via gh CLI or Prism Bot App)."
                            >
                              Auto-Merge Bots
                            </InfoHover>
                          </th>
                          <th className="px-3 py-2.5">
                            <InfoHover
                              title="Posting Identity"
                              description="Controls whether Prism reviews stay local or get posted to GitHub (and under which account)."
                              note="'Global default' follows your Settings modal; 'Pin: Dashboard Only' locks this repo to local-only even if you change the global setting later."
                            >
                              Posting Identity
                            </InfoHover>
                          </th>
                          <th className="px-4 py-2.5 text-right">Last Poll</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60">
                        {group.items.map((repo) => {
                          const effectiveMode = (repo.posting_mode_override || globalPostingMode) as PostingMode
                          const isDashboardOnly = effectiveMode === 'dashboard_only'
                          const canAutoApprove = repo.watched && !isDashboardOnly
                          const canAutoMerge = canAutoApprove && repo.auto_approve_bots

                          return (
                            <tr key={repo.full_name} className={repo.watched ? 'bg-cyan-500/[0.03]' : ''}>
                              <td className="px-4 py-3">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono font-medium text-zinc-100">{repo.name}</span>
                                  {repo.private ? (
                                    <StatusPill tone="zinc">
                                      <Lock className="w-2.5 h-2.5" /> private
                                    </StatusPill>
                                  ) : (
                                    <StatusPill tone="emerald">
                                      <Globe className="w-2.5 h-2.5" /> public
                                    </StatusPill>
                                  )}
                                  {repo.is_fork && <StatusPill tone="amber">fork</StatusPill>}
                                </div>
                                <div className="text-[11px] text-zinc-500 mt-0.5">branch: {repo.default_branch}</div>
                              </td>
                              <td className="px-3 py-3 text-center">
                                <ToggleSwitch
                                  size="sm"
                                  checked={repo.watched}
                                  onChange={(v) => patchRepo(repo, { watched: v })}
                                />
                              </td>
                              <td className="px-3 py-3 text-center">
                                <ToggleSwitch
                                  size="sm"
                                  disabled={!repo.watched}
                                  checked={repo.auto_review_bots}
                                  onChange={(v) => patchRepo(repo, { auto_review_bots: v })}
                                />
                              </td>
                              <td className="px-3 py-3 text-center">
                                <ToggleSwitch
                                  size="sm"
                                  disabled={!repo.watched}
                                  checked={repo.auto_review_own}
                                  onChange={(v) => patchRepo(repo, { auto_review_own: v })}
                                />
                              </td>
                              <td className="px-3 py-3 text-center">
                                <ToggleSwitch
                                  size="sm"
                                  disabled={!repo.watched}
                                  checked={repo.auto_review_external}
                                  onChange={(v) => patchRepo(repo, { auto_review_external: v })}
                                />
                              </td>
                              <td
                                className="px-3 py-3 text-center"
                                title={
                                  isDashboardOnly
                                    ? 'Disabled while Posting Identity is Dashboard Only (never posts approvals to GitHub)'
                                    : undefined
                                }
                              >
                                <div className="inline-flex flex-col items-center gap-0.5">
                                  <ToggleSwitch
                                    size="sm"
                                    disabled={!canAutoApprove}
                                    checked={repo.auto_approve_bots}
                                    onChange={(v) =>
                                      patchRepo(repo, {
                                        auto_approve_bots: v,
                                        ...(v ? {} : { auto_merge_bots: false }),
                                      })
                                    }
                                  />
                                  {repo.watched && isDashboardOnly && (
                                    <span className="text-[9px] text-amber-400/80">local only</span>
                                  )}
                                </div>
                              </td>
                              <td
                                className="px-3 py-3 text-center"
                                title={
                                  isDashboardOnly
                                    ? 'Disabled while Posting Identity is Dashboard Only'
                                    : !repo.auto_approve_bots
                                      ? 'Enable Auto-Approve Bots first'
                                      : undefined
                                }
                              >
                                <ToggleSwitch
                                  size="sm"
                                  disabled={!canAutoMerge}
                                  checked={repo.auto_merge_bots}
                                  onChange={(v) => patchRepo(repo, { auto_merge_bots: v })}
                                />
                              </td>
                              <td className="px-3 py-3">
                                <div className="space-y-1">
                                  <select
                                    disabled={!repo.watched}
                                    value={repo.posting_mode_override}
                                    onChange={(e) => patchRepo(repo, { posting_mode_override: e.target.value })}
                                    className="rounded-md bg-zinc-950 border border-zinc-800 px-2 py-1 text-xs text-zinc-200 disabled:opacity-40"
                                  >
                                    <option value="">Global default ({modeLabel(globalPostingMode)})</option>
                                    <option value="dashboard_only">Pin: Dashboard Only (local)</option>
                                    <option value="user_gh">Pin: User via gh CLI</option>
                                    <option value="prism_app">Pin: Prism Bot App</option>
                                  </select>
                                  {repo.watched && isDashboardOnly && (
                                    <div className="inline-flex items-center gap-1 text-[10px] text-amber-300/90">
                                      <EyeOff className="w-3 h-3 shrink-0" />
                                      Local only — won&apos;t approve on GitHub
                                    </div>
                                  )}
                                </div>
                              </td>
                              <td className="px-4 py-3 text-right text-zinc-500 whitespace-nowrap">
                                {formatRelative(repo.last_polled_at)}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
