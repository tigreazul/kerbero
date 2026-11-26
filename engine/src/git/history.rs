//! Historial: log con filtros, detalle de commit, diffs entre revisiones, revert/reset,
//! árbol en un commit, blame, historial de archivo y de líneas, reflog y parches.

use super::runner::{self, lock, Kind};
use super::{read, status, with_literal, write};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

// ── Validación ─────────────────────────────────────────────────────────

/// Revisión que viene de la UI: sha, rama, tag, HEAD~n, stash@{n}… nunca una opción ni un rango raro.
pub(crate) fn check_rev(rev: &str) -> Result<()> {
    // Nombres de ref admiten Unicode, '+', '#', ','…; se rechaza lo que git no permite en
    // una ref o lo que cambiaría el significado (opciones, rangos, comodines, rutas `rev:path`).
    let ok = !rev.is_empty()
        && rev.len() <= 250
        && !rev.starts_with('-')
        && !rev.contains("..")
        && !rev.chars().any(|c| c.is_control() || c.is_whitespace() || ":?*[\\".contains(c));
    if !ok {
        bail!("revisión inválida: {rev}");
    }
    Ok(())
}

/// Resuelve una revisión a un sha de commit (falla si no existe).
pub async fn resolve(path: &str, rev: &str) -> Result<String> {
    check_rev(rev)?;
    let out = read(path, &["rev-parse", "--verify", "-q", "--end-of-options", &format!("{rev}^{{commit}}")])
        .await
        .map_err(|_| anyhow!("no existe la revisión {rev}"))?;
    Ok(out.trim().to_string())
}

fn check_file(f: &str) -> Result<()> {
    if f.is_empty() || f.contains('\0') || f.starts_with('/') || f.split('/').any(|s| s == "..") {
        bail!("ruta inválida: {f}");
    }
    Ok(())
}

// ── Log ────────────────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub hash: String,
    pub short: String,
    pub parents: Vec<String>,
    /// Refs que apuntan aquí, tal cual las da git (`HEAD -> main, origin/main, tag: v1`).
    pub refs: Vec<String>,
    pub author: String,
    pub email: String,
    pub at: i64,
    /// Firma: G buena, B mala, U desconocida, X/Y caducada, R revocada, E sin poder verificar, N sin firma.
    pub sig: String,
    pub subject: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LogQuery {
    pub skip: i64,
    pub limit: i64,
    /// Todas las refs (ramas, remotas, tags) en lugar de solo HEAD.
    pub all: bool,
    pub first_parent: bool,
    /// Busca en el mensaje (case-insensitive).
    pub grep: Option<String>,
    pub author: Option<String>,
    /// Pickaxe: commits que agregan o quitan este texto (-S).
    pub text: Option<String>,
    /// Solo commits que tocan esta ruta.
    pub file: Option<String>,
    /// Sigue renombres de `file`.
    pub follow: bool,
    /// Revisión de partida (por defecto HEAD).
    pub rev: Option<String>,
}

/// Sin %G?: verificar la firma de cada commit de una página (cientos) es lento con gpg/ssh;
/// la firma se verifica solo en el detalle (`show`). Registros separados por NUL (`-z`), que
/// no puede aparecer en un mensaje; el asunto va último para tolerar \x1f dentro.
pub(crate) const LOG_FMT: &str = "--format=%H%x1f%h%x1f%P%x1f%D%x1f%aN%x1f%aE%x1f%ct%x1f%x1f%s";

pub(crate) fn parse_log(out: &str) -> Vec<LogEntry> {
    out.split('\0')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim_start_matches('\n').splitn(9, '\x1f').collect();
            (f.len() == 9).then(|| LogEntry {
                hash: f[0].into(),
                short: f[1].into(),
                parents: f[2].split_whitespace().map(str::to_string).collect(),
                refs: f[3].split(", ").filter(|s| !s.is_empty()).map(str::to_string).collect(),
                author: f[4].into(),
                email: f[5].into(),
                at: f[6].parse().unwrap_or(0),
                sig: f[7].into(),
                subject: f[8].trim_end().into(),
            })
        })
        .collect()
}

pub async fn log(path: &str, q: &LogQuery) -> Result<Vec<LogEntry>> {
    let mut args: Vec<String> = vec!["log".into(), "-z".into(), LOG_FMT.into(), "--no-color".into()];
    args.push(format!("--skip={}", q.skip.max(0)));
    args.push(format!("-n{}", q.limit.clamp(1, 1000)));
    if q.first_parent {
        args.push("--first-parent".into());
    }
    let text = |s: &Option<String>| s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // Texto tal cual (no expresiones regulares), sin distinguir mayúsculas.
    let (grep, author) = (text(&q.grep), text(&q.author));
    if grep.is_some() || author.is_some() {
        args.extend(["-i".into(), "--fixed-strings".into()]);
    }
    if let Some(g) = grep {
        args.push(format!("--grep={g}"));
    }
    if let Some(a) = author {
        args.push(format!("--author={a}"));
    }
    if let Some(t) = text(&q.text) {
        args.push(format!("-S{t}"));
    }
    if q.all {
        args.push("--all".into());
    } else if let Some(r) = text(&q.rev) {
        check_rev(&r)?;
        args.push("--end-of-options".into());
        args.push(r);
    }
    if let Some(f) = text(&q.file) {
        check_file(&f)?;
        if q.follow {
            args.push("--follow".into());
        }
        args.push("--".into());
        args.push(format!(":(literal){f}"));
    }
    match runner::exec(Some(path), &args, Kind::Read).await {
        Ok(o) => Ok(parse_log(&o.stdout)),
        // Repo sin commits: historial vacío.
        Err(_) if status(path).await.map(|s| !s.has_commits).unwrap_or(false) => Ok(vec![]),
        Err(e) => Err(e),
    }
}

// ── Detalle de commit ──────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    pub orig_path: Option<String>,
    /// A agregado, M modificado, D eliminado, R renombrado, C copiado, T cambio de tipo.
    pub status: String,
    pub add: Option<i64>,
    pub del: Option<i64>,
    pub binary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub hash: String,
    pub parents: Vec<String>,
    pub refs: Vec<String>,
    pub author: String,
    pub email: String,
    pub at: i64,
    pub committer: String,
    pub committed_at: i64,
    pub subject: String,
    pub body: String,
    pub sig: String,
    /// Quién firmó, si se pudo verificar.
    pub signer: Option<String>,
    pub files: Vec<ChangedFile>,
    /// Había más de MAX_FILES archivos: la lista está recortada.
    pub truncated: bool,
    /// Ramas locales y remotas que contienen el commit.
    pub branches: Vec<String>,
    pub tags: Vec<String>,
}

/// Tope de archivos por commit en el detalle (commits que suben vendor/ o node_modules).
pub const MAX_FILES: usize = 5000;

/// Archivos cambiados entre dos revisiones (`a` vacío = árbol vacío, para el primer commit).
pub async fn changed_files(path: &str, a: Option<&str>, b: &str) -> Result<Vec<ChangedFile>> {
    let base = match a {
        Some(a) => a.to_string(),
        None => read(path, &["hash-object", "-t", "tree", "/dev/null"]).await?.trim().to_string(),
    };
    let ns = read(path, &["diff", "-z", "--no-color", "-M", "--name-status", &base, b]).await?;
    let nums = read(path, &["diff", "-z", "--no-color", "-M", "--numstat", &base, b]).await?;
    let mut files = Vec::new();
    let mut it = ns.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = it.next() {
        let code = st.chars().next().unwrap_or('M').to_string();
        if code == "R" || code == "C" {
            let orig = it.next().unwrap_or("").to_string();
            let p = it.next().unwrap_or("").to_string();
            files.push(ChangedFile { path: p, orig_path: Some(orig), status: code, add: None, del: None, binary: false });
        } else if let Some(p) = it.next() {
            files.push(ChangedFile { path: p.into(), orig_path: None, status: code, add: None, del: None, binary: false });
        }
    }
    // numstat -z: "add\tdel\tpath\0" o, con renombre, "add\tdel\t\0orig\0path\0".
    let index: std::collections::HashMap<String, usize> = files.iter().enumerate().map(|(i, f)| (f.path.clone(), i)).collect();
    let mut it = nums.split('\0');
    while let Some(rec) = it.next() {
        let f: Vec<&str> = rec.splitn(3, '\t').collect();
        if f.len() < 3 {
            continue;
        }
        let name = if f[2].is_empty() {
            it.next();
            it.next().unwrap_or("").to_string()
        } else {
            f[2].to_string()
        };
        if let Some(c) = index.get(&name).map(|&i| &mut files[i]) {
            c.add = f[0].parse().ok();
            c.del = f[1].parse().ok();
            c.binary = f[0] == "-";
        }
    }
    Ok(files)
}

pub async fn show(path: &str, rev: &str) -> Result<CommitDetail> {
    let sha = resolve(path, rev).await?;
    // El mensaje completo (%B) va último: puede contener cualquier carácter.
    let fmt = "--format=%H%x1f%P%x1f%D%x1f%aN%x1f%aE%x1f%at%x1f%cN%x1f%ct%x1f%G?%x1f%GS%x1f%B";
    let out = read(path, &["show", "-s", "--no-color", fmt, &sha]).await?;
    let f: Vec<&str> = out.splitn(11, '\x1f').collect();
    if f.len() < 11 {
        bail!("no se pudo leer el commit {sha}");
    }
    let msg = f[10].trim_end();
    let (subject, body) = msg.split_once('\n').unwrap_or((msg, ""));
    let parents: Vec<String> = f[1].split_whitespace().map(str::to_string).collect();
    // Contra el primer padre (en un merge, lo que entró por la otra rama).
    let files = changed_files(path, parents.first().map(String::as_str), &sha).await?;
    // `branch --contains` lista también "(HEAD detached at …)": no es una rama.
    let list = |out: Result<String>| -> Vec<String> {
        out.unwrap_or_default().lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty() && !l.starts_with('(')).take(50).collect()
    };
    let bargs = ["branch", "-a", "--format=%(refname:short)", "--contains", &sha];
    let targs = ["tag", "--contains", &sha];
    let (branches, tags) = tokio::join!(read(path, &bargs), read(path, &targs));
    Ok(CommitDetail {
        hash: f[0].into(),
        parents,
        refs: f[2].split(", ").filter(|s| !s.is_empty()).map(str::to_string).collect(),
        author: f[3].into(),
        email: f[4].into(),
        at: f[5].parse().unwrap_or(0),
        committer: f[6].into(),
        committed_at: f[7].parse().unwrap_or(0),
        sig: f[8].into(),
        signer: Some(f[9].trim().to_string()).filter(|s| !s.is_empty()),
        subject: subject.trim().into(),
        body: body.trim().into(),
        truncated: files.len() > MAX_FILES,
        files: files.into_iter().take(MAX_FILES).collect(),
        branches: list(branches),
        tags: list(tags),
    })
}

// ── Diff entre revisiones ──────────────────────────────────────────────

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DiffQuery {
    /// Revisión base. Vacía con `b` = padre de `b` (diff de un commit).
    pub a: Option<String>,
    /// Revisión destino. Vacía = árbol de trabajo (o el índice con `staged`).
    pub b: Option<String>,
    /// Sin revisiones: lo preparado (true) o lo no preparado (false).
    pub staged: bool,
    pub files: Vec<String>,
    /// Ignorar cambios de espacios (-w).
    pub ignore_ws: bool,
    /// Líneas de contexto (por defecto 3).
    pub context: Option<u32>,
}

/// Diff en formato unificado (la UI lo estructura). Se trunca a `max` bytes.
pub async fn diff_text(path: &str, q: &DiffQuery, max: usize) -> Result<String> {
    // Prefijos fijos: con diff.noprefix o mnemonicPrefix del usuario la UI leería mal las rutas
    // y el parche armado con ellas apuntaría a otro archivo.
    let mut args: Vec<String> = vec![
        "diff".into(),
        "--no-color".into(),
        "--no-ext-diff".into(),
        "--src-prefix=a/".into(),
        "--dst-prefix=b/".into(),
        "-M".into(),
    ];
    args.push(format!("-U{}", q.context.unwrap_or(3).min(200)));
    if q.ignore_ws {
        args.push("-w".into());
    }
    let opt = |s: &Option<String>| s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    match (opt(&q.a), opt(&q.b)) {
        (Some(a), Some(b)) => {
            args.push(resolve(path, &a).await?);
            args.push(resolve(path, &b).await?);
        }
        (None, Some(b)) => {
            let sha = resolve(path, &b).await?;
            match read(path, &["rev-parse", "-q", "--verify", &format!("{sha}^1")]).await {
                Ok(parent) => args.push(parent.trim().into()),
                Err(_) => args.push(read(path, &["hash-object", "-t", "tree", "/dev/null"]).await?.trim().into()),
            }
            args.push(sha);
        }
        (Some(a), None) => {
            if q.staged {
                args.push("--cached".into());
            }
            args.push(resolve(path, &a).await?);
        }
        (None, None) => {
            if q.staged {
                args.push("--cached".into());
            }
        }
    }
    args.push("--".into());
    for f in &q.files {
        check_file(f)?;
        args.push(format!(":(literal){f}"));
    }
    let mut out = runner::exec(Some(path), &args, Kind::Read).await?.stdout;
    if out.len() > max {
        let mut cut = max;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("\n\\ (diff truncado)\n");
    }
    Ok(out)
}

/// Archivos que cambian entre dos revisiones (o entre una revisión y el árbol de trabajo).
pub async fn compare(path: &str, a: &str, b: Option<&str>) -> Result<Vec<ChangedFile>> {
    let a = resolve(path, a).await?;
    match b.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => changed_files(path, Some(&a), &resolve(path, b).await?).await,
        None => {
            // Contra el árbol de trabajo: diff <rev> (sin segunda revisión).
            let ns = read(path, &["diff", "-z", "--no-color", "-M", "--name-status", &a]).await?;
            let mut files = Vec::new();
            let mut it = ns.split('\0').filter(|s| !s.is_empty());
            while let Some(st) = it.next() {
                let code = st.chars().next().unwrap_or('M').to_string();
                let (orig, p) = if code == "R" || code == "C" {
                    (it.next().map(str::to_string), it.next().unwrap_or("").to_string())
                } else {
                    (None, it.next().unwrap_or("").to_string())
                };
                files.push(ChangedFile { path: p, orig_path: orig, status: code, add: None, del: None, binary: false });
            }
            Ok(files)
        }
    }
}

// ── Deshacer: revert y reset ───────────────────────────────────────────

/// Crea un commit que deshace `rev`. En un merge se revierte respecto al primer padre.
pub async fn revert(path: &str, rev: &str) -> Result<String> {
    let sha = resolve(path, rev).await?;
    let _g = lock(path).await;
    let st = status(path).await?;
    if st.op_state.is_some() {
        bail!("termina primero la operación en curso");
    }
    let parents = read(path, &["rev-list", "--parents", "-n", "1", &sha]).await?;
    let is_merge = parents.split_whitespace().count() > 2;
    let mut args = vec!["revert", "--no-edit"];
    if is_merge {
        args.extend(["-m", "1"]);
    }
    args.push(&sha);
    write(path, &args).await
}

/// Mueve la rama actual a `rev`. Antes guarda el HEAD en `refs/kerbero/backup/<fecha>` para poder
/// volver. `hard` descarta además los cambios sin commitear (el host confirma antes).
pub async fn reset(path: &str, rev: &str, mode: &str) -> Result<String> {
    let flag = match mode {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        _ => bail!("modo de reset desconocido: {mode}"),
    };
    let sha = resolve(path, rev).await?;
    let _g = lock(path).await;
    let st = status(path).await?;
    if st.op_state.is_some() {
        bail!("termina primero la operación en curso");
    }
    let backup = format!("refs/kerbero/backup/{}", crate::now());
    write(path, &["update-ref", "-m", "kerbero: respaldo antes de reset", &backup, "HEAD"]).await?;
    write(path, &["reset", flag, &sha]).await?;
    Ok(backup)
}

/// Respaldos que creó Kerbero antes de un reset (más nuevo primero).
pub async fn backups(path: &str) -> Vec<(String, String)> {
    read(path, &["for-each-ref", "--sort=-refname", "--format=%(refname)%09%(objectname:short)", "refs/kerbero/backup/"])
        .await
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once('\t').map(|(a, b)| (a.to_string(), b.to_string())))
        .collect()
}

// ── Árbol y archivos en una revisión ───────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    /// blob, tree o commit (submódulo).
    pub kind: String,
    pub size: Option<u64>,
}

pub async fn tree(path: &str, rev: &str, dir: &str) -> Result<Vec<TreeEntry>> {
    let sha = resolve(path, rev).await?;
    let dir = dir.trim_matches('/');
    if !dir.is_empty() {
        check_file(dir)?;
    }
    let treeish = if dir.is_empty() { sha } else { format!("{sha}:{dir}") };
    let out = read(path, &["ls-tree", "-z", "--long", &treeish]).await?;
    let mut list: Vec<TreeEntry> = out
        .split('\0')
        .filter_map(|l| {
            // "<modo> <tipo> <sha> <tamaño>\t<nombre>"
            let (meta, name) = l.split_once('\t')?;
            let m: Vec<&str> = meta.split_whitespace().collect();
            (m.len() == 4).then(|| TreeEntry {
                path: if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") },
                name: name.into(),
                kind: m[1].into(),
                size: m[3].parse().ok(),
            })
        })
        .collect();
    list.sort_by(|a, b| (a.kind != "tree").cmp(&(b.kind != "tree")).then(a.name.cmp(&b.name)));
    Ok(list)
}

/// Contenido de un archivo en una revisión, como bytes.
pub async fn blob(path: &str, rev: &str, file: &str) -> Result<Vec<u8>> {
    let sha = resolve(path, rev).await?;
    check_file(file)?;
    let out = tokio::process::Command::new(runner::git_program())
        .arg("-C")
        .arg(path)
        .args(["--no-optional-locks", "cat-file", "blob", &format!("{sha}:{file}")])
        .stdin(std::process::Stdio::null())
        .output()
        .await?;
    if !out.status.success() {
        bail!("{file} no existe en {}", &sha[..7.min(sha.len())]);
    }
    Ok(out.stdout)
}

/// Texto de un archivo en una revisión (hasta 1 MB; los binarios se rechazan).
pub async fn blob_text(path: &str, rev: &str, file: &str) -> Result<String> {
    let bytes = blob(path, rev, file).await?;
    if bytes.len() > super::BIG_FILE as usize {
        bail!("el archivo pesa {} KB: ábrelo o guárdalo en lugar de verlo aquí", bytes.len() / 1024);
    }
    if bytes.iter().take(8000).any(|&b| b == 0) {
        bail!("archivo binario");
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Guarda una versión de un archivo en `dest` (ruta elegida por el usuario en un diálogo).
pub async fn save_blob(path: &str, rev: &str, file: &str, dest: &str) -> Result<()> {
    if !Path::new(dest).is_absolute() {
        bail!("ruta de destino inválida");
    }
    let bytes = blob(path, rev, file).await?;
    std::fs::write(dest, bytes).map_err(|e| anyhow!("no se pudo guardar {dest}: {e}"))
}

/// Restaura archivos tal como estaban en `rev` (índice y árbol de trabajo). Destructivo.
pub async fn restore_files(path: &str, rev: &str, files: &[String]) -> Result<String> {
    let sha = resolve(path, rev).await?;
    if files.is_empty() {
        bail!("elige al menos un archivo");
    }
    for f in files {
        check_file(f)?;
    }
    let _g = lock(path).await;
    let src = format!("--source={sha}");
    write(path, &with_literal(&["restore", &src, "--staged", "--worktree", "--"], files)).await
}

// ── Blame, historial de líneas y reflog ────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub line: u32,
    pub hash: String,
    pub author: String,
    pub at: i64,
    pub summary: String,
    pub text: String,
}

pub async fn blame(path: &str, rev: Option<&str>, file: &str) -> Result<Vec<BlameLine>> {
    check_file(file)?;
    let mut args: Vec<String> = vec!["blame".into(), "--porcelain".into(), "-w".into(), "-M".into()];
    if let Some(r) = rev.filter(|r| !r.is_empty()) {
        args.push(resolve(path, r).await?);
    }
    args.extend(["--".into(), file.into()]);
    let out = runner::exec(Some(path), &args, Kind::Read).await?.stdout;
    let mut meta: std::collections::HashMap<String, (String, i64, String)> = Default::default();
    let mut lines = Vec::new();
    let mut it = out.lines();
    while let Some(h) = it.next() {
        // "<sha> <orig> <final> [<n>]"
        let parts: Vec<&str> = h.split(' ').collect();
        if parts.len() < 3 || parts[0].len() < 40 {
            continue;
        }
        let sha = parts[0].to_string();
        let line: u32 = parts[2].parse().unwrap_or(0);
        let (mut author, mut at, mut summary) = meta.get(&sha).cloned().unwrap_or_default();
        for l in it.by_ref() {
            if let Some(t) = l.strip_prefix('\t') {
                meta.insert(sha.clone(), (author.clone(), at, summary.clone()));
                lines.push(BlameLine { line, hash: sha.clone(), author: author.clone(), at, summary: summary.clone(), text: t.into() });
                break;
            }
            if let Some(v) = l.strip_prefix("author ") {
                author = v.into();
            } else if let Some(v) = l.strip_prefix("author-time ") {
                at = v.parse().unwrap_or(0);
            } else if let Some(v) = l.strip_prefix("summary ") {
                summary = v.into();
            }
        }
    }
    Ok(lines)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineHistory {
    pub commit: LogEntry,
    /// Parte del diff de ese commit que toca el rango.
    pub patch: String,
}

/// Commits que tocaron las líneas `start..=end` de `file` (git log -L).
pub async fn line_history(path: &str, file: &str, start: u32, end: u32) -> Result<Vec<LineHistory>> {
    check_file(file)?;
    if start == 0 || end < start {
        bail!("rango de líneas inválido");
    }
    let range = format!("-L{start},{end}:{file}");
    // Cada commit empieza con \x1e: primera línea = cabecera, resto = su parche.
    let fmt = "--format=%x1e%H%x1f%h%x1f%P%x1f%D%x1f%aN%x1f%aE%x1f%ct%x1f%x1f%s";
    let out = runner::exec(Some(path), &["log", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-n", "100", fmt, &range], Kind::Read)
        .await?
        .stdout;
    let res = out
        .split('\x1e')
        .filter(|c| !c.trim().is_empty())
        .filter_map(|chunk| {
            let (head, patch) = chunk.split_once('\n').unwrap_or((chunk, ""));
            let commit = parse_log(head).into_iter().next()?;
            Some(LineHistory { commit, patch: patch.trim_matches('\n').to_string() })
        })
        .collect();
    Ok(res)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub hash: String,
    pub selector: String,
    pub action: String,
    pub at: i64,
}

pub async fn reflog(path: &str, limit: i64) -> Result<Vec<ReflogEntry>> {
    let n = format!("-n{}", limit.clamp(1, 500));
    let out = read(path, &["reflog", &n, "-z", "--format=%H%x1f%gd%x1f%gs"]).await.unwrap_or_default();
    // Fecha del movimiento (no la del commit): con --date=unix, %gd es HEAD@{<segundos>}.
    let dates = read(path, &["reflog", &n, "-z", "--date=unix", "--format=%gd"]).await.unwrap_or_default();
    let dates: Vec<i64> = dates
        .split('\0')
        .map(|d| d.rsplit_once('{').and_then(|(_, t)| t.trim_end_matches('}').parse().ok()).unwrap_or(0))
        .collect();
    Ok(out
        .split('\0')
        .filter(|r| !r.is_empty())
        .enumerate()
        .filter_map(|(i, r)| {
            let f: Vec<&str> = r.trim_start_matches('\n').splitn(3, '\x1f').collect();
            (f.len() == 3).then(|| ReflogEntry {
                hash: f[0].into(),
                selector: f[1].into(),
                action: f[2].into(),
                at: dates.get(i).copied().unwrap_or(0),
            })
        })
        .collect())
}

/// Crea una rama que apunta a `rev` (p. ej. para rescatar un commit del reflog).
pub async fn branch_at(path: &str, name: &str, rev: &str) -> Result<String> {
    let sha = resolve(path, rev).await?;
    if name.starts_with('-') || read(path, &["check-ref-format", "--branch", name]).await.is_err() {
        bail!("nombre de rama inválido: {name}");
    }
    let _g = lock(path).await;
    write(path, &["branch", "--", name, &sha]).await
}

// ── Parches parciales (hunks y líneas) ─────────────────────────────────

/// Aplica un parche al índice (`cached`) o al árbol de trabajo, opcionalmente al revés.
/// La UI arma el parche con los hunks o líneas elegidos; --recount corrige las cabeceras.
pub async fn apply_patch(path: &str, patch: &str, cached: bool, reverse: bool) -> Result<String> {
    if patch.trim().is_empty() {
        bail!("el parche está vacío");
    }
    if patch.len() > 5_000_000 {
        bail!("el parche es demasiado grande");
    }
    // Solo rutas del repo: se revisan las cabeceras de archivo (antes del primer @@ de cada
    // archivo); las líneas de contenido pueden empezar por "--- " o "+++ " legítimamente.
    let mut in_header = false;
    for l in patch.lines() {
        if l.starts_with("diff --git ") {
            in_header = true;
            let rest = &l["diff --git ".len()..];
            if rest.split(' ').any(|p| p.split('/').any(|s| s == "..")) {
                bail!("el parche toca una ruta no admitida: {rest}");
            }
        } else if l.starts_with("@@") {
            in_header = false;
        } else if in_header && (l.starts_with("--- ") || l.starts_with("+++ ")) {
            let p = l[4..].trim_matches('"');
            if p != "/dev/null" && (p.split('/').any(|s| s == "..") || !(p.starts_with("a/") || p.starts_with("b/"))) {
                bail!("el parche toca una ruta no admitida: {p}");
            }
        }
    }
    if !patch.lines().any(|l| l.starts_with("diff --git ")) {
        bail!("el parche no tiene cabecera de archivo");
    }
    let _g = lock(path).await;
    let tmp = std::env::temp_dir().join(format!("kerbero-patch-{}-{}.diff", std::process::id(), crate::now_nanos()));
    std::fs::write(&tmp, patch)?;
    let mut args = vec!["apply", "--recount", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("-R");
    }
    let f = tmp.to_string_lossy().into_owned();
    args.push(&f);
    let res = write(path, &args).await;
    let _ = std::fs::remove_file(&tmp);
    res
}
