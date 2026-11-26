import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, History, SquareArrowOutUpRight, X } from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { BlameLine, LineHistory, LogEntry, Project } from "@shared/types";
import { errText, fmtAgo, fmtDate, rpc } from "../lib/api";
import { highlightTokens, useDiffPrefs } from "../lib/diff";
import DiffViewer from "./DiffViewer";
import { openProjectIn } from "../lib/editors";
import { Avatar, Button, Segmented } from "./ui";

type Mode = "historial" | "blame";

/** Recuadro de error legible (archivo binario, inexistente en esa revisión, etc.). */
function ErrorBox({ title, error }: { title: string; error: unknown }) {
  return (
    <div className="m-4 rounded-[10px] border border-danger-line bg-danger-bg px-3.5 py-3 text-[12.5px]">
      <div className="font-medium text-danger">{title}</div>
      <div className="selectable mt-1 font-mono text-[11.5px] break-words whitespace-pre-wrap text-sub">
        {errText(error)}
      </div>
    </div>
  );
}

const Center = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-muted">
    {children}
  </div>
);

/** Fila de commit para las listas (historial del archivo e historial de líneas). */
function CommitRow({
  c,
  active,
  onPick,
}: {
  c: LogEntry;
  active: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      aria-current={active || undefined}
      className={`flex w-full items-start gap-2.5 border-0 border-b border-line-soft px-3 py-2 text-left ${
        active ? "bg-sel" : "bg-transparent hover:bg-hover"
      }`}
    >
      <span className="mt-0.5">
        <Avatar name={c.author} email={c.email} size={20} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-ink">
          {c.subject || "(sin asunto)"}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-muted">
          <span className="truncate">{c.author}</span>
          <span aria-hidden>·</span>
          <span className="flex-none" title={fmtDate(c.at)}>
            {fmtAgo(c.at)}
          </span>
          <span className="ml-auto flex-none font-mono text-[11px]">
            {c.short}
          </span>
        </span>
      </span>
    </button>
  );
}

/* ───────────── Historial del archivo ───────────── */

function FileHistory({
  p,
  file,
  onShowCommit,
}: {
  p: Project;
  file: string;
  onShowCommit: (hash: string) => void;
}) {
  const prefs = useDiffPrefs();
  const [picked, setPicked] = useState<string | null>(null);
  const log = useQuery({
    queryKey: ["git", p.id, "fileHistory", file],
    queryFn: () =>
      rpc<LogEntry[]>("git.history", {
        projectId: p.id,
        file,
        follow: true,
        limit: 300,
      }),
  });
  const list = log.data ?? [];
  // Elige el más reciente por defecto (o reajusta si el elegido desaparece tras refrescar).
  useEffect(() => {
    if (list.length && !list.some((c) => c.hash === picked))
      setPicked(list[0]!.hash);
  }, [list, picked]);
  const commit = list.find((c) => c.hash === picked) ?? null;
  const diff = useQuery({
    queryKey: [
      "git",
      p.id,
      "fileDiff",
      file,
      picked,
      prefs.ignoreWs,
      prefs.context,
    ],
    queryFn: () =>
      rpc<string>("git.diffText", {
        projectId: p.id,
        b: picked!,
        files: [file],
        ignoreWs: prefs.ignoreWs,
        context: prefs.context,
      }),
    enabled: !!picked,
  });

  if (log.isLoading) return <Center>Cargando historial…</Center>;
  if (log.error)
    return (
      <ErrorBox
        title="No se pudo leer el historial del archivo"
        error={log.error}
      />
    );
  if (!list.length)
    return <Center>Este archivo no tiene commits en el historial</Center>;

  return (
    <div className="flex min-h-0 flex-1">
      <div
        className="w-[320px] flex-none overflow-y-auto border-r border-line-soft"
        aria-label="Commits del archivo"
      >
        {list.map((c) => (
          <CommitRow
            key={c.hash}
            c={c}
            active={c.hash === picked}
            onPick={() => setPicked(c.hash)}
          />
        ))}
        {list.length >= 300 && (
          <div className="px-3 py-2 text-[11.5px] text-muted">
            Se muestran los 300 más recientes
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {commit && (
          <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-2 text-[12px]">
            <span className="flex-none font-mono text-muted">
              {commit.short}
            </span>
            <span className="min-w-0 flex-1 truncate font-medium">
              {commit.subject}
            </span>
            <Button size="sm" onClick={() => onShowCommit(commit.hash)}>
              Ver commit
            </Button>
          </div>
        )}
        <div className="min-h-0 flex-1">
          <DiffViewer
            text={diff.data ?? ""}
            loading={diff.isLoading}
            error={diff.error ? errText(diff.error) : undefined}
            path={file}
            // Con --follow el archivo pudo tener otro nombre en commits viejos: el diff sale vacío.
            emptyText="Sin cambios de texto en este commit (puede que el archivo tuviera otro nombre entonces)"
          />
        </div>
      </div>
    </div>
  );
}

/* ───────────── Blame ───────────── */

const ROW_H = 18;
const OVERSCAN = 30;
const INFO_W = 300;
/** git blame marca con sha de ceros las líneas aún no confirmadas. */
const isUncommitted = (hash: string): boolean => /^0+$/.test(hash);

interface Range {
  start: number;
  end: number;
}

/** Línea de código con resaltado ligero; memo para no re-tokenizar al hacer scroll. */
const CodeText = memo(function CodeText({
  text,
  path,
}: {
  text: string;
  path: string;
}) {
  if (!text) return <> </>;
  return (
    <>
      {highlightTokens(text, path).map((t, i) =>
        t.cls ? (
          <span key={i} className={t.cls}>
            {t.text}
          </span>
        ) : (
          t.text
        ),
      )}
    </>
  );
});

function LineHistoryPane({
  p,
  file,
  range,
  onClose,
  onShowCommit,
}: {
  p: Project;
  file: string;
  range: Range;
  onClose: () => void;
  onShowCommit: (hash: string) => void;
}) {
  const [picked, setPicked] = useState(0);
  const q = useQuery({
    queryKey: ["git", p.id, "lineHistory", file, range.start, range.end],
    queryFn: () =>
      rpc<LineHistory[]>("git.lineHistory", {
        projectId: p.id,
        file,
        start: range.start,
        end: range.end,
      }),
  });
  useEffect(() => setPicked(0), [range.start, range.end]);
  const list = q.data ?? [];
  const cur = list[picked] ?? null;
  return (
    <div className="flex w-[48%] min-w-[360px] flex-none flex-col border-l border-line-soft">
      <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-2 text-[12px]">
        <span className="min-w-0 flex-1 truncate font-medium">
          Historial de las líneas {range.start}–{range.end}
        </span>
        <button
          type="button"
          aria-label="Cerrar historial de líneas"
          onClick={onClose}
          className="rounded-md border-0 bg-transparent p-1 text-muted hover:bg-hover"
        >
          <X size={14} />
        </button>
      </div>
      {q.isLoading ? (
        <Center>Cargando historial de las líneas…</Center>
      ) : q.error ? (
        <ErrorBox
          title="No se pudo leer el historial de esas líneas"
          error={q.error}
        />
      ) : !list.length ? (
        <Center>Sin commits para esas líneas</Center>
      ) : (
        <>
          <div className="max-h-[40%] flex-none overflow-y-auto border-b border-line-soft">
            {list.map((h, i) => (
              <CommitRow
                key={`${h.commit.hash}-${i}`}
                c={h.commit}
                active={i === picked}
                onPick={() => setPicked(i)}
              />
            ))}
          </div>
          {cur && (
            <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-1.5 text-[12px]">
              <span className="flex-none font-mono text-muted">
                {cur.commit.short}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {cur.commit.subject}
              </span>
              <Button size="sm" onClick={() => onShowCommit(cur.commit.hash)}>
                Ver commit
              </Button>
            </div>
          )}
          <div className="min-h-0 flex-1">
            <DiffViewer
              text={cur?.patch ?? ""}
              path={file}
              emptyText="Sin parche para este commit"
            />
          </div>
        </>
      )}
    </div>
  );
}

function Blame({
  p,
  file,
  rev,
  line,
  onShowCommit,
}: {
  p: Project;
  file: string;
  rev?: string;
  /** Línea a la que saltar al cargar (se resalta y queda seleccionada). */
  line?: number;
  onShowCommit: (hash: string) => void;
}) {
  // Sin revisión se anota HEAD (no el disco): así los números de línea coinciden con los
  // del historial de líneas (git log -L), que trabaja sobre lo commiteado.
  const q = useQuery({
    queryKey: ["git", p.id, "blame", file, rev ?? "HEAD"],
    queryFn: () =>
      rpc<BlameLine[]>("git.blame", { projectId: p.id, file, rev: rev ?? "HEAD" }),
  });
  const lines = q.data ?? [];
  const boxRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [sel, setSel] = useState<Range | null>(null);
  const [histRange, setHistRange] = useState<Range | null>(null);
  /** Línea a la que se saltó (marca más visible que la selección normal). */
  const [target, setTarget] = useState<number | null>(null);
  /** Clave del último salto hecho, para no repetirlo en cada render. */
  const jumped = useRef<string | null>(null);

  // Al cambiar de archivo o revisión, vuelve arriba y limpia la selección.
  useEffect(() => {
    setSel(null);
    setAnchor(null);
    setHistRange(null);
    setTarget(null);
    jumped.current = null;
    setScrollTop(0);
    if (boxRef.current) boxRef.current.scrollTop = 0;
  }, [file, rev]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, [q.isSuccess]);

  // Salto a la línea pedida (una sola vez por archivo/revisión/línea), centrándola en la vista.
  // La lista está virtualizada con filas de alto fijo: el desplazamiento es índice × ROW_H.
  useEffect(() => {
    const el = boxRef.current;
    if (!line || !el || !lines.length) return;
    const key = `${file}:${rev ?? ""}:${line}`;
    if (jumped.current === key) return;
    jumped.current = key;
    let idx = lines.findIndex((l) => l.line === line);
    if (idx < 0) idx = Math.min(lines.length, Math.max(1, line)) - 1;
    const n = lines[idx]!.line || idx + 1;
    const top = Math.max(0, idx * ROW_H - el.clientHeight / 2 + ROW_H / 2);
    el.scrollTop = top;
    setScrollTop(el.scrollTop);
    setAnchor(n);
    setSel({ start: n, end: n });
    setTarget(n);
  }, [line, lines, file, rev]);

  // Inicio de grupo (líneas consecutivas del mismo commit) y antigüedad normalizada 0..1.
  const meta = useMemo(() => {
    const starts = new Uint8Array(lines.length);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (i === 0 || lines[i - 1]!.hash !== l.hash) starts[i] = 1;
      if (isUncommitted(l.hash)) continue;
      if (l.at < min) min = l.at;
      if (l.at > max) max = l.at;
    }
    const span = max - min;
    const age = (at: number): number =>
      span > 0 ? Math.min(1, Math.max(0, (at - min) / span)) : 1;
    return { starts, age };
  }, [lines]);

  const width = Math.max(3, String(lines.length).length);

  const onNum = (e: MouseEvent, n: number): void => {
    setTarget(null);
    if (e.shiftKey && anchor != null) {
      setSel({ start: Math.min(anchor, n), end: Math.max(anchor, n) });
    } else {
      setAnchor(n);
      setSel({ start: n, end: n });
    }
  };

  if (q.isLoading) return <Center>Calculando blame…</Center>;
  if (q.error)
    return (
      <ErrorBox
        title="No se pudo calcular el blame de este archivo"
        error={q.error}
      />
    );
  if (!lines.length) return <Center>El archivo está vacío</Center>;

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(
    lines.length,
    Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN,
  );
  const firstVisible = Math.min(
    lines.length - 1,
    Math.floor(scrollTop / ROW_H),
  );
  const rows: ReactNode[] = [];
  for (let i = first; i < last; i++) {
    const l = lines[i]!;
    const n = l.line || i + 1;
    const start = meta.starts[i] === 1;
    const showInfo = start || i === firstVisible;
    const selected = !!sel && n >= sel.start && n <= sel.end;
    const local = isUncommitted(l.hash);
    const isTarget = target === n;
    rows.push(
      <div
        key={i}
        aria-current={isTarget ? "location" : undefined}
        className={`absolute left-0 flex w-max min-w-full ${isTarget ? "bg-sel" : selected ? "bg-sel-soft" : ""} ${start && i > 0 ? "border-t border-line-soft" : ""}`}
        style={{ top: i * ROW_H, height: ROW_H }}
      >
        <span
          aria-hidden
          className={`w-[3px] flex-none ${local ? "bg-warn" : "bg-link"}`}
          style={{ opacity: local ? 1 : 0.12 + 0.88 * meta.age(l.at) }}
        />
        <div
          className="flex flex-none items-center overflow-hidden pr-2 pl-2"
          style={{ width: INFO_W }}
        >
          {showInfo && local && (
            <span className="truncate font-sans text-[11.5px] text-warn-ink">
              Sin confirmar
            </span>
          )}
          {showInfo && !local && (
            <button
              type="button"
              onClick={() => onShowCommit(l.hash)}
              title={`${l.summary}\n${l.author} · ${fmtDate(l.at)}`}
              className="flex min-w-0 flex-1 items-center gap-1.5 truncate border-0 bg-transparent p-0 text-left font-sans text-[11.5px] text-sub hover:text-link"
            >
              <span className="flex-none font-mono text-[11px] text-muted">
                {l.hash.slice(0, 7)}
              </span>
              <span className="max-w-[90px] flex-none truncate">
                {l.author}
              </span>
              <span className="flex-none text-muted">{fmtAgo(l.at)}</span>
              <span className="min-w-0 truncate text-ink-2">{l.summary}</span>
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => onNum(e, n)}
          aria-label={`Línea ${n}`}
          aria-pressed={selected}
          className={`flex-none cursor-pointer border-0 border-r border-line-soft bg-transparent pr-2 text-right font-mono text-[11px] select-none ${
            selected ? "text-ink" : "text-muted hover:text-ink"
          }`}
          style={{ width: `${width + 2}ch` }}
        >
          {n}
        </button>
        <span className="min-w-0 flex-1 pl-3 font-mono text-[11.5px] whitespace-pre text-ink">
          <CodeText text={l.text} path={file} />
        </span>
      </div>,
    );
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3.5 py-1.5 text-[11.5px] text-muted">
          <span className="min-w-0 flex-1 truncate">
            {lines.length.toLocaleString("es")} líneas
            {rev ? ` · en ${rev.slice(0, 12)}` : ""}
            {sel
              ? ""
              : " · clic en un número de línea (y Mayús+clic) para elegir un rango"}
          </span>
          {sel && (
            <>
              {/* git log -L trabaja sobre HEAD: con otra revisión los números no coincidirían. */}
              {!rev && (
                <Button size="sm" onClick={() => setHistRange(sel)}>
                  <History size={13} />
                  Historial de las líneas {sel.start}–{sel.end}
                </Button>
              )}
              <button
                type="button"
                aria-label="Quitar selección de líneas"
                onClick={() => {
                  setSel(null);
                  setAnchor(null);
                }}
                className="rounded-md border-0 bg-transparent p-1 text-muted hover:bg-hover"
              >
                <X size={13} />
              </button>
            </>
          )}
        </div>
        <div
          ref={boxRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="selectable relative min-h-0 flex-1 overflow-auto bg-code leading-[18px]"
        >
          <div
            className="relative min-w-max"
            style={{ height: lines.length * ROW_H }}
          >
            {rows}
          </div>
        </div>
      </div>
      {histRange && (
        <LineHistoryPane
          p={p}
          file={file}
          range={histRange}
          onClose={() => setHistRange(null)}
          onShowCommit={onShowCommit}
        />
      )}
    </div>
  );
}

/* ───────────── Vista del archivo ───────────── */

export default function GitFileView(props: {
  p: Project;
  file: string;
  rev?: string;
  /** Línea a mostrar (abre Blame en esa línea). */
  line?: number;
  onBack: () => void;
  onShowCommit: (hash: string) => void;
}) {
  const { p, file, rev, line, onBack, onShowCommit } = props;
  const [mode, setMode] = useState<Mode>(line ? "blame" : "historial");
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none items-center gap-3 border-b border-line-soft px-3.5 py-2">
        <Button size="sm" onClick={onBack}>
          <ArrowLeft size={13} />
          Volver
        </Button>
        <span
          className="selectable min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium"
          title={file}
        >
          {file}
        </span>
        <Button
          size="sm"
          title={rev ? "Abre la versión actual del archivo (no la de esa revisión)" : line ? `Abrir en el editor en la línea ${line}` : "Abrir en el editor"}
          // En otra revisión los números de línea no corresponden al archivo del disco.
          onClick={() => void openProjectIn(p, { file, line: rev ? undefined : line })}
        >
          <SquareArrowOutUpRight size={13} aria-hidden />
          Abrir en el editor
        </Button>
        <Segmented<Mode>
          value={mode}
          onChange={setMode}
          options={[
            { value: "historial", label: "Historial" },
            { value: "blame", label: "Blame" },
          ]}
        />
      </div>
      {mode === "historial" ? (
        <FileHistory p={p} file={file} onShowCommit={onShowCommit} />
      ) : (
        <Blame
          p={p}
          file={file}
          rev={rev}
          line={line}
          onShowCommit={onShowCommit}
        />
      )}
    </div>
  );
}
