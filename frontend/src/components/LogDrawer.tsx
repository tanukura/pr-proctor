import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Terminal, Trash2 } from 'lucide-react'
import { api } from '../api/client'
import type { LogEntry } from '../types'

export function LogDrawer({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [level, setLevel] = useState('ALL')
  const [verbose, setVerbose] = useState(true)
  const [logFile, setLogFile] = useState('')
  const lastIdRef = useRef(0)
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    let alive = true
    const poll = async () => {
      try {
        const res = await api.getLogs(lastIdRef.current, level)
        if (!alive) return
        setVerbose(res.verbose)
        setLogFile(res.log_file)
        if (res.entries.length > 0) {
          lastIdRef.current = res.last_id
          setEntries((prev) => [...prev, ...res.entries].slice(-500))
        }
      } catch {
        // ignore transient poll error
      }
    }
    poll()
    const id = setInterval(poll, 2000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [open, level])

  useEffect(() => {
    if (open) endRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [entries.length, open])

  const handleClear = async () => {
    await api.clearLogs()
    setEntries([])
  }

  const handleVerbose = async () => {
    const next = !verbose
    await api.setLogsVerbose(next)
    setVerbose(next)
  }

  const levelColor = (lvl: string) => {
    if (lvl === 'ERROR' || lvl === 'CRITICAL') return 'text-rose-400'
    if (lvl === 'WARNING') return 'text-amber-300'
    if (lvl === 'DEBUG') return 'text-zinc-500'
    return 'text-cyan-300'
  }

  return (
    <div className="border-t border-zinc-800 bg-zinc-950/95">
      <div className="flex items-center justify-between px-4 py-1.5 text-xs">
        <button
          type="button"
          onClick={onToggle}
          className="inline-flex items-center gap-2 text-zinc-300 hover:text-zinc-100 cursor-pointer"
        >
          <Terminal className="w-3.5 h-3.5 text-cyan-400" />
          <span className="font-medium">Live Console</span>
          <span className="text-zinc-500">({entries.length})</span>
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
        </button>

        {open && (
          <div className="flex items-center gap-3">
            {logFile && <span className="text-[11px] text-zinc-500 hidden md:inline truncate max-w-xs">{logFile}</span>}
            <select
              value={level}
              onChange={(e) => {
                setLevel(e.target.value)
                lastIdRef.current = 0
                setEntries([])
              }}
              className="bg-zinc-900 border border-zinc-800 rounded px-2 py-0.5 text-xs text-zinc-200"
            >
              <option value="ALL">ALL</option>
              <option value="DEBUG">DEBUG</option>
              <option value="INFO">INFO</option>
              <option value="WARNING">WARNING</option>
              <option value="ERROR">ERROR</option>
            </select>
            <button
              type="button"
              onClick={handleVerbose}
              className={`px-2 py-0.5 rounded border text-xs cursor-pointer ${
                verbose
                  ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-400'
              }`}
            >
              Verbose: {verbose ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={handleClear}
              className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" /> Clear
            </button>
          </div>
        )}
      </div>

      {open && (
        <div className="h-52 overflow-y-auto border-t border-zinc-900 bg-black/60 px-4 py-2 font-mono text-[11px] leading-relaxed">
          {entries.length === 0 ? (
            <div className="text-zinc-600">No log entries yet...</div>
          ) : (
            entries.map((e) => (
              <div key={e.id} className="flex gap-2 whitespace-pre-wrap break-all">
                <span className="text-zinc-600 shrink-0">{e.timestamp.slice(11, 19)}</span>
                <span className={`shrink-0 w-14 ${levelColor(e.level)}`}>[{e.level}]</span>
                <span className="text-zinc-500 shrink-0">{e.logger}:</span>
                <span className="text-zinc-200">{e.message}</span>
              </div>
            ))
          )}
          <div ref={endRef} />
        </div>
      )}
    </div>
  )
}
