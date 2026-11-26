import { useMutation, useQueryClient } from '@tanstack/react-query'
import { errText, rpc } from '../lib/api'
import { useAppInfo, useProvider, useRoots, useScan } from '../lib/queries'
import { useStore } from '../lib/store'
import GitSettings from './GitSettings'
import { Button, SectionLabel, Segmented } from './ui'

export default function SettingsView() {
  const qc = useQueryClient()
  const roots = useRoots()
  const info = useAppInfo()
  const scan = useScan()
  const { provider, model } = useProvider()
  const { theme, set, toast } = useStore()

  const removeRoot = useMutation({
    mutationFn: (id: number) => rpc('roots.remove', { id }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['roots'] })
      void qc.invalidateQueries({ queryKey: ['catalog'] })
    },
    onError: (e) => toast(errText(e), 'error')
  })

  const askRemove = async (id: number, path: string): Promise<void> => {
    const ok = await window.kerbero.confirm({
      message: '¿Quitar esta carpeta raíz?',
      detail: `${path}\n\nSus proyectos salen de Kerbero junto con sus notas y estados. Los archivos en disco no se tocan.`,
      confirmLabel: 'Quitar',
      danger: true
    })
    if (ok) removeRoot.mutate(id)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center border-b border-line-soft pr-[22px] pl-[22px] text-[14px] font-semibold">
        Ajustes
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-[26px]">
        <div className="mx-auto flex max-w-[780px] flex-col gap-7">
          <section>
            <SectionLabel>Apariencia</SectionLabel>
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
          </section>

          <section>
            <SectionLabel
              right={
                <div className="flex gap-1.5">
                  <Button size="sm" disabled={scan.isPending} onClick={() => scan.mutate()}>
                    {scan.isPending ? 'Escaneando…' : 'Volver a escanear'}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => set({ adding: true })}>
                    Agregar carpeta
                  </Button>
                </div>
              }
            >
              Carpetas raíz
            </SectionLabel>
            <div className="overflow-hidden rounded-xl border border-line">
              {(roots.data ?? []).map((r) => (
                <div key={r.id} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
                  <span className="selectable min-w-0 flex-1 truncate font-mono text-[12.5px]">{r.path}</span>
                  <Button size="sm" variant="danger" onClick={() => void askRemove(r.id, r.path)}>
                    Quitar
                  </Button>
                </div>
              ))}
              {roots.data?.length === 0 && (
                <div className="px-3.5 py-3 text-[12.5px] text-muted">Aún no agregas ninguna carpeta.</div>
              )}
            </div>
            <p className="mt-2 mb-0 text-[12.5px] leading-relaxed text-sub">
              Cada subcarpeta de primer nivel es un grupo. Dentro, una carpeta cuenta como proyecto si tiene .git,
              package.json, pom.xml u otro archivo de proyecto.
            </p>
          </section>

          <section>
            <SectionLabel>IA para mensajes de commit</SectionLabel>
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
                  <span className="flex-1 font-mono text-[12px] text-sub">
                    {pr.available ? pr.command : `${pr.command} no instalado`}
                  </span>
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
              Kerbero usa las CLI que ya tienes instaladas; no guarda claves. El diff seleccionado se envía al
              proveedor elegido.
            </p>
          </section>

          <GitSettings />

          <section>
            <SectionLabel>Acerca de</SectionLabel>
            <div className="selectable font-mono text-[12px] leading-relaxed text-sub">
              Kerbero · motor {info.data?.version ?? '—'}
              <br />
              {info.data?.git ?? 'git no encontrado'}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
