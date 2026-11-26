import { AlertTriangle, TerminalSquare } from 'lucide-react'
import { useId, useState, type FormEvent } from 'react'
import { useCommandRunner, type RunnerDialog } from '../lib/commands'
import Modal from './Modal'
import { Button } from './ui'

const field =
  'w-full rounded-lg border border-line-strong bg-card px-2.5 py-[6px] text-[12.5px] text-ink outline-none placeholder:text-muted focus:border-focus'

function Trust({ d, onCancel }: { d: Extract<RunnerDialog, { kind: 'trust' }>; onCancel: () => void }) {
  return (
    <Modal label="Revisar comandos del repositorio" onClose={onCancel} width={620}>
      <div className="flex items-start gap-2.5">
        <AlertTriangle size={18} className="mt-0.5 flex-none text-warn-ink" aria-hidden />
        <div>
          <div className="text-[15px] font-semibold">Comandos del repositorio de {d.projectName}</div>
          <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-sub">
            Vienen de <span className="font-mono">.kerbero/commands.json</span>: es código del repo, lo escribió quien
            mantenga el proyecto y se ejecutará en tu terminal con tus permisos. Revísalos antes de confiar. Si el archivo
            cambia, Kerbero te los volverá a mostrar.
          </p>
        </div>
      </div>
      <div className="overflow-hidden rounded-xl border border-line">
        {d.commands.length === 0 && <div className="px-3.5 py-3 text-[12.5px] text-muted">El archivo no define comandos.</div>}
        {d.commands.map((c) => (
          <div key={c.index ?? c.name} className="border-b border-line-soft px-3.5 py-2.5 last:border-b-0">
            <div className="text-[13px] font-medium">{c.name}</div>
            <pre className="selectable mt-1 mb-0 font-mono text-[12px] break-all whitespace-pre-wrap text-sub">{c.command}</pre>
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancelar</Button>
        <Button variant="primary" onClick={() => d.done(true)}>
          Confiar en estos comandos
        </Button>
      </div>
    </Modal>
  )
}

function Inputs({ d, onCancel }: { d: Extract<RunnerDialog, { kind: 'inputs' }>; onCancel: () => void }) {
  const base = useId()
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(d.labels.map((l) => [l, ''])))
  const submit = (e: FormEvent): void => {
    e.preventDefault()
    d.done(values)
  }
  return (
    <Modal label={`Valores para ${d.name}`} onClose={onCancel}>
      <form onSubmit={submit} className="flex flex-col gap-3.5">
        <div className="text-[15px] font-semibold">{d.name}</div>
        {d.labels.map((l, i) => (
          <label key={l} htmlFor={`${base}-${i}`} className="flex flex-col gap-1">
            <span className="text-[12.5px] font-medium text-sub">{l}</span>
            <input
              id={`${base}-${i}`}
              autoFocus={i === 0}
              value={values[l] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [l]: e.target.value }))}
              className={field}
            />
          </label>
        ))}
        <p className="m-0 text-[11.5px] text-muted">Cada valor se pasa como un solo argumento, entre comillas.</p>
        <div className="flex justify-end gap-2">
          <Button onClick={onCancel}>Cancelar</Button>
          <Button type="submit" variant="primary">
            Continuar
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function Confirm({ d, onCancel }: { d: Extract<RunnerDialog, { kind: 'confirm' }>; onCancel: () => void }) {
  const [skip, setSkip] = useState(false)
  return (
    <Modal label={`Ejecutar ${d.name}`} onClose={onCancel} width={620}>
      <div className="flex items-center gap-2 text-[15px] font-semibold">
        <TerminalSquare size={17} aria-hidden className="text-sub" /> {d.name}
      </div>
      <div>
        <div className="mb-1 text-[12.5px] text-sub">Se ejecutará en una terminal nueva del proyecto:</div>
        <pre className="selectable m-0 max-h-60 overflow-auto rounded-lg border border-line bg-panel px-3 py-2.5 font-mono text-[12.5px] break-all whitespace-pre-wrap text-ink">
          {d.command}
        </pre>
        {d.cwd && <div className="selectable mt-1.5 truncate font-mono text-[11.5px] text-muted">en {d.cwd}</div>}
      </div>
      {d.allowSkip ? (
        <label className="flex items-center gap-2 text-[12.5px] text-sub">
          <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} className="accent-ink" />
          No volver a preguntar para este comando
        </label>
      ) : (
        <p className="m-0 text-[11.5px] text-muted">Los comandos del repositorio se confirman siempre.</p>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancelar</Button>
        {/* Los del repo no se ejecutan con un Enter de más: el foco empieza en Cancelar. */}
        <Button variant="primary" autoFocus={d.allowSkip} onClick={() => d.done({ ok: true, skip })}>
          Ejecutar en la terminal
        </Button>
      </div>
    </Modal>
  )
}

/** Diálogos de los comandos personalizados (aceptar los del repo, valores de ${input:…}, confirmar). */
export default function CommandRunnerHost() {
  const dialog = useCommandRunner((s) => s.dialog)
  const cancel = useCommandRunner((s) => s.cancel)
  if (!dialog) return null
  const onCancel = (): void => cancel?.()
  switch (dialog.kind) {
    case 'trust':
      return <Trust key={dialog.seq} d={dialog} onCancel={onCancel} />
    case 'inputs':
      return <Inputs key={dialog.seq ?? dialog.name} d={dialog} onCancel={onCancel} />
    case 'confirm':
      return <Confirm key={dialog.seq} d={dialog} onCancel={onCancel} />
  }
}
