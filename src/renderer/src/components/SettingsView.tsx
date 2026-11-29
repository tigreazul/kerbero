import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  FolderTree,
  GitBranch,
  Info,
  KeyRound,
  Minus,
  Palette,
  Plus,
  Sparkles,
  SquareTerminal,
  X,
  type LucideIcon
} from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { errText, rpc } from '../lib/api'
import { setGlobalEditor, useEditors, useGlobalEditor } from '../lib/editors'
import { useAppInfo, useCatalog, useProvider, useRoots, useScan } from '../lib/queries'
import { useStore, type SettingsSection } from '../lib/store'
import { runInTerminal } from '../lib/terminals'
import CommandsSettings from './CommandsSettings'
import GitSettings from './GitSettings'
import Modal from './Modal'
import { DIFF_COLORS } from '../lib/theme'
import { Button, SectionLabel, Segmented } from './ui'

/** Secciones del diálogo, en el orden de la barra lateral (también las usa la paleta de comandos). */
export const SETTINGS_SECTIONS: { id: SettingsSection; label: string; hint: string; icon: LucideIcon }[] = [
  { id: 'general', label: 'General', hint: 'Apariencia, zoom y editor por defecto.', icon: Palette },
  { id: 'carpetas', label: 'Carpetas raíz', hint: 'Dónde busca Kerbero tus proyectos.', icon: FolderTree },
  { id: 'git', label: 'Git', hint: 'Fetch automático, pull, ejecutable e identidades.', icon: GitBranch },
  { id: 'ia', label: 'IA', hint: 'Proveedor e instrucciones para los mensajes de commit.', icon: Sparkles },
  { id: 'ssh', label: 'Claves SSH', hint: 'Tus claves en ~/.ssh: copiar, generar y probar.', icon: KeyRound },
  { id: 'comandos', label: 'Comandos', hint: 'Comandos propios para ejecutar en los proyectos.', icon: SquareTerminal },
  { id: 'acerca', label: 'Acerca de', hint: 'Versión del motor y de git.', icon: Info }
]

/** Ajustes en un diálogo: navegación por secciones a la izquierda, contenido a la derecha. */
export default function SettingsDialog({
  section,
  onSection,
  onClose
}: {
  section: SettingsSection
  onSection: (s: SettingsSection) => void
  onClose: () => void
}) {
  const current = SETTINGS_SECTIONS.find((x) => x.id === section) ?? SETTINGS_SECTIONS[0]!
  const navRef = useRef<HTMLDivElement>(null)

  // Flechas ↑/↓ (o Inicio/Fin) recorren las secciones, como una lista de pestañas vertical.
  const onNavKey = (e: ReactKeyboardEvent): void => {
    const i = SETTINGS_SECTIONS.findIndex((x) => x.id === current.id)
    const n = SETTINGS_SECTIONS.length
    const next =
      e.key === 'ArrowDown' ? (i + 1) % n : e.key === 'ArrowUp' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1
    if (next < 0) return
    e.preventDefault()
    onSection(SETTINGS_SECTIONS[next]!.id)
    navRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }

  return (
    <Modal label="Ajustes" onClose={onClose} width={980} bare>
      <div className="flex h-[min(720px,calc(100vh-40px))] min-h-0">
        <div className="flex w-[212px] flex-none flex-col border-r border-line-soft bg-sidebar">
          <div className="px-4 pt-4 pb-3 text-[15px] font-semibold tracking-tight">Ajustes</div>
          <div
            ref={navRef}
            role="tablist"
            aria-orientation="vertical"
            aria-label="Secciones de ajustes"
            onKeyDown={onNavKey}
            className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2"
          >
            {SETTINGS_SECTIONS.map((x) => {
              const on = x.id === current.id
              const Icon = x.icon
              return (
                <button
                  key={x.id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${x.id}`}
                  aria-selected={on}
                  aria-controls="settings-panel"
                  tabIndex={on ? 0 : -1}
                  onClick={() => onSection(x.id)}
                  className={`flex items-center gap-2.5 rounded-lg border-0 px-2.5 py-[7px] text-left text-[13px] ${
                    on ? 'bg-sel font-medium text-ink' : 'bg-transparent text-sub hover:bg-hover hover:text-ink'
                  }`}
                >
                  <Icon size={15} strokeWidth={1.8} aria-hidden className="flex-none" />
                  <span className="truncate">{x.label}</span>
                </button>
              )
            })}
          </div>
          <div className="px-4 py-3 text-[11.5px] leading-snug text-muted">Los cambios se guardan al instante.</div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex flex-none items-start gap-3 border-b border-line-soft px-6 pt-4 pb-3.5">
            <div className="min-w-0 flex-1">
              <h2 className="m-0 text-[16px] font-semibold tracking-tight">{current.label}</h2>
              <p className="mt-0.5 mb-0 text-[12.5px] text-sub">{current.hint}</p>
            </div>
            <button
              type="button"
              aria-label="Cerrar ajustes"
              title="Cerrar (Esc)"
              onClick={onClose}
              className="-mr-2 flex size-8 flex-none items-center justify-center rounded-lg border-0 bg-transparent text-muted hover:bg-hover hover:text-ink"
            >
              <X size={16} strokeWidth={1.8} />
            </button>
          </header>
          {/* key: al cambiar de sección el scroll vuelve arriba. */}
          <div
            key={current.id}
            id="settings-panel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${current.id}`}
            className="min-h-0 flex-1 overflow-y-auto px-6 py-5"
          >
            <div className="flex flex-col gap-7">
              {current.id === 'general' && (
                <>
                  <AppearanceSettings />
                  <ZoomSettings />
                  <EditorSettings />
                </>
              )}
              {current.id === 'carpetas' && <RootsSettings />}
              {current.id === 'git' && <GitSettings part="git" />}
              {current.id === 'ia' && (
                <>
                  <ProviderSettings />
                  <GitSettings part="ia" />
                </>
              )}
              {current.id === 'ssh' && <SshSettings />}
              {current.id === 'comandos' && <CommandsSettings />}
              {current.id === 'acerca' && <AboutSettings />}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  )
}

// ───────────────────────── Apariencia ─────────────────────────

function AppearanceSettings() {
  const { theme, diffColors, set } = useStore()
  return (
    <section>
      <SectionLabel>Tema</SectionLabel>
      <Segmented
        className="max-w-[340px]"
        value={theme}
        onChange={(t) => set({ theme: t })}
        options={[
          { value: 'system', label: 'Sistema' },
          { value: 'light', label: 'Claro' },
          { value: 'dark', label: 'Oscuro' }
        ]}
      />
      <div className="mt-5 mb-2 text-[12.5px] font-medium text-muted">Colores del diff</div>
      <div role="radiogroup" aria-label="Colores del diff" className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
        {DIFF_COLORS.map((c) => {
          const on = c.value === diffColors
          return (
            <button
              key={c.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => set({ diffColors: c.value })}
              className={`flex flex-col overflow-hidden rounded-xl border bg-card p-0 text-left ${
                on ? 'border-ink ring-1 ring-ink' : 'border-line hover:border-line-strong'
              }`}
            >
              {/* Vista previa con la paleta propia, sin importar la elegida. */}
              <div data-diff={c.value} className="flex flex-col border-b border-line-soft font-mono text-[10.5px] leading-[17px]">
                <div className="flex">
                  <span className="w-6 bg-diff-del-gutter pr-1 text-right text-muted">4</span>
                  <span className="flex-1 truncate bg-diff-del px-1.5">
                    <span className="text-diff-del-ink">−</span> if (ok) <span className="rounded-[2px] bg-diff-del-word">return</span>
                  </span>
                </div>
                <div className="flex">
                  <span className="w-6 bg-diff-add-gutter pr-1 text-right text-muted">4</span>
                  <span className="flex-1 truncate bg-diff-add px-1.5">
                    <span className="text-diff-add-ink">+</span> if (ok) <span className="rounded-[2px] bg-diff-add-word">{'{'} log()</span>
                  </span>
                </div>
                <div className="flex">
                  <span className="w-6 pr-1 text-right text-muted">5</span>
                  <span className="flex-1 truncate px-1.5 text-sub">{'  '}save()</span>
                </div>
              </div>
              <div className="px-2.5 py-2">
                <div className="text-[12.5px] font-medium">{c.label}</div>
                <div className="text-[11.5px] text-muted">{c.hint}</div>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}

// ───────────────────────── Carpetas raíz ─────────────────────────

function RootsSettings() {
  const qc = useQueryClient()
  const roots = useRoots()
  const scan = useScan()
  const toast = useStore((s) => s.toast)

  const removeRoot = useMutation({
    mutationFn: (id: number) => rpc('roots.remove', { id }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['roots'] })
      void qc.invalidateQueries({ queryKey: ['catalog'] })
    },
    onError: (e) => toast(errText(e), 'error')
  })

  // Carpeta raíz: se elige y se escanea entera (sus subcarpetas pasan a ser grupos automáticos).
  const addRoot = useMutation({
    mutationFn: async () => {
      const path = await window.kerbero.pickFolder()
      if (!path) return null
      return rpc<{ scanned: number }>('roots.add', { path })
    },
    onSuccess: (r) => {
      if (!r) return
      void qc.invalidateQueries({ queryKey: ['roots'] })
      void qc.invalidateQueries({ queryKey: ['catalog'] })
      toast(`${r.scanned} proyectos encontrados`)
    },
    onError: (e) => toast(errText(e), 'error')
  })

  const askRemove = async (id: number, path: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: '¿Quitar esta carpeta raíz?',
      detail: `${path}\n\nSe deja de escanear. Los proyectos que pusiste en un entorno se quedan; el resto de sus proyectos sale de Kerbero junto con sus notas y estados. Los archivos en disco no se tocan.`,
      confirmLabel: 'Quitar',
      danger: true
    })
    if (ok) removeRoot.mutate(id)
  }

  return (
    <section>
      <SectionLabel
        right={
          <div className="flex gap-1.5">
            <Button size="sm" disabled={scan.isPending} onClick={() => scan.mutate()}>
              {scan.isPending ? 'Escaneando…' : 'Volver a escanear'}
            </Button>
            <Button size="sm" variant="primary" disabled={addRoot.isPending} onClick={() => addRoot.mutate()}>
              {addRoot.isPending ? 'Escaneando…' : 'Agregar carpeta'}
            </Button>
          </div>
        }
      >
        Carpetas escaneadas
      </SectionLabel>
      <div className="overflow-hidden rounded-xl border border-line">
        {(roots.data ?? []).map((r) => (
          <div key={r.id} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
            <span className="selectable min-w-0 flex-1 truncate font-mono text-[12.5px]" title={r.path}>
              {r.path}
            </span>
            <Button size="sm" variant="danger" onClick={() => void askRemove(r.id, r.path)}>
              Quitar
            </Button>
          </div>
        ))}
        {roots.data?.length === 0 && <div className="px-3.5 py-3 text-[12.5px] text-muted">Aún no agregas ninguna carpeta.</div>}
      </div>
      <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
        Cada subcarpeta de primer nivel es un grupo. Dentro, una carpeta cuenta como proyecto si tiene .git, package.json,
        pom.xml u otro archivo de proyecto.
      </p>
    </section>
  )
}

// ───────────────────────── IA ─────────────────────────

function ProviderSettings() {
  const info = useAppInfo()
  const { provider, model } = useProvider()
  const set = useStore((s) => s.set)
  return (
    <section>
      <SectionLabel>Proveedor para mensajes de commit</SectionLabel>
      <div className="overflow-hidden rounded-xl border border-line">
        {(info.data?.providers ?? []).map((pr) => (
          <label
            key={pr.id}
            className={`flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0 ${pr.available ? '' : 'opacity-50'}`}
          >
            <input
              type="radio"
              name="provider"
              disabled={!pr.available}
              checked={provider?.id === pr.id}
              onChange={() => set({ provider: pr.id })}
              className="accent-ink"
            />
            <span className="w-24 flex-none text-[13px] font-medium">{pr.name}</span>
            <span className="flex-1 font-mono text-[12px] text-sub">{pr.available ? pr.command : `${pr.command} no instalado`}</span>
            {pr.id === 'ollama' && pr.available && (
              <select
                aria-label="Modelo de Ollama"
                value={model ?? pr.models[0] ?? ''}
                onChange={(e) => set({ ollamaModel: e.target.value, provider: 'ollama' })}
                className="max-w-[260px] rounded-lg border border-line-strong bg-card px-2 py-1 text-[12px] outline-none"
              >
                {pr.models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            )}
          </label>
        ))}
      </div>
      <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
        Kerbero usa las CLI que ya tienes instaladas; no guarda claves. El diff seleccionado se envía al proveedor elegido.
      </p>
    </section>
  )
}

// ───────────────────────── Acerca de ─────────────────────────

function AboutSettings() {
  const info = useAppInfo()
  const rows: [string, string][] = [
    ['Motor', info.data?.version ?? '—'],
    ['Git', info.data?.git ?? 'no encontrado']
  ]
  return (
    <section>
      <div className="overflow-hidden rounded-xl border border-line">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 text-[13px] last:border-b-0">
            <span className="w-24 flex-none text-sub">{k}</span>
            <span className="selectable min-w-0 flex-1 truncate font-mono text-[12.5px]">{v}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

// ───────────────────────── Zoom ─────────────────────────

const ZOOM_MIN = -3
const ZOOM_MAX = 5
const clampZoom = (z: number): number => Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(z * 2) / 2))
/** Electron escala 1,2^nivel. */
const zoomPct = (z: number): number => Math.round(100 * Math.pow(1.2, z))

function ZoomSettings() {
  const [level, setLevel] = useState(0)

  useEffect(() => {
    void window.kerbero.getZoom().then((z) => setLevel(clampZoom(z)))
    return window.kerbero.onEvent((ev) => {
      if (ev.method === 'host.zoom' && typeof ev.params?.level === 'number') setLevel(clampZoom(ev.params.level))
    })
  }, [])

  const apply = (z: number): void => {
    const v = clampZoom(z)
    setLevel(v)
    void window.kerbero.setZoom(v)
  }

  const iconBtn =
    'flex size-7 items-center justify-center rounded-lg border border-line-strong bg-card text-ink hover:bg-hover disabled:opacity-40'
  return (
    <section>
      <SectionLabel>Zoom</SectionLabel>
      <div className="flex items-center gap-2">
        <button type="button" aria-label="Reducir zoom" title="Reducir zoom (⌘−)" disabled={level <= ZOOM_MIN} onClick={() => apply(level - 0.5)} className={iconBtn}>
          <Minus size={14} strokeWidth={2} />
        </button>
        <span aria-live="polite" className="w-14 text-center font-mono text-[13px] font-medium">
          {zoomPct(level)} %
        </span>
        <button type="button" aria-label="Aumentar zoom" title="Aumentar zoom (⌘+)" disabled={level >= ZOOM_MAX} onClick={() => apply(level + 0.5)} className={iconBtn}>
          <Plus size={14} strokeWidth={2} />
        </button>
        <Button size="sm" disabled={level === 0} onClick={() => apply(0)} className="ml-1.5">
          Restablecer
        </Button>
      </div>
      <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
        También con ⌘+, ⌘− y ⌘0 desde el menú Ver. Se recuerda al volver a abrir Kerbero.
      </p>
    </section>
  )
}

// ───────────────────────── Editor ─────────────────────────

function EditorSettings() {
  const editors = useEditors()
  const global = useGlobalEditor()
  const toast = useStore((s) => s.toast)
  const installed = editors.data ?? []
  const current = installed.some((e) => e.id === global.data) ? (global.data ?? '') : ''

  const change = async (id: string): Promise<void> => {
    try {
      await setGlobalEditor(id || null)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  return (
    <section>
      <SectionLabel>Editor</SectionLabel>
      {editors.isPending ? (
        <div className="text-[12.5px] text-muted">Buscando editores…</div>
      ) : installed.length === 0 ? (
        <div className="text-[12.5px] text-muted">No se encontró ningún editor compatible en Aplicaciones.</div>
      ) : (
        <select
          aria-label="Editor por defecto"
          value={current}
          onChange={(e) => void change(e.target.value)}
          className="min-w-[260px] rounded-lg border border-line-strong bg-card px-2.5 py-[7px] text-[12.5px] outline-none focus:border-focus"
        >
          <option value="">Automático ({installed[0]!.name})</option>
          {installed.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      )}
      <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
        Se usa en «Abrir en…» salvo que el proyecto tenga su propio editor (menú junto al botón).
      </p>
    </section>
  )
}

// ───────────────────────── Claves SSH ─────────────────────────

interface SshKey {
  file: string
  kind: string
  comment: string
  fingerprint: string | null
  bits: number | null
  hasPrivate: boolean
  public: string
}

interface SshInfo {
  dir: string
  keys: SshKey[]
  hosts: string[]
}

interface SshCommands {
  generate: string
  test: string
  exists: boolean
}

const fieldCls =
  'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[7px] text-[13px] outline-none placeholder:text-muted focus:border-focus'

function SshSettings() {
  const toast = useStore((s) => s.toast)
  const selectedId = useStore((s) => s.selectedId)
  const { data: catalog } = useCatalog()
  const project = catalog?.projects.find((p) => p.id === selectedId) ?? null
  const usable = project != null && !project.missing
  const info = useQuery({ queryKey: ['ssh', 'info'], queryFn: () => rpc<SshInfo>('ssh.info'), staleTime: 60_000 })
  const [dialog, setDialog] = useState<'generate' | 'test' | null>(null)

  const copy = async (k: SshKey): Promise<void> => {
    try {
      await navigator.clipboard.writeText(k.public)
      toast(`Clave pública ${k.file} copiada`)
    } catch (e) {
      toast(errText(e), 'error')
    }
  }

  return (
    <section>
      <SectionLabel
        right={
          <div className="flex gap-1.5">
            <Button size="sm" disabled={info.isFetching} onClick={() => void info.refetch()}>
              Actualizar
            </Button>
            <Button size="sm" disabled={!usable} onClick={() => setDialog('test')}>
              Probar conexión
            </Button>
            <Button size="sm" variant="primary" disabled={!usable} onClick={() => setDialog('generate')}>
              Generar clave nueva…
            </Button>
          </div>
        }
      >
        Claves públicas
      </SectionLabel>
      <div className="overflow-hidden rounded-xl border border-line">
        {info.isPending ? (
          <div className="px-3.5 py-3 text-[12.5px] text-muted">Leyendo claves…</div>
        ) : info.isError ? (
          <div className="px-3.5 py-3 text-[12.5px] text-danger">{errText(info.error)}</div>
        ) : info.data.keys.length === 0 ? (
          <div className="px-3.5 py-3 text-[12.5px] text-muted">No hay claves públicas en {info.data.dir}.</div>
        ) : (
          info.data.keys.map((k) => (
            <div key={k.file} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-[12.5px] font-medium">{k.file}</span>
                  <span className="flex-none rounded-[5px] bg-seg px-1.5 py-px font-mono text-[11px] text-sub">
                    {k.kind.replace(/^ssh-/, '')}
                    {k.bits ? ` · ${k.bits}` : ''}
                  </span>
                  {!k.hasPrivate && (
                    <span className="flex-none rounded-[5px] bg-danger-bg px-1.5 py-px text-[11px] text-danger" title="No está el archivo de la clave privada">
                      falta la privada
                    </span>
                  )}
                </div>
                <div className="selectable mt-0.5 truncate text-[12px] text-sub">
                  {k.comment || 'sin comentario'}
                  {k.fingerprint && <span className="ml-2 font-mono text-[11.5px] text-muted">{k.fingerprint}</span>}
                </div>
              </div>
              <Button size="sm" onClick={() => void copy(k)}>
                Copiar clave pública
              </Button>
            </div>
          ))
        )}
      </div>
      <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
        {usable
          ? `Generar y probar se abren en la terminal de ${project.name} (pueden pedir passphrase o confirmar el host).`
          : 'Selecciona un proyecto disponible para generar o probar claves: los comandos se abren en su terminal.'}{' '}
        Kerbero solo lee las claves públicas (.pub).
      </p>

      {dialog && usable && (
        <SshDialog
          mode={dialog}
          projectId={project.id}
          hosts={info.data?.hosts ?? []}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null)
            // La clave nueva aparece cuando termine ssh-keygen; se relee al volver.
            setTimeout(() => void info.refetch(), 15_000)
          }}
        />
      )}
    </section>
  )
}

function SshDialog({
  mode,
  projectId,
  hosts,
  onClose,
  onDone
}: {
  mode: 'generate' | 'test'
  projectId: number
  hosts: string[]
  onClose: () => void
  onDone: () => void
}) {
  const toast = useStore((s) => s.toast)
  const [name, setName] = useState('id_ed25519')
  const [email, setEmail] = useState('')
  const [host, setHost] = useState('github.com')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      if (mode === 'generate') {
        const cmd = await rpc<SshCommands>('ssh.commands', { name: name.trim(), email: email.trim() })
        if (cmd.exists) {
          setError(`Ya existe una clave llamada ${name.trim()}. Elige otro nombre: no se sobrescribe.`)
          return
        }
        await runInTerminal(projectId, cmd.generate, 'ssh-keygen')
        toast('Sigue los pasos de ssh-keygen en la terminal')
      } else {
        // El motor espera solo el host: quita «git@» o «ssh://» si se pegó.
        const h = host.trim().replace(/^ssh:\/\//, '').replace(/^[^@]*@/, '').replace(/[:/].*$/, '')
        const cmd = await rpc<SshCommands>('ssh.commands', { host: h })
        await runInTerminal(projectId, cmd.test, `ssh ${h}`)
      }
      onDone()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const title = mode === 'generate' ? 'Generar clave SSH nueva' : 'Probar conexión SSH'
  return (
    <Modal label={title} onClose={onClose} width={460}>
      <div className="text-[15px] font-semibold">{title}</div>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {mode === 'generate' ? (
          <>
            <label className="flex flex-col gap-1 text-[12.5px] text-sub">
              Nombre del archivo (en ~/.ssh)
              <input autoFocus required spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} className={`${fieldCls} font-mono`} />
            </label>
            <label className="flex flex-col gap-1 text-[12.5px] text-sub">
              Comentario o email
              <input spellCheck={false} placeholder="tu@correo.com" value={email} onChange={(e) => setEmail(e.target.value)} className={fieldCls} />
            </label>
            <p className="m-0 text-[12px] leading-relaxed text-muted">Se crea una clave ed25519; ssh-keygen pedirá la passphrase en la terminal.</p>
          </>
        ) : (
          <label className="flex flex-col gap-1 text-[12.5px] text-sub">
            Host
            <input
              autoFocus
              required
              spellCheck={false}
              list="kerbero-ssh-hosts"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className={`${fieldCls} font-mono`}
            />
            <datalist id="kerbero-ssh-hosts">
              {['github.com', 'gitlab.com', 'bitbucket.org', ...hosts.filter((h) => !['github.com', 'gitlab.com', 'bitbucket.org'].includes(h))].map((h) => (
                <option key={h} value={h} />
              ))}
            </datalist>
          </label>
        )}
        {error && (
          <div role="alert" className="rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-[12.5px] text-danger">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {mode === 'generate' ? 'Generar en la terminal' : 'Probar en la terminal'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
