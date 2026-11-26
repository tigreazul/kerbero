import { create } from 'zustand'
import { persist } from 'zustand/middleware'

// ── Modelo ─────────────────────────────────────────────────────────────

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del' | 'meta'
  text: string
  oldNo: number | null
  newNo: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface DiffFile {
  oldPath: string | null
  newPath: string | null
  header: string[]
  hunks: DiffHunk[]
  binary: boolean
  modeChange: { old: string; new: string } | null
  isNew: boolean
  isDeleted: boolean
  renamed: boolean
}

const NO_EOL = '\\ No newline at end of file'
/** Marca de «sin salto final» (git la traduce según el idioma, pero empieza igual). */
const isNoEol = (l: DiffLine): boolean => l.kind === 'meta' && l.text.startsWith('\\ ') && !l.text.includes('truncado')

// ── Rutas ──────────────────────────────────────────────────────────────

/** Deshace las comillas estilo C que usa git para rutas con caracteres raros. */
function unquote(s: string): string {
  if (!s.startsWith('"')) return s
  const bytes: number[] = []
  const enc = new TextEncoder()
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 }
  for (let i = 1; i < s.length; i++) {
    const c = s[i]!
    if (c === '"') break
    if (c === '\\' && i + 1 < s.length) {
      const n = s[i + 1]!
      if (/[0-7]/.test(n)) {
        bytes.push(parseInt(s.slice(i + 1, i + 4), 8))
        i += 3
      } else {
        bytes.push(esc[n] ?? n.charCodeAt(0))
        i += 1
      }
    } else bytes.push(...enc.encode(c))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** Ruta de una línea `---`/`+++`: sin prefijo a/ b/, null si es /dev/null. */
function pathOf(raw: string): string | null {
  let s = raw.replace(/\t.*$/, '')
  if (s === '/dev/null') return null
  s = unquote(s)
  return /^[a-z]\//.test(s) ? s.slice(2) : s
}

/** Rutas de `diff --git a/X b/Y` (ambiguo con espacios: se prefiere X == Y). */
function gitLinePaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+(.*)$/.exec(rest)
    if (!m) return null
    return [pathOf(m[1]!) ?? '', pathOf(m[2]!) ?? '']
  }
  if ((rest.length - 1) % 2 === 0) {
    const half = (rest.length - 1) / 2
    const a = rest.slice(0, half)
    const b = rest.slice(half + 1)
    if (a.slice(2) === b.slice(2)) return [a.slice(2), b.slice(2)]
  }
  const k = rest.lastIndexOf(' b/')
  if (k < 0) return null
  return [pathOf(rest.slice(0, k)) ?? '', pathOf(rest.slice(k + 1)) ?? '']
}

const needsQuote = (p: string): boolean => /["\\\x00-\x1f\x7f]/.test(p)

function quotePath(p: string): string {
  if (!needsQuote(p)) return p
  const map: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\t': '\\t', '\r': '\\r' }
  return `"${p.replace(/["\\\x00-\x1f\x7f]/g, (c) => map[c] ?? `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`
}

// ── Parseo ─────────────────────────────────────────────────────────────

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Estructura un diff unificado de git (uno o varios archivos). */
export function parseDiff(text: string): DiffFile[] {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const files: DiffFile[] = []
  let cur: DiffFile | null = null
  const newFile = (first: string): DiffFile => {
    const f: DiffFile = {
      oldPath: null, newPath: null, header: [first], hunks: [], binary: false,
      modeChange: null, isNew: false, isDeleted: false, renamed: false
    }
    files.push(f)
    return f
  }
  let i = 0
  while (i < lines.length) {
    const l = lines[i]!
    if (l.startsWith('diff --git ') || l.startsWith('diff --cc ') || l.startsWith('diff --combined ')) {
      cur = newFile(l)
      if (l.startsWith('diff --git ')) {
        const p = gitLinePaths(l.slice(11))
        if (p) [cur.oldPath, cur.newPath] = p
      }
      i++
      continue
    }
    const m = HUNK_RE.exec(l)
    if (m && cur) {
      const h: DiffHunk = {
        header: l,
        oldStart: +m[1]!, oldLines: m[2] == null ? 1 : +m[2],
        newStart: +m[3]!, newLines: m[4] == null ? 1 : +m[4],
        lines: []
      }
      cur.hunks.push(h)
      i++
      let oldRem = h.oldLines
      let newRem = h.newLines
      let o = h.oldStart
      let n = h.newStart
      // Se consume por contadores: una línea «-- x» borrada no se confunde con cabecera.
      while (i < lines.length && (oldRem > 0 || newRem > 0)) {
        const s = lines[i]!
        const c = s[0]
        if (c === ' ' || s === '') {
          h.lines.push({ kind: 'ctx', text: s.slice(1), oldNo: o++, newNo: n++ })
          oldRem--
          newRem--
        } else if (c === '-') {
          h.lines.push({ kind: 'del', text: s.slice(1), oldNo: o++, newNo: null })
          oldRem--
        } else if (c === '+') {
          h.lines.push({ kind: 'add', text: s.slice(1), oldNo: null, newNo: n++ })
          newRem--
        } else if (c === '\\') {
          h.lines.push({ kind: 'meta', text: s, oldNo: null, newNo: null })
        } else break
        i++
      }
      while (i < lines.length && lines[i]!.startsWith('\\')) {
        h.lines.push({ kind: 'meta', text: lines[i]!, oldNo: null, newNo: null })
        i++
      }
      continue
    }
    if (l.startsWith('--- ') && (!cur || cur.hunks.length)) {
      // Diff sin cabecera «diff --git» (p. ej. diff -u plano).
      cur = newFile(l)
    } else if (!cur) {
      i++
      continue
    } else cur.header.push(l)
    if (l.startsWith('--- ')) cur.oldPath = pathOf(l.slice(4))
    else if (l.startsWith('+++ ')) cur.newPath = pathOf(l.slice(4))
    else if (l.startsWith('new file mode')) {
      cur.isNew = true
      cur.oldPath = null
    } else if (l.startsWith('deleted file mode')) {
      cur.isDeleted = true
      cur.newPath = null
    } else if (l.startsWith('old mode ')) cur.modeChange = { old: l.slice(9).trim(), new: cur.modeChange?.new ?? '' }
    else if (l.startsWith('new mode ')) cur.modeChange = { old: cur.modeChange?.old ?? '', new: l.slice(9).trim() }
    else if (l.startsWith('rename from ')) {
      cur.renamed = true
      cur.oldPath = unquote(l.slice(12))
    } else if (l.startsWith('rename to ')) {
      cur.renamed = true
      cur.newPath = unquote(l.slice(10))
    } else if (l.startsWith('Binary files ') || l === 'GIT binary patch') cur.binary = true
    i++
  }
  return files
}

// ── Parches parciales ──────────────────────────────────────────────────

interface Out {
  c: ' ' | '+' | '-'
  text: string
  noEol: boolean
}

/**
 * Parche para `git apply --recount` con solo los hunks/líneas elegidos (semántica de git-gui).
 * reverse=false: '-' no elegidas → contexto, '+' no elegidas se omiten.
 * reverse=true: '+' no elegidas → contexto, '-' no elegidas se omiten.
 * Devuelve '' si no queda ningún cambio.
 */
export function buildPatch(file: DiffFile, sel: { hunk: number; lines?: Set<number> }[], reverse: boolean): string {
  if (file.binary) return ''
  const chosen = new Map<number, Set<number> | undefined>()
  for (const s of sel) {
    if (!chosen.has(s.hunk)) chosen.set(s.hunk, s.lines)
    else {
      const prev = chosen.get(s.hunk)
      if (prev && s.lines) chosen.set(s.hunk, new Set([...prev, ...s.lines]))
      else chosen.set(s.hunk, undefined)
    }
  }
  let partial = false
  const hunks: { h: DiffHunk; out: Out[] }[] = []
  file.hunks.forEach((h, hi) => {
    const hasChanges = h.lines.some((l) => l.kind === 'add' || l.kind === 'del')
    if (!chosen.has(hi)) {
      if (hasChanges) partial = true
      return
    }
    const pick = chosen.get(hi)
    const out: Out[] = []
    let changes = 0
    const lines = h.lines
    const noEolAfter = (k: number): boolean => {
      const n = lines[k + 1]
      return !!n && n.kind === 'meta' && isNoEol(n)
    }
    const emit = (li: number): void => {
      const l = lines[li]!
      const picked = !pick || pick.has(li)
      const noEol = noEolAfter(li)
      if (l.kind === 'add') {
        if (picked) {
          out.push({ c: '+', text: l.text, noEol })
          changes++
        } else {
          partial = true
          if (reverse) out.push({ c: ' ', text: l.text, noEol })
        }
      } else if (picked) {
        out.push({ c: '-', text: l.text, noEol })
        changes++
      } else {
        partial = true
        if (!reverse) out.push({ c: ' ', text: l.text, noEol })
      }
    }
    // Cada bloque de cambios (-… seguido de +…) se emite por posiciones emparejadas
    // (-1 +1 -2 +2 …), igual que en la vista dividida: así elegir solo el par {-a,+A} deja
    // «A» en el lugar de «a» y no reordena las líneas no elegidas.
    let i = 0
    while (i < lines.length) {
      const l = lines[i]!
      if (l.kind === 'meta') {
        i++
        continue
      }
      if (l.kind === 'ctx') {
        out.push({ c: ' ', text: l.text, noEol: noEolAfter(i) })
        i++
        continue
      }
      const dels: number[] = []
      const adds: number[] = []
      while (i < lines.length && lines[i]!.kind !== 'ctx') {
        const k = lines[i]!.kind
        if (k === 'del') dels.push(i)
        else if (k === 'add') adds.push(i)
        i++
      }
      for (let j = 0; j < Math.max(dels.length, adds.length); j++) {
        if (j < dels.length) emit(dels[j]!)
        if (j < adds.length) emit(adds[j]!)
      }
    }
    if (changes) hunks.push({ h, out: fixNoEol(out) })
  })
  if (!hunks.length) return ''

  // Un archivo nuevo/eliminado aplicado a medias pasa a ser una modificación.
  const asNew = file.isNew && !(reverse && partial)
  const asDeleted = file.isDeleted && !(!reverse && partial)
  // En un renombrado se usa la ruta que existe en el destino (índice o árbol) en ambos lados:
  // así se aplica solo el contenido y el renombre queda como está.
  const same = file.renamed ? (reverse ? file.newPath : file.oldPath) : null
  const oldP = same ?? file.oldPath ?? file.newPath ?? ''
  const newP = same ?? file.newPath ?? file.oldPath ?? ''
  const res: string[] = [`diff --git ${quotePath(`a/${oldP}`)} ${quotePath(`b/${newP}`)}`]
  const modeOf = (prefix: string): string => file.header.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim() ?? '100644'
  if (asNew) res.push(`new file mode ${modeOf('new file mode ')}`)
  else if (asDeleted) res.push(`deleted file mode ${modeOf('deleted file mode ')}`)
  else if (file.modeChange && !partial && file.modeChange.old && file.modeChange.new) {
    res.push(`old mode ${file.modeChange.old}`, `new mode ${file.modeChange.new}`)
  }
  res.push(asNew ? '--- /dev/null' : `--- ${quotePath(`a/${oldP}`)}`)
  res.push(asDeleted ? '+++ /dev/null' : `+++ ${quotePath(`b/${newP}`)}`)
  for (const { h, out } of hunks) {
    const oldN = out.filter((o) => o.c !== '+').length
    const newN = out.filter((o) => o.c !== '-').length
    const oldS = oldN > 0 && h.oldStart === 0 ? 1 : h.oldStart
    const newS = newN > 0 && h.newStart === 0 ? 1 : h.newStart
    const tail = h.header.replace(HUNK_RE, '')
    res.push(`@@ -${oldS},${oldN} +${newS},${newN} @@${tail}`)
    for (const o of out) {
      res.push(o.c + o.text)
      if (o.noEol) res.push(NO_EOL)
    }
  }
  return res.join('\n') + '\n'
}

/** Corrige marcas «sin salto final» que quedaron en medio de un lado del hunk. */
function fixNoEol(out: Out[]): Out[] {
  const res: Out[] = []
  for (let i = 0; i < out.length; i++) {
    const o = out[i]!
    if (!o.noEol) {
      res.push(o)
      continue
    }
    const rest = out.slice(i + 1)
    const laterOld = rest.some((r) => r.c !== '+')
    const laterNew = rest.some((r) => r.c !== '-')
    if (o.c === ' ') {
      if (laterNew && !laterOld) {
        // El viejo termina aquí sin salto; el nuevo sigue: la línea gana su salto.
        res.push({ c: '-', text: o.text, noEol: true }, { c: '+', text: o.text, noEol: false })
      } else if (laterOld && !laterNew) {
        res.push({ c: '-', text: o.text, noEol: false }, { c: '+', text: o.text, noEol: true })
      } else res.push({ ...o, noEol: !laterOld && !laterNew })
    } else if (o.c === '-') res.push({ ...o, noEol: !laterOld })
    else res.push({ ...o, noEol: !laterNew })
  }
  return res
}

// ── Diff por palabras ──────────────────────────────────────────────────

const TOKEN_RE = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu

type Seg = { text: string; changed: boolean }

function mergeSegs(segs: Seg[]): Seg[] {
  const out: Seg[] = []
  for (const s of segs) {
    const last = out[out.length - 1]
    if (last && last.changed === s.changed) last.text += s.text
    else if (s.text) out.push({ ...s })
  }
  return out
}

/** Diff por tokens (LCS). Si las líneas son enormes, marca todo como cambiado. */
export function wordDiff(a: string, b: string): { a: Seg[]; b: Seg[] } {
  if (a === b) return { a: [{ text: a, changed: false }], b: [{ text: b, changed: false }] }
  // Prefijo y sufijo comunes por caracteres: abarata la LCS.
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  // No partir pares sustitutos (emoji, CJK poco común) entre lo común y lo cambiado.
  const hi = (c: number): boolean => c >= 0xd800 && c <= 0xdbff
  const lo = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff
  if (p > 0 && hi(a.charCodeAt(p - 1))) p--
  if (s > 0 && lo(a.charCodeAt(a.length - s))) s--
  // Ajusta a límite de token para no partir palabras.
  const isW = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}_]/u.test(c)
  while (p > 0 && isW(a[p - 1]) && (isW(a[p]) || isW(b[p]))) p--
  while (s > 0 && isW(a[a.length - s]) && (isW(a[a.length - s - 1]) || isW(b[b.length - s - 1]))) s--
  const ta = a.slice(p, a.length - s).match(TOKEN_RE) ?? []
  const tb = b.slice(p, b.length - s).match(TOKEN_RE) ?? []
  const pre: Seg[] = p ? [{ text: a.slice(0, p), changed: false }] : []
  const sufA: Seg[] = s ? [{ text: a.slice(a.length - s), changed: false }] : []
  const sufB: Seg[] = s ? [{ text: b.slice(b.length - s), changed: false }] : []
  const n = ta.length
  const m = tb.length
  if (n * m > 250_000) {
    return {
      a: mergeSegs([...pre, { text: ta.join(''), changed: true }, ...sufA]),
      b: mergeSegs([...pre, { text: tb.join(''), changed: true }, ...sufB])
    }
  }
  // Tabla LCS de sufijos.
  const w = m + 1
  const dp = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = ta[i] === tb[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!)
    }
  }
  const ra: Seg[] = [...pre]
  const rb: Seg[] = [...pre]
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      ra.push({ text: ta[i]!, changed: false })
      rb.push({ text: tb[j]!, changed: false })
      i++
      j++
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) ra.push({ text: ta[i++]!, changed: true })
    else rb.push({ text: tb[j++]!, changed: true })
  }
  while (i < n) ra.push({ text: ta[i++]!, changed: true })
  while (j < m) rb.push({ text: tb[j++]!, changed: true })
  // Los espacios sueltos entre cambios también se marcan, para bloques legibles.
  const glue = (segs: Seg[]): Seg[] =>
    segs.map((x, k) =>
      !x.changed && /^\s+$/.test(x.text) && segs[k - 1]?.changed && segs[k + 1]?.changed ? { ...x, changed: true } : x
    )
  return { a: mergeSegs(glue([...ra, ...sufA])), b: mergeSegs(glue([...rb, ...sufB])) }
}

// ── Preferencias ───────────────────────────────────────────────────────

export interface DiffPrefs {
  split: boolean
  ignoreWs: boolean
  context: number
  wordDiff: boolean
  invisibles: boolean
  wrap: boolean
}

export const useDiffPrefs = create<DiffPrefs & { set: (p: Partial<DiffPrefs>) => void }>()(
  persist(
    (set) => ({
      split: false,
      ignoreWs: false,
      context: 3,
      wordDiff: true,
      invisibles: false,
      wrap: false,
      set: (p) => set(p)
    }),
    {
      name: 'kerbero-diff',
      partialize: ({ split, ignoreWs, context, wordDiff, invisibles, wrap }) => ({ split, ignoreWs, context, wordDiff, invisibles, wrap })
    }
  )
)

// ── Resaltado ligero ───────────────────────────────────────────────────

interface Lang {
  line: string[]
  block: boolean
  strings: string
  kw: Set<string>
  /** `#` inicial como cabecera (markdown). */
  md?: boolean
}

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean))

const JS_KW = words(`const let var function return if else for while do switch case break continue new class extends import export from default
  async await try catch finally throw typeof instanceof in of this super null undefined true false interface type enum implements
  public private protected readonly static void yield as satisfies keyof declare namespace delete get set`)
const C_KW = words(`int long short char float double bool boolean void unsigned signed struct union enum typedef const static extern return if else
  for while do switch case break continue default goto sizeof true false null nullptr class public private protected virtual override
  new delete this namespace using template typename include define ifdef ifndef endif import package final abstract interface
  extends implements throws throw try catch finally var val fun let func guard self Self nil when object data sealed open internal
  struct protocol extension async await in is as super`)

const LANGS: Record<string, Lang> = {
  js: { line: ['//'], block: true, strings: `"'\``, kw: JS_KW },
  rs: {
    line: ['//'], block: true, strings: `"`,
    kw: words(`fn let mut pub struct enum impl trait use mod crate self Self super match if else for while loop return break continue as
      where async await move ref const static unsafe dyn true false None Some Ok Err type in extern`)
  },
  py: {
    line: ['#'], block: false, strings: `"'`,
    kw: words(`def class return if elif else for while import from as with try except finally raise pass break continue lambda yield
      None True False and or not in is async await global nonlocal self`)
  },
  php: {
    line: ['//', '#'], block: true, strings: `"'`,
    kw: words(`function return if else elseif foreach for while echo class public private protected static new use namespace null true
      false array as try catch throw extends implements fn match require include const abstract final interface trait`)
  },
  go: {
    line: ['//'], block: true, strings: `"'\``,
    kw: words(`func package import return if else for range var const type struct interface map chan go defer select switch case
      break continue default nil true false`)
  },
  c: { line: ['//'], block: true, strings: `"'`, kw: C_KW },
  css: { line: [], block: true, strings: `"'`, kw: words('important media import supports keyframes from to') },
  json: { line: [], block: false, strings: `"`, kw: words('true false null') },
  sh: {
    line: ['#'], block: false, strings: `"'`,
    kw: words('if then else elif fi for while do done case esac function return in export local echo set unset source exit')
  },
  yaml: { line: ['#'], block: false, strings: `"'`, kw: words('true false null yes no on off') },
  sql: {
    line: ['--'], block: true, strings: `'"`,
    kw: words(`select from where and or not insert into values update set delete create table alter drop index join left right inner
      outer on as group by order having limit null is in like begin end commit rollback SELECT FROM WHERE AND OR NOT INSERT INTO
      VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP JOIN LEFT RIGHT INNER ON AS GROUP BY ORDER HAVING LIMIT NULL IS IN LIKE`)
  },
  md: { line: [], block: false, strings: '`', kw: new Set(), md: true }
}

const EXT: Record<string, string> = {
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js', vue: 'js', svelte: 'js',
  rs: 'rs', py: 'py', pyi: 'py', rb: 'py', php: 'php', go: 'go',
  java: 'c', kt: 'c', kts: 'c', swift: 'c', c: 'c', h: 'c', cc: 'c', cpp: 'c', hpp: 'c', cs: 'c', dart: 'c', scala: 'c',
  css: 'css', scss: 'css', less: 'css', json: 'json', jsonc: 'js', json5: 'js',
  sh: 'sh', bash: 'sh', zsh: 'sh', fish: 'sh', env: 'sh', toml: 'yaml', yaml: 'yaml', yml: 'yaml', ini: 'yaml', conf: 'sh',
  sql: 'sql', md: 'md', mdx: 'md', markdown: 'md', dockerfile: 'sh', makefile: 'sh'
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const compiled = new Map<string, RegExp>()

/** Regex combinada por lenguaje: 1 comentario, 2 cadena, 3 número, 4 palabra. */
function regexFor(key: string, lang: Lang): RegExp {
  let re = compiled.get(key)
  if (re) return re
  const comments: string[] = []
  if (lang.block) comments.push('\\/\\*.*?(?:\\*\\/|$)')
  for (const l of lang.line) comments.push(`${escRe(l)}.*$`)
  if (lang.block) comments.push('^\\s*\\*(?:\\s.*|\\/)?$')
  const strs = [...lang.strings].map((q) => `${escRe(q)}(?:[^${escRe(q)}\\\\]|\\\\.)*(?:${escRe(q)}|$)`)
  re = new RegExp(
    `(${comments.join('|') || '(?!)'})|(${strs.join('|') || '(?!)'})|(\\b0[xX][0-9a-fA-F_]+\\b|\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?[a-zA-Z%]*\\b|#[0-9a-fA-F]{3,8}\\b)|([A-Za-z_$@][\\w$-]*)`,
    'g'
  )
  compiled.set(key, re)
  return re
}

/** Resaltado por línea según la extensión (sin estado multilínea). Texto plano: cls ''. */
export function highlightTokens(line: string, path: string): { text: string; cls: string }[] {
  const name = (path.split('/').pop() ?? '').toLowerCase()
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name
  const key = EXT[ext]
  const lang = key ? LANGS[key] : undefined
  if (!lang || !line || line.length > 2000) return [{ text: line, cls: '' }]
  if (lang.md) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) return [{ text: line, cls: 'text-link font-semibold' }]
    if (/^\s*>/.test(line)) return [{ text: line, cls: 'text-muted' }]
  }
  const re = regexFor(key!, lang)
  re.lastIndex = 0
  const out: { text: string; cls: string }[] = []
  let at = 0
  const push = (text: string, cls: string): void => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.cls === cls) last.text += text
    else out.push({ text, cls })
  }
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[0] === '') {
      re.lastIndex++
      continue
    }
    push(line.slice(at, m.index), '')
    let cls = ''
    if (m[1]) cls = 'text-muted italic'
    else if (m[2]) {
      // En JSON las claves (cadena seguida de «:») van en otro color.
      cls = key === 'json' && /^\s*:/.test(line.slice(m.index + m[0].length)) ? 'text-link' : 'text-ok'
    } else if (m[3]) cls = 'text-warn-ink'
    else if (m[4]) {
      if (lang.kw.has(m[4])) cls = 'text-link'
      else if (key === 'css' && m[4].startsWith('@')) cls = 'text-link'
    }
    push(m[0], cls)
    at = m.index + m[0].length
  }
  push(line.slice(at), '')
  return out
}
