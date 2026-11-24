import { useEffect, useState } from 'react'
import { Edit3, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import { api } from '../api/client'
import { formatBytes, ModalOverlay, StatusPill, ToggleSwitch } from '../components/Shared'
import type { EndpointConfig, EndpointKind, EndpointTelemetry, ProctorSettings } from '../types'

const EMPTY_EP: EndpointConfig = {
  id: '',
  name: '',
  kind: 'openai_compat',
  base_url: 'http://127.0.0.1:8000/v1',
  status_url: '',
  api_key_env: '',
  context_length: 65536,
  enabled: true,
  is_primary_yield_source: false,
}

export function Models({
  settings,
  telemetry,
  onGlobalRefresh,
}: {
  settings: ProctorSettings
  telemetry: EndpointTelemetry[]
  onGlobalRefresh: () => void
}) {
  const [endpoints, setEndpoints] = useState<EndpointConfig[]>([])
  const [editing, setEditing] = useState<EndpointConfig | null>(null)
  const [initialJson, setInitialJson] = useState('')
  const [probing, setProbing] = useState(false)

  // Local Finder/Checker form state
  const [finderEpId, setFinderEpId] = useState(settings.finder_endpoint_id)
  const [finderModel, setFinderModel] = useState(settings.finder_model)
  const [checkerEpId, setCheckerEpId] = useState(settings.checker_endpoint_id)
  const [checkerModel, setCheckerModel] = useState(settings.checker_model)
  const [finderLanes, setFinderLanes] = useState(settings.finder_lanes)
  const [checkerLanes, setCheckerLanes] = useState(settings.checker_lanes)
  const [compactAt, setCompactAt] = useState(settings.compact_at)
  const [savedBanner, setSavedBanner] = useState('')

  const load = async () => {
    const eps = await api.listEndpoints()
    setEndpoints(eps)
  }

  useEffect(() => {
    load()
  }, [])

  useEffect(() => {
    setFinderEpId(settings.finder_endpoint_id)
    setFinderModel(settings.finder_model)
    setCheckerEpId(settings.checker_endpoint_id)
    setCheckerModel(settings.checker_model)
    setFinderLanes(settings.finder_lanes)
    setCheckerLanes(settings.checker_lanes)
    setCompactAt(settings.compact_at)
  }, [settings])

  const telById = new Map(telemetry.map((t) => [t.endpoint_id, t]))

  const handleSaveRouting = async () => {
    await api.updateSettings({
      finder_endpoint_id: finderEpId,
      finder_model: finderModel,
      checker_endpoint_id: checkerEpId,
      checker_model: checkerModel,
      finder_lanes: finderLanes,
      checker_lanes: checkerLanes,
      compact_at: compactAt,
    })
    onGlobalRefresh()
    setSavedBanner('Saved Finder/Checker routing and synced workspaces/prism/data/prism.json')
    setTimeout(() => setSavedBanner(''), 3500)
  }

  const openModal = (ep: EndpointConfig) => {
    const copy = { ...ep }
    setEditing(copy)
    setInitialJson(JSON.stringify(copy))
  }

  const saveModal = async () => {
    if (!editing) return
    const slug =
      editing.id.trim() ||
      `ep_${editing.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')}_${Date.now().toString(36)}`
    await api.saveEndpoint({ ...editing, id: slug })
    await load()
    onGlobalRefresh()
  }

  const handleProbeAll = async () => {
    setProbing(true)
    try {
      await api.probeAllEndpoints()
      onGlobalRefresh()
    } finally {
      setProbing(false)
    }
  }

  const finderModels = telById.get(finderEpId)?.available_models || []
  const checkerModels = telById.get(checkerEpId)?.available_models || []

  return (
    <div className="space-y-5">
      {/* Finder & Checker Assignment */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Prism Finder & Checker Routing</h2>
            <p className="text-xs text-zinc-400">
              Assign any registered Spark, LM Studio, Ollama, or OpenAI-compatible model to Prism's Finder & Checker
              roles. Syncs directly to <code>prism/data/prism.json</code>.
            </p>
          </div>
          <button
            type="button"
            onClick={handleSaveRouting}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" /> Save & Sync Prism
          </button>
        </div>

        {savedBanner && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            {savedBanner}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
            <div className="text-xs font-semibold text-cyan-300 uppercase tracking-wider">Finder Role (Lenses)</div>
            <div className="space-y-2">
              <label className="block text-[11px] text-zinc-400">Endpoint</label>
              <select
                value={finderEpId}
                onChange={(e) => {
                  const nextId = e.target.value
                  setFinderEpId(nextId)
                  const first = telById.get(nextId)?.available_models?.[0]
                  if (first) setFinderModel(first)
                }}
                className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
              >
                {endpoints.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    {ep.name} ({ep.base_url})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label className="block text-[11px] text-zinc-400">Model ID</label>
              <input
                list="finder-models-list"
                value={finderModel}
                onChange={(e) => setFinderModel(e.target.value)}
                className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100 font-mono"
              />
              <datalist id="finder-models-list">
                {finderModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
            <div className="flex items-center gap-3">
              <div className="flex-1">
                <label className="block text-[11px] text-zinc-400 mb-1">Parallel Lanes</label>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={finderLanes}
                  onChange={(e) => setFinderLanes(Number(e.target.value) || 1)}
                  className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
                />
              </div>
              <div className="flex-1">
                <label className="block text-[11px] text-zinc-400 mb-1">Compact At (tokens)</label>
                <input
                  type="number"
                  step={4096}
                  min={16384}
                  value={compactAt}
                  onChange={(e) => setCompactAt(Number(e.target.value) || 65536)}
                  className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
                />
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
            <div className="text-xs font-semibold text-violet-300 uppercase tracking-wider">
              Checker Role (Verification)
            </div>
            <div className="space-y-2">
              <label className="block text-[11px] text-zinc-400">Endpoint</label>
              <select
                value={checkerEpId}
                onChange={(e) => {
                  const nextId = e.target.value
                  setCheckerEpId(nextId)
                  const first = telById.get(nextId)?.available_models?.[0]
                  if (first) setCheckerModel(first)
                }}
                className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
              >
                {endpoints.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    {ep.name} ({ep.base_url})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label className="block text-[11px] text-zinc-400">Model ID</label>
              <input
                list="checker-models-list"
                value={checkerModel}
                onChange={(e) => setCheckerModel(e.target.value)}
                className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100 font-mono"
              />
              <datalist id="checker-models-list">
                {checkerModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
            <div>
              <label className="block text-[11px] text-zinc-400 mb-1">Parallel Lanes</label>
              <input
                type="number"
                min={1}
                max={8}
                value={checkerLanes}
                onChange={(e) => setCheckerLanes(Number(e.target.value) || 1)}
                className="w-40 rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs text-zinc-100"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Multi-Endpoint Registry */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">LLM Endpoint Registry</h2>
            <p className="text-xs text-zinc-400">
              DGX Spark clusters, LM Studio, Ollama, vLLM, or any OpenAI-compatible server.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={probing}
              onClick={handleProbeAll}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-zinc-700 bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probing ? 'animate-spin' : ''}`} /> Probe All
            </button>
            <button
              type="button"
              onClick={() => openModal(EMPTY_EP)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Add Endpoint
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {endpoints.map((ep) => {
            const tel = telById.get(ep.id)
            return (
              <div key={ep.id} className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-zinc-100 truncate">{ep.name}</span>
                      {ep.is_primary_yield_source && <StatusPill tone="amber">Auto-Yield Source</StatusPill>}
                    </div>
                    <div className="font-mono text-[11px] text-zinc-400 truncate mt-0.5">{ep.base_url}</div>
                  </div>
                  <StatusPill tone={tel?.online ? (tel.status === 'active' ? 'cyan' : 'emerald') : 'zinc'}>
                    {tel?.status || (ep.enabled ? 'probing' : 'disabled')}
                  </StatusPill>
                </div>

                {tel?.online ? (
                  <div className="text-xs text-zinc-300 flex flex-wrap items-center gap-3">
                    <span>
                      Model: <code className="text-cyan-300">{tel.active_model || '—'}</code>
                    </span>
                    {tel.memory_active_bytes > 0 && <span>VRAM: {formatBytes(tel.memory_active_bytes)}</span>}
                    {ep.kind === 'spark' && (
                      <span>
                        Live: {tel.connections} conn · {tel.decode_tps} t/s
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="text-[11px] text-zinc-500 truncate">{tel?.error || 'Offline or disabled'}</div>
                )}

                <div className="flex items-center justify-between pt-2 border-t border-zinc-800/80">
                  <ToggleSwitch
                    size="sm"
                    label="Enabled"
                    checked={ep.enabled}
                    onChange={async (v) => {
                      await api.saveEndpoint({ ...ep, enabled: v })
                      await load()
                      onGlobalRefresh()
                    }}
                  />
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openModal(ep)}
                      className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
                      title="Edit endpoint"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    {ep.id !== 'ep_spark_tp' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteEndpoint(ep.id)
                          await load()
                          onGlobalRefresh()
                        }}
                        className="p-1.5 rounded-md text-zinc-400 hover:text-rose-400 hover:bg-zinc-800 cursor-pointer"
                        title="Delete endpoint"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {editing && (
        <ModalOverlay
          title={editing.id ? `Edit Endpoint — ${editing.name}` : 'Add LLM Endpoint'}
          subtitle="Credentials are referenced by environment variable name only (never stored in SQLite)."
          onClose={() => setEditing(null)}
          hasUnsavedChanges={JSON.stringify(editing) !== initialJson}
          onSave={saveModal}
          maxWidth="max-w-lg"
        >
          <div className="space-y-3 text-xs">
            <div>
              <label className="block text-zinc-400 mb-1">Display Name</label>
              <input
                type="text"
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="e.g. DGX Spark #2 or vLLM Workstation"
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-zinc-400 mb-1">Type</label>
                <select
                  value={editing.kind}
                  onChange={(e) => setEditing({ ...editing, kind: e.target.value as EndpointKind })}
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                >
                  <option value="spark">DGX Spark / Tensorfold</option>
                  <option value="lmstudio">LM Studio</option>
                  <option value="ollama">Ollama</option>
                  <option value="openai_compat">OpenAI-Compatible</option>
                </select>
              </div>
              <div>
                <label className="block text-zinc-400 mb-1">Context Window</label>
                <input
                  type="number"
                  value={editing.context_length}
                  onChange={(e) => setEditing({ ...editing, context_length: Number(e.target.value) || 32768 })}
                  className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100"
                />
              </div>
            </div>

            <div>
              <label className="block text-zinc-400 mb-1">OpenAI Base URL (`/v1`)</label>
              <input
                type="text"
                value={editing.base_url}
                onChange={(e) => setEditing({ ...editing, base_url: e.target.value })}
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100 font-mono"
              />
            </div>

            <div>
              <label className="block text-zinc-400 mb-1">Optional Native Status URL (for Spark telemetry)</label>
              <input
                type="text"
                value={editing.status_url}
                onChange={(e) => setEditing({ ...editing, status_url: e.target.value })}
                placeholder="http://spark-host:8888/"
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100 font-mono"
              />
            </div>

            <div>
              <label className="block text-zinc-400 mb-1">Optional API Key Env Var Name</label>
              <input
                type="text"
                value={editing.api_key_env}
                onChange={(e) => setEditing({ ...editing, api_key_env: e.target.value })}
                placeholder="e.g. OPENAI_API_KEY (leave blank for local servers)"
                className="w-full rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-1.5 text-zinc-100 font-mono"
              />
            </div>

            <div className="pt-1 flex items-center gap-6">
              <ToggleSwitch
                label="Enabled"
                checked={editing.enabled}
                onChange={(v) => setEditing({ ...editing, enabled: v })}
              />
              <ToggleSwitch
                label="Primary Auto-Yield Source"
                checked={editing.is_primary_yield_source}
                onChange={(v) => setEditing({ ...editing, is_primary_yield_source: v })}
              />
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-800">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="px-3 py-1.5 rounded-lg text-zinc-400 hover:bg-zinc-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  await saveModal()
                  setEditing(null)
                }}
                className="px-4 py-1.5 rounded-lg font-medium bg-cyan-500 text-zinc-950 hover:bg-cyan-400 cursor-pointer"
              >
                Save Endpoint
              </button>
            </div>
          </div>
        </ModalOverlay>
      )}
    </div>
  )
}
