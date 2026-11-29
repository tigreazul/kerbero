//! Commit Composer: divide los cambios sin commitear en varios commits.
//!
//! El motor numera las unidades de cambio (hunks de archivos de texto y archivos completos);
//! la IA o el usuario solo asignan ids a commits. El contenido de cada commit lo construye el
//! motor a partir del blob de HEAD y de los hunks elegidos (nunca un parche de la IA), los
//! árboles se arman en un índice temporal y HEAD se mueve solo cuando todos salieron bien. El
//! árbol de trabajo no se toca.

use super::{read, refs, runner};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 400;

/// git con bytes crudos, entrada opcional y variables de entorno (índice temporal).
async fn raw(path: &str, args: &[&str], env: &[(&str, &Path)], stdin: Option<&[u8]>) -> Result<Vec<u8>> {
    use tokio::io::AsyncWriteExt;
    let mut c = tokio::process::Command::new(runner::git_program());
    c.arg("-C").arg(path).arg("-c").arg("core.quotepath=off").args(args);
    for (k, v) in env {
        c.env(k, v);
    }
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(if stdin.is_some() { std::process::Stdio::piped() } else { std::process::Stdio::null() })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = c.spawn().context("no se pudo ejecutar git")?;
    if let (Some(data), Some(mut si)) = (stdin, child.stdin.take()) {
        si.write_all(data).await?;
        si.shutdown().await?;
    }
    let out = child.wait_with_output().await?;
    if !out.status.success() {
        bail!("git {}: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(out.stdout)
}

async fn raw_str(path: &str, args: &[&str], env: &[(&str, &Path)], stdin: Option<&[u8]>) -> Result<String> {
    Ok(String::from_utf8_lossy(&raw(path, args, env, stdin).await?).trim().to_string())
}

#[derive(Clone, Debug)]
struct Line {
    /// ' ', '-' o '+'
    kind: u8,
    text: String,
    /// La línea termina en salto (falta solo en la última de un archivo sin salto final).
    nl: bool,
}

#[derive(Clone, Debug)]
struct Hunk {
    old_start: usize,
    old_count: usize,
    header: String,
    lines: Vec<Line>,
}

#[derive(Clone, Debug)]
enum Change {
    /// Archivo de texto modificado: se puede repartir por hunks.
    Text { file: String, mode: String, old: String, hunks: Vec<Hunk> },
    /// Archivo nuevo, reemplazado (binario, symlink, modo) o con contenido no partible.
    Whole { file: String, label: &'static str },
    Delete { file: String },
}

impl Change {
    fn file(&self) -> &str {
        match self {
            Change::Text { file, .. } | Change::Whole { file, .. } | Change::Delete { file } => file,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Unit {
    pub id: String,
    pub file: String,
    /// "hunk" | "file"
    pub kind: &'static str,
    /// Cabecera del hunk (@@ …) o qué le pasa al archivo (nuevo, borrado, binario…).
    pub label: String,
    pub added: u32,
    pub removed: u32,
    /// Texto para mostrar (truncado).
    pub preview: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Units {
    pub fingerprint: String,
    pub units: Vec<Unit>,
    /// Cambios que el Composer no incluye (submódulos), con el motivo.
    pub excluded: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub message: String,
    pub units: Vec<String>,
}

struct Gathered {
    changes: Vec<Change>,
    /// Modo del lado nuevo según git (`diff --raw`) por archivo con seguimiento.
    modes: HashMap<String, String>,
    filemode: bool,
    /// unidad → (índice de cambio, índice de hunk o None si es archivo completo)
    map: Vec<(usize, Option<usize>)>,
    out: Units,
}

fn parse_hunks(diff: &str) -> Vec<Hunk> {
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut in_hunk = false;
    for line in diff.split_inclusive('\n') {
        if let Some(rest) = line.strip_prefix("@@ ") {
            let old = rest.split_whitespace().find(|t| t.starts_with('-')).unwrap_or("-0");
            let mut it = old[1..].split(',');
            let start = it.next().and_then(|x| x.parse().ok()).unwrap_or(0);
            let count = it.next().map(|x| x.parse().unwrap_or(0)).unwrap_or(1);
            hunks.push(Hunk { old_start: start, old_count: count, header: line.trim_end().to_string(), lines: vec![] });
            in_hunk = true;
            continue;
        }
        if !in_hunk {
            continue;
        }
        let Some(h) = hunks.last_mut() else { continue };
        let b = line.as_bytes().first().copied().unwrap_or(b' ');
        if b == b'\\' {
            // «\ No newline at end of file»: la línea anterior no tiene salto.
            if let Some(l) = h.lines.last_mut() {
                l.nl = false;
            }
            continue;
        }
        if matches!(b, b' ' | b'-' | b'+') {
            let body = &line[1..];
            let (text, nl) = match body.strip_suffix('\n') {
                Some(t) => (t.to_string(), true),
                None => (body.to_string(), false),
            };
            h.lines.push(Line { kind: b, text, nl });
        }
    }
    hunks
}

/// Contenido del archivo con solo los hunks `sel` aplicados sobre el de HEAD.
fn build(old: &str, hunks: &[Hunk], sel: &HashSet<usize>) -> String {
    let old_lines: Vec<&str> = old.split_inclusive('\n').collect();
    let mut out = String::with_capacity(old.len());
    let mut cur = 0usize;
    for (i, h) in hunks.iter().enumerate() {
        // Con 0 líneas viejas, old_start es la línea tras la cual se inserta.
        let start = if h.old_count == 0 { h.old_start } else { h.old_start.saturating_sub(1) };
        let start = start.min(old_lines.len()).max(cur);
        for l in &old_lines[cur..start] {
            out.push_str(l);
        }
        let end = (start + h.old_count).min(old_lines.len());
        if sel.contains(&i) {
            for l in h.lines.iter().filter(|l| l.kind != b'-') {
                out.push_str(&l.text);
                if l.nl {
                    out.push('\n');
                }
            }
        } else {
            for l in &old_lines[start..end] {
                out.push_str(l);
            }
        }
        cur = end;
    }
    for l in &old_lines[cur.min(old_lines.len())..] {
        out.push_str(l);
    }
    out
}

fn preview_of(lines: &[Line]) -> String {
    let mut s = String::new();
    for (n, l) in lines.iter().enumerate() {
        if n >= 120 || s.len() > 6000 {
            s.push_str(&format!("… ({} líneas más)\n", lines.len() - n));
            break;
        }
        s.push(l.kind as char);
        s.push_str(&l.text);
        s.push('\n');
    }
    s
}

fn fingerprint(parts: &[&str]) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for p in parts {
        p.hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

/// Modo y hash (con filtros, como lo guardaría `git add`) del archivo del árbol de trabajo.
/// `known`: modo que git ya calculó (`diff --raw`, respeta core.fileMode); sin él, archivo
/// nuevo: ejecutable solo si core.fileMode lo deja ver.
async fn worktree_entry(path: &str, file: &str, known: Option<&str>, filemode: bool) -> Result<(String, String)> {
    let full = Path::new(path).join(file);
    let meta = std::fs::symlink_metadata(&full).with_context(|| format!("no se pudo leer {file}"))?;
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&full)?;
        let sha = raw_str(path, &["hash-object", "-w", "--no-filters", "--stdin"], &[], Some(target.as_os_str().as_encoded_bytes())).await?;
        return Ok(("120000".into(), sha));
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = match known.filter(|m| matches!(*m, "100644" | "100755")) {
        Some(m) => m.to_string(),
        None if filemode && meta.permissions().mode() & 0o100 != 0 => "100755".into(),
        None => "100644".into(),
    };
    Ok((mode, worktree_entry_hash(path, file, true).await?))
}

async fn gather(path: &str) -> Result<Gathered> {
    let head = read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.map_err(|_| anyhow!("el repo todavía no tiene commits"))?;
    let head = head.trim().to_string();
    let st = super::status(path).await?;
    if st.op_state.is_some() {
        bail!("hay una operación en curso: termínala o abórtala primero");
    }
    if st.files.iter().any(|f| f.kind == "U") {
        bail!("hay archivos en conflicto");
    }
    let rawd = raw(path, &["diff", "HEAD", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=none"], &[], None).await?;
    let raws = String::from_utf8_lossy(&rawd).into_owned();
    let numd = raw(path, &["diff", "HEAD", "--numstat", "-z", "--no-renames", "--no-ext-diff"], &[], None).await?;
    let nums = String::from_utf8_lossy(&numd).into_owned();
    let untracked = read(path, &["ls-files", "-z", "--others", "--exclude-standard"]).await?;
    let binary: HashSet<String> = nums
        .split('\0')
        .filter_map(|r| r.strip_prefix("-\t-\t"))
        .map(str::to_string)
        .collect();
    // :modoA modoB shaA shaB estado\0ruta\0
    let mut entries: Vec<(String, String, char, String)> = Vec::new();
    let mut it = raws.split('\0');
    while let Some(meta) = it.next() {
        let Some(meta) = meta.strip_prefix(':') else { continue };
        let Some(file) = it.next() else { break };
        let f: Vec<&str> = meta.split_whitespace().collect();
        if f.len() < 5 {
            continue;
        }
        entries.push((f[0].to_string(), f[1].to_string(), f[4].chars().next().unwrap_or('M'), file.to_string()));
    }
    let mut excluded = Vec::new();
    let mut changes = Vec::new();
    let mut diffs = Vec::new();
    let mut modes = HashMap::new();
    let filemode = read(path, &["config", "--bool", "core.fileMode"]).await.map(|s| s.trim() != "false").unwrap_or(true);
    for (om, nm, status, file) in entries {
        if nm != "000000" {
            modes.insert(file.clone(), nm.clone());
        }
        if om == "160000" || nm == "160000" {
            excluded.push(format!("{file} (submódulo)"));
            continue;
        }
        match status {
            'D' => changes.push(Change::Delete { file }),
            'A' => changes.push(Change::Whole { file, label: "archivo nuevo" }),
            _ if om != nm || binary.contains(&file) || om == "120000" => {
                let label = if binary.contains(&file) { "binario" } else if om != nm { "cambio de modo" } else { "enlace simbólico" };
                changes.push(Change::Whole { file, label })
            }
            _ => {
                let lit = format!(":(literal){file}");
                let d = raw(path, &["diff", "HEAD", "-U3", "--no-color", "--no-ext-diff", "--no-textconv", "--", &lit], &[], None).await?;
                let old = raw(path, &["cat-file", "blob", &format!("HEAD:{file}")], &[], None).await?;
                let (Ok(d), Ok(old)) = (String::from_utf8(d), String::from_utf8(old)) else {
                    changes.push(Change::Whole { file, label: "no es texto UTF-8" });
                    continue;
                };
                diffs.push(d.clone());
                let hunks = parse_hunks(&d);
                if hunks.is_empty() {
                    // Solo cambió algo que el diff no muestra como hunks (p. ej. filtros).
                    changes.push(Change::Whole { file, label: "cambio sin hunks" });
                    continue;
                }
                changes.push(Change::Text { file, mode: om, old, hunks });
            }
        }
    }
    for f in untracked.split('\0').filter(|s| !s.is_empty()) {
        if f.ends_with('/') {
            excluded.push(format!("{f} (repositorio anidado)"));
            continue;
        }
        // Quitado del índice pero todavía en disco: es un «dejar de seguir», no un archivo nuevo.
        if changes.iter().any(|c| matches!(c, Change::Delete { file } if file == f)) {
            continue;
        }
        changes.push(Change::Whole { file: f.to_string(), label: "archivo nuevo sin seguimiento" });
    }
    if changes.is_empty() {
        bail!("no hay cambios sin commitear");
    }
    if changes.len() > MAX_FILES {
        bail!("demasiados archivos con cambios ({}; máximo {MAX_FILES})", changes.len());
    }
    changes.sort_by(|a, b| a.file().cmp(b.file()));

    // Red de seguridad: con todos los hunks, el contenido construido debe ser el del árbol de
    // trabajo (filtrado como lo guardaría git). Si no, ese archivo va completo.
    for c in changes.iter_mut() {
        if let Change::Text { file, old, hunks, .. } = c {
            let all: HashSet<usize> = (0..hunks.len()).collect();
            let built = build(old, hunks, &all);
            let a = raw_str(path, &["hash-object", "--no-filters", "--stdin"], &[], Some(built.as_bytes())).await?;
            let b = worktree_entry_hash(path, file, false).await?;
            if a != b {
                *c = Change::Whole { file: file.clone(), label: "no se puede partir" };
            }
        }
    }

    let mut units = Vec::new();
    let mut map = Vec::new();
    for (ci, c) in changes.iter().enumerate() {
        match c {
            Change::Text { file, hunks, .. } => {
                for (hi, h) in hunks.iter().enumerate() {
                    let added = h.lines.iter().filter(|l| l.kind == b'+').count() as u32;
                    let removed = h.lines.iter().filter(|l| l.kind == b'-').count() as u32;
                    units.push(Unit {
                        id: format!("u{}", units.len() + 1),
                        file: file.clone(),
                        kind: "hunk",
                        label: h.header.clone(),
                        added,
                        removed,
                        preview: preview_of(&h.lines),
                    });
                    map.push((ci, Some(hi)));
                }
            }
            Change::Whole { file, label } => {
                // Vista previa solo de archivos nuevos y solo del comienzo (pueden ser enormes).
                let text = if matches!(*label, "archivo nuevo" | "archivo nuevo sin seguimiento") {
                    use std::io::Read;
                    let mut buf = Vec::new();
                    std::fs::File::open(Path::new(path).join(file)).ok().and_then(|f| f.take(64 * 1024).read_to_end(&mut buf).ok());
                    String::from_utf8(buf).ok().filter(|t| !t.contains('\0'))
                } else {
                    None
                };
                let (added, preview) = match (&text, *label) {
                    (Some(t), "archivo nuevo" | "archivo nuevo sin seguimiento") => {
                        let lines: Vec<Line> = t.lines().map(|l| Line { kind: b'+', text: l.to_string(), nl: true }).collect();
                        (lines.len() as u32, preview_of(&lines))
                    }
                    _ => (0, String::new()),
                };
                units.push(Unit { id: format!("u{}", units.len() + 1), file: file.clone(), kind: "file", label: label.to_string(), added, removed: 0, preview });
                map.push((ci, None));
            }
            Change::Delete { file } => {
                let label = if std::fs::symlink_metadata(Path::new(path).join(file)).is_ok() { "dejar de seguir (sigue en disco)" } else { "archivo borrado" };
                units.push(Unit { id: format!("u{}", units.len() + 1), file: file.clone(), kind: "file", label: label.into(), added: 0, removed: 0, preview: String::new() });
                map.push((ci, None));
            }
        }
    }
    // Ids estables (por contenido): si los cambios se recargan, un id viejo no puede
    // apuntar a otro hunk.
    let mut seen_ids = HashSet::new();
    for (i, u) in units.iter_mut().enumerate() {
        let (ci, hi) = map[i];
        let body = match (&changes[ci], hi) {
            (Change::Text { hunks, .. }, Some(h)) => hunks[h].lines.iter().map(|l| format!("{}{}", l.kind as char, l.text)).collect::<Vec<_>>().join("\n"),
            _ => String::new(),
        };
        let base = format!("u{}", &fingerprint(&[&u.file, &u.label, &body])[..10]);
        let mut id = base.clone();
        let mut n = 2;
        while !seen_ids.insert(id.clone()) {
            id = format!("{base}-{n}");
            n += 1;
        }
        u.id = id;
    }
    let joined = diffs.join("\n");
    let fp = fingerprint(&[&head, &raws, &nums, &untracked, &joined]);
    Ok(Gathered { changes, modes, filemode, map, out: Units { fingerprint: fp, units, excluded } })
}

/// Hash del archivo como lo guardaría `git add` (filtros según su ruta). `write`: lo guarda.
async fn worktree_entry_hash(path: &str, file: &str, write: bool) -> Result<String> {
    let mut args = vec!["hash-object"];
    if write {
        args.push("-w");
    }
    args.extend(["--", file]);
    raw_str(path, &args, &[], None).await
}

/// Unidades de cambio numeradas de los cambios sin commitear.
pub async fn units(path: &str) -> Result<Units> {
    Ok(gather(path).await?.out)
}

/// Texto para la IA: las unidades con su contenido, truncado a `max` bytes.
pub fn plan_input(u: &Units, max: usize) -> String {
    let mut s = String::from("Unidades de cambio:\n\n");
    let mut cut = 0;
    for x in &u.units {
        let block = format!("[{}] {} — {} (+{} −{})\n{}\n", x.id, x.file, x.label, x.added, x.removed, x.preview);
        if s.len() + block.len() > max {
            // Sin contenido, pero la IA sabe que existe y de qué archivo es.
            s.push_str(&format!("[{}] {} — {} (+{} −{}) [contenido omitido por tamaño]\n", x.id, x.file, x.label, x.added, x.removed));
            cut += 1;
        } else {
            s.push_str(&block);
        }
    }
    if cut > 0 {
        s.push_str(&format!("\n[{cut} unidades sin contenido por tamaño]\n"));
    }
    s
}

/// Valida el plan de la IA: ids conocidos, cada unidad una sola vez, commits no vacíos.
pub fn parse_plan(v: &serde_json::Value, u: &Units) -> Vec<Group> {
    let known: HashSet<&str> = u.units.iter().map(|x| x.id.as_str()).collect();
    let mut used = HashSet::new();
    let mut out = Vec::new();
    for c in v["commits"].as_array().into_iter().flatten() {
        let message = c["message"].as_str().unwrap_or("").trim().to_string();
        let units: Vec<String> = c["units"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|x| x.as_str().map(|s| s.trim().trim_matches(|c| c == '[' || c == ']').to_string()))
            .filter(|id| known.contains(id.as_str()) && used.insert(id.clone()))
            .collect();
        if units.is_empty() {
            continue;
        }
        out.push(Group { message: if message.is_empty() { "chore: cambios".into() } else { message }, units });
    }
    out
}

struct TmpIndex(PathBuf);
impl Drop for TmpIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("lock"));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub commits: usize,
    pub tip: String,
    pub backup: String,
    /// Unidades que quedaron sin commitear.
    pub left: usize,
}

/// Crea los commits del plan. `fingerprint` debe coincidir con los cambios actuales.
pub async fn apply(path: &str, fp: &str, groups: &[Group]) -> Result<Applied> {
    runner::with_lock(path, Box::pin(apply_locked(path, fp, groups))).await
}

async fn apply_locked(path: &str, fp: &str, groups: &[Group]) -> Result<Applied> {
    let g = gather(path).await?;
    if g.out.fingerprint != fp {
        bail!("los cambios cambiaron desde que se armó el plan: vuelve a generarlo");
    }
    let index_of: HashMap<&str, usize> = g.out.units.iter().enumerate().map(|(i, u)| (u.id.as_str(), i)).collect();
    let mut seen = HashSet::new();
    let mut plan: Vec<(String, Vec<usize>)> = Vec::new();
    for gr in groups {
        let cleaned = super::work::strip_ai_coauthors(&gr.message);
        let msg = cleaned.trim();
        if gr.units.is_empty() {
            continue;
        }
        if msg.is_empty() {
            bail!("hay un commit sin mensaje");
        }
        let mut ids = Vec::new();
        for id in &gr.units {
            let i = *index_of.get(id.as_str()).ok_or_else(|| anyhow!("unidad desconocida: {id}"))?;
            if !seen.insert(i) {
                bail!("la unidad {id} está en más de un commit");
            }
            ids.push(i);
        }
        plan.push((msg.to_string(), ids));
    }
    if plan.is_empty() {
        bail!("el plan no tiene commits");
    }
    let head = read(path, &["rev-parse", "HEAD"]).await?.trim().to_string();
    let sign = read(path, &["config", "--bool", "commit.gpgsign"]).await.map(|s| s.trim() == "true").unwrap_or(false);

    let tmp = TmpIndex(std::env::temp_dir().join(format!("kerbero-compose-{}-{}.idx", std::process::id(), crate::now_nanos())));
    let env = [("GIT_INDEX_FILE", tmp.0.as_path())];
    raw(path, &["read-tree", "HEAD"], &env, None).await?;
    // Hunks elegidos hasta ahora por archivo de texto.
    let mut chosen: HashMap<usize, HashSet<usize>> = HashMap::new();
    let mut parent = head.clone();
    let mut msg_file = tmp.0.clone();
    msg_file.set_extension("msg");
    for (msg, ids) in &plan {
        let mut touched: Vec<usize> = Vec::new();
        for &u in ids {
            let (ci, hi) = g.map[u];
            if let Some(hi) = hi {
                chosen.entry(ci).or_default().insert(hi);
            }
            if !touched.contains(&ci) {
                touched.push(ci);
            }
        }
        for ci in touched {
            match &g.changes[ci] {
                Change::Text { file, mode, old, hunks } => {
                    let content = build(old, hunks, chosen.get(&ci).unwrap_or(&HashSet::new()));
                    let sha = raw_str(path, &["hash-object", "-w", "--no-filters", "--stdin"], &[], Some(content.as_bytes())).await?;
                    raw(path, &["update-index", "--add", "--cacheinfo", &format!("{mode},{sha},{file}")], &env, None).await?;
                }
                Change::Whole { file, .. } => {
                    let (mode, sha) = worktree_entry(path, file, g.modes.get(file).map(String::as_str), g.filemode).await?;
                    raw(path, &["update-index", "--add", "--cacheinfo", &format!("{mode},{sha},{file}")], &env, None).await?;
                }
                Change::Delete { file } => {
                    raw(path, &["update-index", "--force-remove", "--", file], &env, None).await?;
                }
            }
        }
        let tree = raw_str(path, &["write-tree"], &env, None).await?;
        std::fs::write(&msg_file, format!("{}\n", msg.trim_end()))?;
        let mf = msg_file.to_string_lossy().into_owned();
        let mut args = vec!["commit-tree", tree.as_str(), "-p", parent.as_str(), "-F", mf.as_str()];
        if sign {
            args.push("-S");
        }
        let res = raw_str(path, &args, &[], None).await;
        let _ = std::fs::remove_file(&msg_file);
        parent = res.context("no se pudo crear el commit")?;
    }
    // Copia de seguridad del estado anterior (cambios incluidos) antes de mover la rama.
    let stamp = crate::now();
    let snap = refs::snapshot_commit(path, "kerbero: antes del Commit Composer").await.ok().flatten().unwrap_or_else(|| head.clone());
    let backup = format!("refs/kerbero/backup/compose-{stamp}");
    raw(path, &["update-ref", &backup, &snap], &[], None).await?;
    raw(path, &["update-ref", "-m", "kerbero: Commit Composer", "HEAD", &parent, &head], &[], None)
        .await
        .map_err(|e| anyhow!("la rama cambió mientras se armaban los commits; no se movió nada: {e:#}"))?;
    // El índice pasa a ser el del último commit: lo que no entró queda como cambio sin preparar.
    raw(path, &["reset", "-q", "--mixed"], &[], None).await?;
    // Un «dejar de seguir» que no entró en ningún commit: el reset lo volvió a seguir.
    for (u, (ci, _)) in g.map.iter().enumerate() {
        if let (false, Change::Delete { file }) = (seen.contains(&u), &g.changes[*ci]) {
            if std::fs::symlink_metadata(Path::new(path).join(file)).is_ok() {
                raw(path, &["update-index", "--force-remove", "--", file], &[], None).await?;
            }
        }
    }
    Ok(Applied { commits: plan.len(), tip: parent, backup, left: g.out.units.len() - seen.len() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_any_subset_of_hunks() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n";
        let diff = "@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -11,2 +11,3 @@\n k\n-l\n+L\n+M\n";
        let h = parse_hunks(diff);
        assert_eq!(h.len(), 2);
        let s = |v: &[usize]| v.iter().copied().collect::<HashSet<_>>();
        assert_eq!(build(old, &h, &s(&[])), old);
        assert_eq!(build(old, &h, &s(&[0])), "A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n");
        assert_eq!(build(old, &h, &s(&[1])), "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nL\nM\n");
        assert_eq!(build(old, &h, &s(&[0, 1])), "A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nL\nM\n");
    }

    #[test]
    fn handles_missing_final_newline_and_pure_insertions() {
        let old = "x\ny";
        let diff = "@@ -0,0 +1 @@\n+top\n@@ -2 +3 @@\n-y\n\\ No newline at end of file\n+y2\n\\ No newline at end of file\n";
        let h = parse_hunks(diff);
        let s = |v: &[usize]| v.iter().copied().collect::<HashSet<_>>();
        assert_eq!(build(old, &h, &s(&[0])), "top\nx\ny");
        assert_eq!(build(old, &h, &s(&[1])), "x\ny2");
        assert_eq!(build(old, &h, &s(&[0, 1])), "top\nx\ny2");
    }
}
