import { CheckCircle2, Copy, FileUp, Loader2 } from 'lucide-react'
import { useId, useState } from 'react'
import type { Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import { useStore } from '../lib/store'
import type { RunGit } from './GitToolbar'
import Modal from './Modal'
import { Button, Segmented } from './ui'

/** Patch de commits (git format-patch): primera línea «From <sha40> …». */
export const isMailPatch = (text: string): boolean => /^From [0-9a-f]{40}\b/i.test(text.replace(/^﻿/, ''))

type Mode = 'am' | 'apply'

/** Aplica un patch pegado o leído de un archivo: como commits (git am) o como cambios (git apply). */
export function ApplyPatchDialog({ p, run, onClose }: { p: Project; run: RunGit; onClose: () => void }) {
  const id = useId()
  const [text, setText] = useState('')
  const [file, setFile] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode | null>(null)
  const [index, setIndex] = useState(false)
  const [threeWay, setThreeWay] = useState(true)
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  const mail = isMailPatch(text)
  // Por defecto: commits si el patch los trae; si no, cambios. git am solo vale para patches de commits.
  const effective: Mode = mail ? (mode ?? 'am') : 'apply'
  const empty = !text.trim()

  const edit = (t: string): void => {
    setText(t)
    setResult(null)
  }

  const pick = async (): Promise<void> => {
    const path = await window.kerbero.pickFile()
    if (!path) return
    setLoading(true)
    try {
      edit(await rpc<string>('git.readPatchFile', { file: path }))
      setFile(path)
    } catch (e) {
      setResult({ ok: false, text: errText(e) })
    } finally {
      setLoading(false)
    }
  }

  const params = (check: boolean): Record<string, unknown> => ({
    patch: text,
    am: effective === 'am',
    index: effective === 'apply' && index,
    threeWay,
    check
  })

  const check = async (): Promise<void> => {
    setChecking(true)
    setResult(null)
    try {
      const r = await rpc<{ output: string }>('git.applyPatchText', { projectId: p.id, ...params(true) })
      setResult({ ok: true, text: r.output?.trim() || 'El patch aplica sin conflictos' })
    } catch (e) {
      setResult({ ok: false, text: errText(e) })
    } finally {
      setChecking(false)
    }
  }

  const apply = (): void => {
    onClose()
    run('git.applyPatchText', params(false), effective === 'am' ? 'Commits del patch creados' : 'Patch aplicado')
  }

  return (
    <Modal label="Aplicar un patch" onClose={onClose} width={680}>
      <div className="text-[17px] font-semibold tracking-tight">Aplicar un patch</div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <label htmlFor={`${id}-text`} className="flex-1 text-[12px] font-medium text-muted">
            Pega el patch o elige un archivo .patch / .diff
          </label>
          <Button size="sm" disabled={loading} onClick={() => void pick()}>
            {loading ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <FileUp size={13} aria-hidden />} Elegir archivo…
          </Button>
        </div>
        {file && <div className="truncate font-mono text-[11.5px] text-muted" title={file}>{file}</div>}
        <textarea
          id={`${id}-text`}
          value={text}
          spellCheck={false}
          autoFocus
          onChange={(e) => {
            setFile(null)
            edit(e.target.value)
          }}
          placeholder={'diff --git a/… b/…\no un patch de commits («From <sha> …»)'}
          className="h-56 w-full resize-y rounded-lg border border-line-strong bg-code px-2.5 py-2 font-mono text-[11.5px] leading-[1.5] text-ink outline-none placeholder:text-muted focus:border-focus"
        />
      </div>

      {!empty && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel px-3 py-2.5 text-[12.5px]">
          {mail ? (
            <>
              <div className="text-sub">El patch trae commits (formato git format-patch).</div>
              <Segmented<Mode>
                value={effective}
                onChange={(v) => {
                  setMode(v)
                  setResult(null)
                }}
                options={[
                  { value: 'am', label: 'Crear los commits (git am)' },
                  { value: 'apply', label: 'Aplicar solo los cambios' }
                ]}
              />
            </>
          ) : (
            <div className="text-sub">Se aplican los cambios al árbol de trabajo, sin crear commits (git apply).</div>
          )}
          {effective === 'apply' && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={index} onChange={(e) => {
                  setIndex(e.target.checked)
                  setResult(null)
                }} />
              También al índice (deja los cambios preparados)
            </label>
          )}
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={threeWay} onChange={(e) => {
                setThreeWay(e.target.checked)
                setResult(null)
              }} />
            <span>
              Fusión a 3 bandas (--3way)
              <span className="block text-[11.5px] text-muted">Si el contexto no coincide, intenta fusionar y deja conflictos para resolver en vez de fallar. Al aplicar solo los cambios, se usa únicamente junto con «También al índice».</span>
            </span>
          </label>
        </div>
      )}

      {result && (
        <div
          role={result.ok ? 'status' : 'alert'}
          className={`rounded-lg px-3 py-2.5 text-[12.5px] ${result.ok ? 'flex items-center gap-2 bg-ok-bg text-ok' : 'border border-danger-line bg-danger-bg text-danger'}`}
        >
          {result.ok ? (
            <>
              <CheckCircle2 size={15} aria-hidden /> {result.text}
            </>
          ) : (
            <>
              <div className="font-medium">El patch no aplica</div>
              <div className="selectable mt-1 font-mono text-[11.5px] whitespace-pre-wrap">{result.text}</div>
            </>
          )}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancelar</Button>
        <Button disabled={empty || checking} onClick={() => void check()}>
          {checking && <Loader2 size={13} className="animate-spin" aria-hidden />} Comprobar
        </Button>
        <Button variant="primary" disabled={empty || checking} onClick={apply}>
          {effective === 'am' ? 'Crear los commits' : 'Aplicar'}
        </Button>
      </div>
    </Modal>
  )
}

/** Muestra un patch en monoespaciado con botón para copiarlo. */
export function PatchPreviewDialog({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      toast('Patch copiado al portapapeles')
    } catch (e) {
      toast(errText(e), 'error')
    }
  }
  return (
    <Modal label={title} onClose={onClose} width={820}>
      <div className="text-[17px] font-semibold tracking-tight">{title}</div>
      <pre className="selectable m-0 max-h-[60vh] min-h-24 overflow-auto rounded-lg bg-code px-3 py-2.5 font-mono text-[11.5px] leading-[1.55] whitespace-pre text-ink">
        {text || 'El patch está vacío'}
      </pre>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cerrar</Button>
        <Button variant="primary" disabled={!text} onClick={() => void copy()}>
          <Copy size={13} aria-hidden /> Copiar
        </Button>
      </div>
    </Modal>
  )
}
