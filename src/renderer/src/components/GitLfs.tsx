import { useQuery } from '@tanstack/react-query'
import { Download, HardDrive, Lock, Plus, Trash2, Unlock } from 'lucide-react'
import { useState } from 'react'
import type { GitStatus, LfsInfo, LfsLock, Project } from '@shared/types'
import { errText, rpc } from '../lib/api'
import type { RunGit } from './GitToolbar'
import { Button, SectionLabel } from './ui'

const fmtBytes = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`

const field =
  'rounded-lg border border-line-strong bg-card px-2.5 py-[5px] font-mono text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

/** Git LFS del proyecto: estado, patrones, archivos, descargar, liberar espacio y bloqueos. */
export default function GitLfs({ p, st, run, busy }: { p: Project; st: GitStatus | undefined; run: RunGit; busy: boolean }) {
  const q = useQuery({ queryKey: ['git', p.id, 'lfs'], queryFn: () => rpc<LfsInfo>('git.lfs', { projectId: p.id }) })
  const [pattern, setPattern] = useState('')
  const [locks, setLocks] = useState<{ list: LfsLock[] | null; error: string | null; loading: boolean }>({ list: null, error: null, loading: false })
  const d = q.data

  // Archivos grandes sin LFS entre los cambios: candidatos a rastrear.
  const big = (st?.files ?? []).filter((f) => (f.size ?? 0) >= 50 * 1024 * 1024 && !f.lfs)

  const loadLocks = async (): Promise<void> => {
    setLocks({ list: null, error: null, loading: true })
    try {
      setLocks({ list: await rpc<LfsLock[]>('git.lfsLocks', { projectId: p.id }), error: null, loading: false })
    } catch (e) {
      setLocks({ list: null, error: errText(e), loading: false })
    }
  }

  if (q.isLoading) return <div className="p-5 text-[12.5px] text-muted">Leyendo Git LFS…</div>
  if (q.isError || !d)
    return (
      <div role="alert" className="m-5 rounded-lg border border-danger-line bg-danger-bg px-3 py-2.5 text-[12.5px] text-danger">
        {errText(q.error)}
      </div>
    )

  if (!d.installed)
    return (
      <div className="flex flex-col gap-2 p-5 text-[12.5px] text-sub">
        <div className="text-[13px] font-medium text-ink">Git LFS no está instalado</div>
        {d.used && (
          <div className="text-warn-ink">Este repo usa LFS: sin la extensión, sus archivos grandes quedan como punteros de texto.</div>
        )}
        <div>
          Instálalo con <span className="font-mono">brew install git-lfs</span> y vuelve a abrir esta vista.
        </div>
      </div>
    )

  const addPattern = (): void => {
    const t = pattern.trim()
    if (!t) return
    run('git.lfsTrack', { pattern: t }, `${t} rastreado con LFS (commitea el .gitattributes)`)
    setPattern('')
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-4">
      <div className="mx-auto flex max-w-[900px] flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-sub">
          <span className="font-mono text-[12px] text-muted">{d.version}</span>
          <span>·</span>
          <span>
            {d.files.length} {d.files.length === 1 ? 'archivo' : 'archivos'} · {fmtBytes(d.totalSize)}
          </span>
          {d.pending > 0 && <span className="rounded bg-seg px-1.5 py-[1px] text-[11.5px] font-medium text-warn-ink">{d.pending} sin descargar</span>}
          <span className="flex-1" />
          <Button size="sm" disabled={busy || !d.configured} onClick={() => run('git.lfsPull', {}, 'Archivos LFS descargados')}>
            <Download size={13} aria-hidden />
            Descargar (pull)
          </Button>
          <Button size="sm" disabled={busy || !d.configured} onClick={() => run('git.lfsPrune', {}, 'Espacio de LFS liberado')}>
            <HardDrive size={13} aria-hidden />
            Liberar espacio (prune)
          </Button>
        </div>

        {!d.configured && (
          <div className="flex items-center gap-3 rounded-lg border border-warn px-3.5 py-2.5 text-[12.5px]">
            <span className="flex-1 text-warn-ink">
              LFS no está activado para este repo: sin sus filtros, los archivos grandes se guardarían enteros en git y los rastreados se verían como punteros.
            </span>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => run('git.lfsInstall', {}, 'Git LFS activado en este repo')}>
              Activar en este repo
            </Button>
          </div>
        )}

        {big.length > 0 && (
          <div className="rounded-lg border border-line px-3.5 py-2.5 text-[12.5px] text-sub">
            <div className="mb-1 font-medium text-ink">Archivos grandes sin LFS entre tus cambios</div>
            {big.map((f) => {
              const ext = f.path.includes('.') ? `*.${f.path.split('.').pop()}` : f.path
              return (
                <div key={f.path} className="flex items-center gap-2 py-0.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{f.path}</span>
                  <span className="text-muted">{fmtBytes(f.size ?? 0)}</span>
                  <Button size="sm" disabled={busy} onClick={() => run('git.lfsTrack', { pattern: ext }, `${ext} rastreado con LFS`)}>
                    Rastrear {ext}
                  </Button>
                </div>
              )
            })}
            <div className="mt-1 text-[11.5px] text-muted">Rastrear cambia el .gitattributes; vuelve a preparar el archivo para que entre como LFS.</div>
          </div>
        )}

        <section>
          <SectionLabel>Patrones rastreados</SectionLabel>
          <div className="rounded-lg border border-line">
            {d.patterns.length === 0 && <div className="px-3.5 py-2.5 text-[12.5px] text-muted">Ningún patrón rastreado.</div>}
            {d.patterns.map((t) => (
              <div key={`${t.source}:${t.pattern}`} className="flex items-center gap-2 border-b border-line-soft px-3.5 py-1.5 last:border-b-0">
                <span className="font-mono text-[12.5px] text-ink">{t.pattern}</span>
                <span className="flex-1 truncate font-mono text-[11.5px] text-muted">{t.source}</span>
                <Button
                  size="sm"
                  aria-label={`Dejar de rastrear ${t.pattern}`}
                  disabled={busy}
                  onClick={() => run('git.lfsTrack', { pattern: t.pattern, untrack: true }, `${t.pattern} ya no se rastrea con LFS`)}
                >
                  <Trash2 size={13} aria-hidden />
                </Button>
              </div>
            ))}
          </div>
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              addPattern()
            }}
          >
            <input
              aria-label="Patrón a rastrear con LFS"
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder="*.psd, assets/**/*.mp4…"
              spellCheck={false}
              className={`${field} flex-1`}
            />
            <Button type="submit" size="sm" disabled={busy || !pattern.trim() || pattern.trim().startsWith('-')}>
              <Plus size={13} aria-hidden />
              Rastrear
            </Button>
          </form>
        </section>

        <section>
          <SectionLabel>Archivos en LFS (commit actual)</SectionLabel>
          <div className="max-h-[320px] overflow-y-auto rounded-lg border border-line">
            {d.files.length === 0 && <div className="px-3.5 py-2.5 text-[12.5px] text-muted">Todavía no hay archivos en LFS.</div>}
            {d.files.map((f) => (
              <div key={f.name} className="flex items-center gap-2 border-b border-line-soft px-3.5 py-1.5 text-[12.5px] last:border-b-0">
                <span className="min-w-0 flex-1 truncate font-mono" title={f.oid}>
                  {f.name}
                </span>
                {!f.downloaded || !f.checkout ? <span className="text-[11.5px] text-warn-ink">solo puntero</span> : null}
                <span className="w-20 text-right text-muted">{fmtBytes(f.size)}</span>
              </div>
            ))}
          </div>
        </section>

        <section>
          <SectionLabel
            right={
              <Button size="sm" disabled={locks.loading} onClick={() => void loadLocks()}>
                {locks.loading ? 'Consultando…' : 'Consultar bloqueos'}
              </Button>
            }
          >
            Bloqueos
          </SectionLabel>
          <div className="text-[12px] text-muted">
            Los bloqueos viven en el servidor (GitHub, GitLab…): evitan que dos personas editen a la vez un binario que no se puede fusionar.
          </div>
          {locks.error && (
            <div role="alert" className="mt-2 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12px] whitespace-pre-wrap text-danger">
              {locks.error}
            </div>
          )}
          {locks.list && (
            <div className="mt-2 rounded-lg border border-line">
              {locks.list.length === 0 && <div className="px-3.5 py-2.5 text-[12.5px] text-muted">Sin bloqueos.</div>}
              {locks.list.map((l) => (
                <div key={l.id} className="flex items-center gap-2 border-b border-line-soft px-3.5 py-1.5 text-[12.5px] last:border-b-0">
                  <Lock size={13} aria-hidden className="text-muted" />
                  <span className="min-w-0 flex-1 truncate font-mono">{l.path}</span>
                  <span className="text-muted">{l.owner}</span>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      run('git.lfsLock', { file: l.path, unlock: true }, `${l.path} desbloqueado`)
                      void loadLocks()
                    }}
                  >
                    <Unlock size={13} aria-hidden />
                    Desbloquear
                  </Button>
                </div>
              ))}
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {d.files.slice(0, 30).map((f) => (
              <Button key={f.name} size="sm" disabled={busy} onClick={() => run('git.lfsLock', { file: f.name }, `${f.name} bloqueado`)}>
                <Lock size={12} aria-hidden />
                Bloquear {f.name}
              </Button>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
