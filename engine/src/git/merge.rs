//! Merge, rebase (normal, --onto e interactivo), predicción y resolución de conflictos, bisect.

use super::history::resolve;
use super::runner::{self, lock, Kind, Opts};
use super::{read, status, with_literal, write};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

async fn ensure_clean_op(path: &str) -> Result<()> {
    if status(path).await?.op_state.is_some() {
        bail!("termina primero la operación en curso");
    }
    Ok(())
}

async fn backup(path: &str, why: &str) -> Result<String> {
    let r = format!("refs/kerbero/backup/{}-{}", crate::now(), crate::now_nanos() % 1000);
    write(path, &["update-ref", "-m", &format!("kerbero: respaldo antes de {why}"), &r, "HEAD"]).await?;
    Ok(r)
}

// ── Merge y rebase ─────────────────────────────────────────────────────

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct MergeOpts {
    /// `ff` (avanza si se puede, si no crea merge), `no-ff` (siempre commit de merge),
    /// `ff-only` (solo si es avance) o `squash` (aplica los cambios sin commitear el merge).
    pub mode: String,
    /// Deja el merge preparado sin crear el commit.
    pub no_commit: bool,
    pub message: Option<String>,
}

pub async fn merge(path: &str, rev: &str, o: &MergeOpts) -> Result<String> {
    let sha = resolve(path, rev).await?;
    let _g = lock(path).await;
    ensure_clean_op(path).await?;
    let mut args: Vec<String> = vec!["merge".into()];
    // --no-commit no detiene un avance rápido: para dejar el merge preparado hace falta --no-ff.
    if o.no_commit && o.mode == "ff-only" {
        bail!("«solo avance rápido» no deja nada preparado: elige otro modo o quita «no crear el commit»");
    }
    match o.mode.as_str() {
        "" | "ff" if o.no_commit => args.push("--no-ff".into()),
        "" | "ff" => args.push("--ff".into()),
        "no-ff" => args.push("--no-ff".into()),
        "ff-only" => args.push("--ff-only".into()),
        "squash" => args.push("--squash".into()),
        m => bail!("modo de merge desconocido: {m}"),
    }
    if o.no_commit && o.mode != "squash" {
        args.push("--no-commit".into());
    }
    match o.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => args.extend(["-m".into(), m.into()]),
        // Mensaje por defecto con el nombre legible (no el sha).
        None => args.extend(["-m".into(), format!("Merge {rev}")]),
    }
    args.push(sha);
    write(path, &args).await
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RebaseOpts {
    pub autostash: bool,
    /// Mueve también las ramas que apuntan a commits reescritos (ramas apiladas).
    pub update_refs: bool,
}

/// Rebase de la rama actual sobre `onto`. Antes guarda un respaldo de HEAD.
pub async fn rebase(path: &str, onto: &str, o: &RebaseOpts) -> Result<String> {
    let sha = resolve(path, onto).await?;
    let _g = lock(path).await;
    ensure_clean_op(path).await?;
    let b = backup(path, "rebase").await?;
    let mut args = vec!["rebase"];
    if o.autostash {
        args.push("--autostash");
    }
    if o.update_refs {
        args.push("--update-refs");
    }
    args.push(&sha);
    let out = write(path, &args).await?;
    Ok(format!("{out}\n(respaldo en {b})"))
}

/// Mueve los commits de la rama actual que van después de `upstream` encima de `newbase`.
pub async fn rebase_onto(path: &str, newbase: &str, upstream: &str) -> Result<String> {
    let nb = resolve(path, newbase).await?;
    let up = resolve(path, upstream).await?;
    let _g = lock(path).await;
    ensure_clean_op(path).await?;
    let b = backup(path, "rebase --onto").await?;
    let out = write(path, &["rebase", "--onto", &nb, &up]).await?;
    Ok(format!("{out}\n(respaldo en {b})"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prediction {
    /// Sin conflictos previstos.
    pub clean: bool,
    pub files: Vec<String>,
    /// El otro lado ya está contenido (no hay nada que fusionar).
    pub up_to_date: bool,
    /// Se puede avanzar sin commit de merge.
    pub fast_forward: bool,
}

/// Simula el merge de `other` en HEAD sin tocar nada (git merge-tree, git ≥ 2.38).
pub async fn predict(path: &str, other: &str) -> Result<Prediction> {
    let sha = resolve(path, other).await?;
    let head = read(path, &["rev-parse", "HEAD"]).await?.trim().to_string();
    let up_to_date = read(path, &["merge-base", "--is-ancestor", &sha, &head]).await.is_ok();
    let fast_forward = !up_to_date && read(path, &["merge-base", "--is-ancestor", &head, &sha]).await.is_ok();
    if up_to_date || fast_forward {
        return Ok(Prediction { clean: true, files: vec![], up_to_date, fast_forward });
    }
    // Sale con 0 si fusiona limpio y con 1 si hay conflictos (la salida trae el árbol y luego
    // los archivos en conflicto). Se lee directo: el runner trata el 1 como error.
    let raw = tokio::process::Command::new(runner::git_program())
        .arg("-C")
        .arg(path)
        .args(["--no-optional-locks", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", &head, &sha])
        .stdin(std::process::Stdio::null())
        .output()
        .await?;
    match raw.status.code() {
        Some(0) => return Ok(Prediction { clean: true, files: vec![], up_to_date, fast_forward: false }),
        Some(1) => {}
        _ => bail!("no se pudo simular el merge: {}", String::from_utf8_lossy(&raw.stderr).trim()),
    }
    let text = String::from_utf8_lossy(&raw.stdout);
    let mut files: Vec<String> = text.split('\0').skip(1).filter(|s| !s.is_empty()).map(str::to_string).collect();
    files.dedup();
    Ok(Prediction { clean: files.is_empty(), files, up_to_date, fast_forward: false })
}

// ── Conflictos ─────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    /// Par XY (UU, AA, DU, UD, AU, UA, DD).
    pub kind: String,
    /// Versión del ancestro común (:1), la tuya (:2) y la que entra (:3). None si no existe.
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    /// Contenido actual del archivo en disco (con marcadores), si existe.
    pub worktree: Option<String>,
    pub binary: bool,
    /// Es un submódulo (gitlink): solo se elige qué commit queda.
    pub submodule: bool,
    /// El texto no es UTF-8 válido (p. ej. Latin-1): editarlo aquí lo corrompería.
    pub lossy: bool,
    /// Qué es "tuyo" y qué "entra" según la operación (en un rebase se invierten).
    pub ours_label: String,
    pub theirs_label: String,
}

/// Etapas del índice de un archivo en conflicto: n → (modo, sha).
async fn stages(path: &str, file: &str) -> std::collections::HashMap<u8, (String, String)> {
    let out = read(path, &["ls-files", "-s", "-z", "--", &format!(":(literal){file}")]).await.unwrap_or_default();
    out.split('\0')
        .filter_map(|l| {
            // "<modo> <sha> <etapa>\t<ruta>"
            let (meta, _) = l.split_once('\t')?;
            let m: Vec<&str> = meta.split_whitespace().collect();
            if m.len() != 3 {
                return None;
            }
            Some((m[2].parse::<u8>().ok()?, (m[0].to_string(), m[1].to_string())))
        })
        .collect()
}

/// ¿Hay líneas de marcador de conflicto? (por línea, ignorando \r; vale para cualquier codificación)
pub fn has_markers(bytes: &[u8]) -> bool {
    bytes.split(|&b| b == b'\n').any(|l| {
        let l = l.strip_suffix(b"\r").unwrap_or(l);
        l.starts_with(b"<<<<<<< ") || l.starts_with(b">>>>>>> ") || l == b"======="
    })
}

async fn stage_text(path: &str, n: u8, file: &str) -> (Option<String>, bool) {
    let out = tokio::process::Command::new(runner::git_program())
        .arg("-C")
        .arg(path)
        .args(["--no-optional-locks", "cat-file", "blob", &format!(":{n}:{file}")])
        .stdin(std::process::Stdio::null())
        .output()
        .await;
    match out {
        Ok(o) if o.status.success() => {
            let bin = o.stdout.iter().take(8000).any(|&b| b == 0);
            (Some(String::from_utf8_lossy(&o.stdout).into_owned()), bin)
        }
        _ => (None, false),
    }
}

fn check_file(f: &str) -> Result<()> {
    if f.is_empty() || f.contains('\0') || f.starts_with('/') || f.split('/').any(|s| s == "..") {
        bail!("ruta inválida: {f}");
    }
    Ok(())
}

pub async fn conflict_file(path: &str, file: &str) -> Result<ConflictFile> {
    check_file(file)?;
    let st = status(path).await?;
    let fc = st.files.iter().find(|f| f.path == file && f.kind == "U").ok_or_else(|| anyhow!("{file} no está en conflicto"))?;
    let st_map = stages(path, file).await;
    let submodule = st_map.values().any(|(mode, _)| mode == "160000");
    let ((base, b1), (ours, b2), (theirs, b3)) = if submodule {
        // Un gitlink no tiene contenido: se muestra el commit al que apunta cada lado.
        let v = |n: u8| (st_map.get(&n).map(|(_, sha)| format!("submódulo en {sha}")), false);
        (v(1), v(2), v(3))
    } else {
        tokio::join!(stage_text(path, 1, file), stage_text(path, 2, file), stage_text(path, 3, file))
    };
    let disk = if submodule { None } else { std::fs::read(Path::new(path).join(file)).ok() };
    let b4 = disk.as_ref().is_some_and(|d| d.iter().take(8000).any(|&b| b == 0));
    let raw_ok = |n: u8| async move {
        tokio::process::Command::new(runner::git_program())
            .arg("-C")
            .arg(path)
            .args(["--no-optional-locks", "cat-file", "blob", &format!(":{n}:{file}")])
            .stdin(std::process::Stdio::null())
            .output()
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| std::str::from_utf8(&o.stdout).is_ok())
            .unwrap_or(true)
    };
    let lossy = !submodule
        && (disk.as_ref().is_some_and(|d| std::str::from_utf8(d).is_err()) || !raw_ok(2).await || !raw_ok(3).await || !raw_ok(1).await);
    let rebasing = st.op_state.as_deref() == Some("rebase");
    Ok(ConflictFile {
        path: file.into(),
        kind: fc.conflict.clone().unwrap_or_else(|| "UU".into()),
        base,
        ours,
        theirs,
        worktree: disk.map(|d| String::from_utf8_lossy(&d).into_owned()),
        binary: b1 || b2 || b3 || b4,
        submodule,
        lossy,
        // En un rebase, "ours" es la rama sobre la que se reaplica y "theirs" tu commit.
        ours_label: if rebasing { "la base (destino del rebase)".into() } else { "tu rama (actual)".into() },
        theirs_label: if rebasing { "tu commit (el que se reaplica)".into() } else { "lo que entra".into() },
    })
}

/// Resuelve un archivo en conflicto: `ours`, `theirs`, `content` (texto dado), `delete` o
/// `mark` (marca como resuelto el archivo tal como está en disco).
pub async fn resolve_conflict(path: &str, file: &str, how: &str, content: Option<&str>) -> Result<String> {
    check_file(file)?;
    let _g = lock(path).await;
    let st = status(path).await?;
    if !st.files.iter().any(|f| f.path == file && f.kind == "U") {
        bail!("{file} no está en conflicto");
    }
    let one = [file.to_string()];
    match how {
        "ours" | "theirs" => {
            let flag = if how == "ours" { "--ours" } else { "--theirs" };
            let n = if how == "ours" { 2 } else { 3 };
            let st_map = stages(path, file).await;
            match st_map.get(&n) {
                // Si ese lado lo borró, resolver con él es borrarlo.
                None => {
                    write(path, &with_literal(&["rm", "-q", "--"], &one)).await?;
                }
                // Submódulo: se fija el commit de ese lado en el índice.
                Some((mode, sha)) if mode == "160000" => {
                    write(path, &["update-index", "--cacheinfo", &format!("160000,{sha},{file}")]).await?;
                }
                Some(_) => {
                    write(path, &with_literal(&["checkout", flag, "--"], &one)).await?;
                    write(path, &with_literal(&["add", "--"], &one)).await?;
                }
            }
        }
        "content" => {
            let text = content.ok_or_else(|| anyhow!("falta el contenido resuelto"))?;
            if has_markers(text.as_bytes()) {
                bail!("el contenido todavía tiene marcadores de conflicto (<<<<<<<, ======= o >>>>>>>)");
            }
            let full = Path::new(path).join(file);
            if std::fs::symlink_metadata(&full).is_ok_and(|m| m.file_type().is_symlink()) {
                bail!("{file} es un enlace simbólico: resuélvelo fuera de la app");
            }
            if let Some(dir) = full.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(&full, text)?;
            write(path, &with_literal(&["add", "--"], &one)).await?;
        }
        "delete" => {
            write(path, &with_literal(&["rm", "-q", "--ignore-unmatch", "--"], &one)).await?;
        }
        "mark" => {
            let full = Path::new(path).join(file);
            // symlink_metadata: un enlace roto también "existe" (exists() seguiría el enlace).
            if let Ok(meta) = std::fs::symlink_metadata(&full) {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    let bytes = std::fs::read(&full).unwrap_or_default();
                    if has_markers(&bytes) {
                        bail!("{file} todavía tiene marcadores de conflicto (<<<<<<<, ======= o >>>>>>>)");
                    }
                }
                write(path, &with_literal(&["add", "--"], &one)).await?;
            } else {
                write(path, &with_literal(&["rm", "-q", "--ignore-unmatch", "--"], &one)).await?;
            }
        }
        _ => bail!("modo de resolución desconocido: {how}"),
    }
    Ok(String::new())
}

/// Archivos `.orig` sin seguimiento que dejan las herramientas de merge externas.
pub async fn orig_files(path: &str) -> Result<Vec<String>> {
    Ok(status(path).await?.files.into_iter().filter(|f| f.kind == "?" && f.path.ends_with(".orig")).map(|f| f.path).collect())
}

pub async fn clean_orig(path: &str) -> Result<usize> {
    let files = orig_files(path).await?;
    if files.is_empty() {
        return Ok(0);
    }
    let _g = lock(path).await;
    write(path, &with_literal(&["clean", "-f", "-q", "--"], &files)).await?;
    Ok(files.len())
}

// ── Rebase interactivo ─────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCommit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub message: String,
}

/// Commits que se pueden reordenar: de `base` (excluido) a HEAD, del más viejo al más nuevo.
pub async fn rebase_plan(path: &str, base: &str) -> Result<Vec<PlanCommit>> {
    let b = resolve(path, base).await?;
    if read(path, &["merge-base", "--is-ancestor", &b, "HEAD"]).await.is_err() {
        bail!("ese commit no está en la historia de la rama actual: usa un rebase normal para moverla");
    }
    let range = format!("{b}..HEAD");
    if !read(path, &["rev-list", "--merges", "-n", "1", &range]).await?.trim().is_empty() {
        bail!("hay merges en el rango: el rebase interactivo de aquí no los conserva");
    }
    let out = read(path, &["log", "--reverse", "-z", "--format=%H%x1f%h%x1f%s%x1f%B", &range]).await?;
    let list: Vec<PlanCommit> = out
        .split('\0')
        .filter(|r| !r.trim().is_empty())
        .filter_map(|r| {
            let f: Vec<&str> = r.trim_start_matches('\n').splitn(4, '\x1f').collect();
            (f.len() == 4).then(|| PlanCommit { hash: f[0].into(), short: f[1].into(), subject: f[2].into(), message: f[3].trim_end().into() })
        })
        .collect();
    if list.len() > 300 {
        bail!("demasiados commits ({}) para editar a mano", list.len());
    }
    Ok(list)
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    /// pick, reword, squash, fixup o drop.
    pub action: String,
    pub hash: String,
    /// Mensaje nuevo (reword, o el resultado de un squash).
    pub message: Option<String>,
}

/// Aplica un plan de rebase interactivo armado en la UI. Los commits deben ser exactamente los
/// de `base..HEAD`. Guarda antes un respaldo de HEAD.
pub async fn rebase_interactive(path: &str, base: &str, todo: &[TodoItem]) -> Result<String> {
    let plan = rebase_plan(path, base).await?;
    let b = resolve(path, base).await?;
    let mut want: Vec<&str> = plan.iter().map(|c| c.hash.as_str()).collect();
    let mut got: Vec<&str> = todo.iter().map(|t| t.hash.as_str()).collect();
    want.sort();
    got.sort();
    if want != got {
        bail!("el plan no coincide con los commits actuales: recarga la lista");
    }
    if let Some(first) = todo.iter().find(|t| t.action != "drop") {
        if first.action == "squash" || first.action == "fixup" {
            bail!("el primer commit que queda no puede ser squash ni fixup");
        }
    }
    let _g = lock(path).await;
    ensure_clean_op(path).await?;
    let tmp = std::env::temp_dir().join(format!("kerbero-rebase-{}-{}", std::process::id(), crate::now_nanos()));
    std::fs::create_dir_all(&tmp)?;
    let mut lines = Vec::new();
    for (i, t) in todo.iter().enumerate() {
        let action = match t.action.as_str() {
            "pick" | "reword" => "pick",
            "squash" => "squash",
            "fixup" => "fixup",
            "drop" => "drop",
            a => bail!("acción desconocida: {a}"),
        };
        lines.push(format!("{action} {}", t.hash));
        // Mensajes nuevos: con exec + commit --amend -F (archivo), sin pasar texto por el shell.
        let next_is_meld = todo[i + 1..].iter().find(|n| n.action != "drop").is_some_and(|n| n.action == "squash" || n.action == "fixup");
        let cleaned = t.message.as_deref().map(super::work::strip_ai_coauthors);
        let msg = cleaned.as_deref().map(str::trim).filter(|m| !m.is_empty());
        let wants_msg = t.action == "reword" || t.action == "squash";
        if let (true, Some(m)) = (wants_msg, msg) {
            if !next_is_meld {
                let f = tmp.join(format!("msg-{i}"));
                std::fs::write(&f, m)?;
                lines.push(format!("exec git commit --amend --allow-empty --no-verify -q -F '{}'", f.display()));
            }
        }
    }
    let todo_file = tmp.join("todo");
    std::fs::write(&todo_file, lines.join("\n") + "\n")?;
    let seq = format!("cp '{}'", todo_file.display());
    let backup_ref = backup(path, "rebase interactivo").await;
    let env = [("GIT_SEQUENCE_EDITOR", seq.as_str())];
    let opts = Opts { env: &env, ..Default::default() };
    let res = runner::exec_opts(Some(path), &["rebase", "-i", "--no-autosquash", &b], Kind::Write, opts).await;
    // Los mensajes se leen durante el rebase: si quedó parado (conflicto), se conservan.
    if status(path).await.map(|s| s.op_state.is_none()).unwrap_or(true) {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    let out = res?;
    Ok(format!("{}\n(respaldo en {})", runner::clean(&format!("{}\n{}", out.stdout, out.stderr)), backup_ref.unwrap_or_default()))
}

// ── Bisect ─────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BisectState {
    pub active: bool,
    /// Commit que toca probar ahora (HEAD durante el bisect).
    pub current: Option<String>,
    pub current_subject: Option<String>,
    /// Commits que quedan por probar (aprox., lo que informa git).
    pub remaining: Option<u32>,
    /// Commit culpable, cuando git ya lo encontró.
    pub culprit: Option<String>,
    pub log: Vec<String>,
}

fn parse_bisect(out: &str) -> (Option<u32>, Option<String>) {
    let mut remaining = None;
    let mut culprit = None;
    for l in out.lines() {
        if let Some(r) = l.strip_prefix("Bisecting: ") {
            remaining = r.split_whitespace().next().and_then(|n| n.parse().ok());
        }
        if l.ends_with(" is the first bad commit") {
            culprit = l.split_whitespace().next().map(str::to_string);
        }
    }
    (remaining, culprit)
}

pub async fn bisect_state(path: &str) -> Result<BisectState> {
    let st = status(path).await?;
    if st.op_state.as_deref() != Some("bisect") {
        return Ok(BisectState { active: false, current: None, current_subject: None, remaining: None, culprit: None, log: vec![] });
    }
    let log: Vec<String> = read(path, &["bisect", "log"]).await.unwrap_or_default().lines().filter(|l| !l.starts_with('#') && !l.trim().is_empty()).map(str::to_string).collect();
    let cur = read(path, &["log", "-1", "--format=%H%x1f%s"]).await.unwrap_or_default();
    let (h, s) = cur.trim().split_once('\x1f').map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or_default();
    // git deja el culpable en refs/bisect/bad cuando ya no queda nada por probar.
    let left = read(path, &["bisect", "visualize", "--format=%H", "--no-color"]).await.map(|o| o.lines().filter(|l| !l.is_empty()).count() as u32).ok();
    let culprit = if left == Some(1) { read(path, &["rev-parse", "refs/bisect/bad"]).await.ok().map(|s| s.trim().to_string()) } else { None };
    Ok(BisectState { active: true, current: Some(h).filter(|s| !s.is_empty()), current_subject: Some(s), remaining: left.map(|n| n.saturating_sub(1)), culprit, log })
}

/// Empieza un bisect entre un commit malo y uno bueno.
pub async fn bisect_start(path: &str, bad: &str, good: &str) -> Result<String> {
    let b = resolve(path, bad).await?;
    let g = resolve(path, good).await?;
    if read(path, &["merge-base", "--is-ancestor", &g, &b]).await.is_err() {
        bail!("el commit bueno debe ser anterior (ancestro) al malo");
    }
    let _g = lock(path).await;
    ensure_clean_op(path).await?;
    if !status(path).await?.files.is_empty() {
        bail!("guarda o descarta tus cambios antes: el bisect va cambiando de commit");
    }
    write(path, &["bisect", "start", &b, &g]).await
}

/// Marca el commit actual como bueno, malo u omitido.
pub async fn bisect_mark(path: &str, mark: &str) -> Result<String> {
    let term = match mark {
        "good" | "bad" | "skip" => mark,
        _ => bail!("marca desconocida: {mark}"),
    };
    let _g = lock(path).await;
    if status(path).await?.op_state.as_deref() != Some("bisect") {
        bail!("no hay un bisect en curso");
    }
    let out = match write(path, &["bisect", term]).await {
        Ok(o) => o,
        // Solo quedan commits omitidos: git sale con 2, pero es un final válido.
        // git: «There are only 'skip'ped commits left to test … We cannot bisect more!».
        Err(e) if { let m = e.to_string(); m.contains("'skip'ped commits left") || m.contains("only skipped commits left") || m.contains("cannot bisect more") } => {
            let msg = e.to_string();
            let cands: Vec<&str> = msg.lines().filter(|l| l.len() >= 40 && l.chars().take(40).all(|c| c.is_ascii_hexdigit())).collect();
            return Ok(format!(
                "Solo quedan commits omitidos: el primero malo puede ser cualquiera de estos {}:\n{}",
                cands.len(),
                cands.iter().map(|c| &c[..10.min(c.len())]).collect::<Vec<_>>().join("\n")
            ));
        }
        Err(e) => return Err(e),
    };
    let (_, culprit) = parse_bisect(&out);
    Ok(match culprit {
        Some(c) => format!("Encontrado: {c} es el primer commit malo"),
        None => out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bisect_output() {
        assert_eq!(parse_bisect("Bisecting: 3 revisions left to test after this (roughly 2 steps)\n[abc] x"), (Some(3), None));
        assert_eq!(parse_bisect("abc123 is the first bad commit\ncommit abc123"), (None, Some("abc123".into())));
    }
}
