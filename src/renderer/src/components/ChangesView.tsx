import { branchText } from '../lib/api'
import { useCatalog } from '../lib/queries'
import { useStore } from '../lib/store'
import { Button, Dot } from './ui'

export default function ChangesView() {
  const { data } = useCatalog()
  const select = useStore((s) => s.select)
  const dirty = (data?.projects ?? []).filter((p) => p.dirtyCount > 0)
  const color = (g: string): string => data?.groups.find((x) => x.name === g)?.color ?? '#636b78'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-12 flex-none items-center border-b border-line-soft pr-[22px] pl-[22px] text-[14px] font-semibold">
        Cambios sin commitear
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] py-[26px]">
        <div className="mx-auto max-w-[820px]">
          <div className="text-[22px] font-semibold tracking-tight">
            {dirty.length === 0
              ? 'Todo al día'
              : `${dirty.length} ${dirty.length === 1 ? 'proyecto' : 'proyectos'} con cambios sin commitear`}
          </div>
          <div className="mt-1.5 text-[13.5px] text-sub">
            {dirty.length === 0
              ? 'Ningún proyecto tiene cambios pendientes.'
              : 'Entra a cada uno para revisar los archivos y commitear.'}
          </div>
          {dirty.length > 0 && (
            <div className="mt-5 overflow-hidden rounded-xl border border-line">
              {dirty.map((p) => (
                <div key={p.id} className="flex items-center gap-3 border-b border-line-soft px-3.5 py-[11px] last:border-b-0">
                  <Dot color={color(p.groupName)} />
                  <span className="w-[230px] flex-none truncate text-[13.5px] font-semibold" title={p.path}>
                    {p.name}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-sub">{branchText(p)}</span>
                  <span className="flex-none font-mono text-[12px] font-medium text-warn-ink">{p.dirtyCount}</span>
                  <Button size="sm" onClick={() => select(p.id, 'git')}>
                    Revisar
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
