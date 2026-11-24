import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Info, X } from 'lucide-react'

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

export function formatRelative(iso: string): string {
  if (!iso) return '—'
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diff < 10) return 'just now'
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

export function StatusPill({
  tone,
  children,
}: {
  tone: 'emerald' | 'cyan' | 'amber' | 'rose' | 'violet' | 'zinc'
  children: React.ReactNode
}) {
  const styles: Record<string, string> = {
    emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    cyan: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
    amber: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    rose: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    violet: 'bg-violet-500/15 text-violet-300 border-violet-500/30',
    zinc: 'bg-zinc-800 text-zinc-300 border-zinc-700',
  }
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium rounded-full border ${styles[tone]}`}>
      {children}
    </span>
  )
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled,
  label,
  size = 'md',
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  label?: string
  size?: 'sm' | 'md'
}) {
  const track = size === 'sm' ? 'w-8 h-4' : 'w-10 h-5'
  const thumb = size === 'sm' ? 'w-3 h-3' : 'w-4 h-4'
  const shift = size === 'sm' ? 'translate-x-4' : 'translate-x-5'
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`inline-flex items-center gap-2 select-none ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
      aria-pressed={checked}
    >
      <span
        className={`relative inline-flex items-center rounded-full transition-colors ${track} ${
          checked ? 'bg-cyan-500' : 'bg-zinc-700'
        }`}
      >
        <span
          className={`inline-block rounded-full bg-white shadow transform transition-transform ${thumb} ${
            checked ? shift : 'translate-x-0.5'
          }`}
        />
      </span>
      {label && <span className="text-xs text-zinc-300">{label}</span>}
    </button>
  )
}

export function InfoHover({
  title,
  description,
  note,
  children,
}: {
  title: string
  description: string
  note?: string
  children: React.ReactNode
}) {
  const triggerRef = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  const show = () => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const cardWidth = 272
    const rawLeft = rect.left + rect.width / 2 - cardWidth / 2
    const clampedLeft = Math.max(12, Math.min(rawLeft, window.innerWidth - cardWidth - 12))
    setPos({ top: rect.bottom + 8, left: clampedLeft })
  }

  return (
    <span
      ref={triggerRef}
      onMouseEnter={show}
      onMouseLeave={() => setPos(null)}
      onFocus={show}
      onBlur={() => setPos(null)}
      tabIndex={0}
      className="inline-flex items-center gap-1 cursor-help outline-none group"
    >
      <span>{children}</span>
      <Info className="w-3 h-3 text-zinc-500 group-hover:text-cyan-400 transition-colors shrink-0" />
      {pos && (
        <div
          style={{ top: pos.top, left: pos.left, width: 272 }}
          className="fixed z-50 pointer-events-none rounded-lg border border-zinc-700 bg-zinc-900/98 p-3 text-left shadow-2xl normal-case tracking-normal font-normal"
        >
          <div className="text-xs font-semibold text-zinc-100">{title}</div>
          <p className="text-[11px] text-zinc-300 mt-1 leading-relaxed">{description}</p>
          {note && (
            <p className="text-[11px] text-amber-300/90 mt-1.5 pt-1.5 border-t border-zinc-800 leading-relaxed">
              {note}
            </p>
          )}
        </div>
      )}
    </span>
  )
}

/**
 * Standard ModalOverlay supporting click-outside to close and Escape key,
 * plus an automatic "Unsaved changes" confirmation prompt when `hasUnsavedChanges` is true.
 */
export function ModalOverlay({
  title,
  subtitle,
  onClose,
  hasUnsavedChanges = false,
  onSave,
  maxWidth = 'max-w-2xl',
  children,
}: {
  title: string
  subtitle?: string
  onClose: () => void
  hasUnsavedChanges?: boolean
  onSave?: () => Promise<void> | void
  maxWidth?: string
  children: React.ReactNode
}) {
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [saving, setSaving] = useState(false)

  const requestClose = () => {
    if (hasUnsavedChanges) {
      setConfirmDiscard(true)
    } else {
      onClose()
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        requestClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const handleSaveAndClose = async () => {
    if (!onSave) return
    setSaving(true)
    try {
      await onSave()
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose()
      }}
    >
      <div
        className={`relative w-full ${maxWidth} max-h-[88vh] flex flex-col rounded-xl border border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-zinc-800 bg-zinc-900/95">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-zinc-100 truncate">{title}</h3>
            {subtitle && <p className="text-xs text-zinc-400 mt-0.5 truncate">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={requestClose}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 flex-1">{children}</div>

        {confirmDiscard && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/70 p-4">
            <div className="w-full max-w-sm rounded-xl border border-amber-500/40 bg-zinc-900 p-5 shadow-2xl">
              <div className="flex items-center gap-2.5 text-amber-300 font-semibold text-sm">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Unsaved changes
              </div>
              <p className="text-xs text-zinc-300 mt-2">
                You have unsaved changes in this dialog. Do you want to save them before closing?
              </p>
              <div className="flex items-center justify-end gap-2 mt-4">
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="px-3 py-1.5 rounded-lg text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 rounded-lg text-xs text-rose-300 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 cursor-pointer"
                >
                  Discard
                </button>
                {onSave && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleSaveAndClose}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-950 bg-cyan-400 hover:bg-cyan-300 disabled:opacity-50 cursor-pointer"
                  >
                    {saving ? 'Saving...' : 'Save & Close'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
