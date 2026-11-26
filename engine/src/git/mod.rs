//! Operaciones Git mediante la CLI del sistema.

pub mod runner;

use anyhow::{anyhow, bail, Result};
use runner::Kind;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub use runner::{activity, cancel, clear_activity, lock};

#[derive(Default, Clone)]
pub struct Summary {
    pub has_git: bool,
    pub branch: Option<String>,
    pub dirty_count: i64,
    pub last_commit_at: Option<i64>,
    pub last_commit_msg: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    /// Fecha del último fetch (mtime de FETCH_HEAD), hecho desde Kerbero o desde fuera.
    pub last_fetch_at: Option<i64>,
    pub op_state: Option<String>,
    pub stash_count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub orig_path: Option<String>,
    /// M modificado, A agregado, D eliminado, R renombrado, ? sin seguimiento, U conflicto
    pub kind: String,
    pub add: Option<i64>,
    pub del: Option<i64>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub has_commits: bool,
    pub files: Vec<FileChange>,
    /// merge | rebase | am | cherry-pick | revert | bisect
    pub op_state: Option<String>,
    /// Antigüedad en segundos de un `index.lock` que parece huérfano: tiene más de
    /// `STALE_LOCK_SECS` y ningún proceso git trabaja en el repo.
    pub index_lock_age: Option<i64>,
    #[serde(skip)]
    pub paths: Option<RepoPaths>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub at: i64,
}

#[derive(Clone, Default)]
pub struct RepoPaths {
    /// Carpeta git de este worktree (estado de merge/rebase, índice).
    pub git_dir: PathBuf,
    /// Carpeta compartida entre worktrees (stash, FETCH_HEAD).
    pub common_dir: PathBuf,
}

async fn read(path: &str, args: &[&str]) -> Result<String> {
    Ok(runner::exec(Some(path), args, Kind::Read).await?.stdout)
}

async fn write<S: AsRef<str>>(path: &str, args: &[S]) -> Result<String> {
    Ok(runner::exec(Some(path), args, Kind::Write).await?.stdout)
}

async fn net(path: &str, args: &[&str]) -> Result<String> {
    Ok(runner::exec(Some(path), args, Kind::Net).await?.stdout)
}

pub async fn version() -> Option<String> {
    let out = tokio::process::Command::new("git").arg("--version").output().await.ok()?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub async fn repo_paths(path: &str) -> Option<RepoPaths> {
    let out = read(path, &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).await.ok()?;
    let mut l = out.lines();
    let git_dir = PathBuf::from(l.next()?.trim());
    let common_dir = l.next().map(|s| PathBuf::from(s.trim())).unwrap_or_else(|| git_dir.clone());
    Some(RepoPaths { git_dir, common_dir })
}

/// Operación de varios pasos que quedó a medias (por conflicto o a la espera del usuario).
pub fn op_state_in(git_dir: &Path) -> Option<&'static str> {
    if git_dir.join("rebase-merge").is_dir() {
        return Some("rebase");
    }
    if git_dir.join("rebase-apply").is_dir() {
        return Some(if git_dir.join("rebase-apply/applying").exists() { "am" } else { "rebase" });
    }
    [("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert"), ("BISECT_LOG", "bisect")]
        .into_iter()
        .find(|(f, _)| git_dir.join(f).exists())
        .map(|(_, s)| s)
}

/// Un index.lock más joven puede ser de un `git commit` con el editor abierto o un hook largo.
const STALE_LOCK_SECS: i64 = 60;

/// ¿Hay algún proceso git (o helper git-*) trabajando dentro del repo? Se mira el directorio
/// actual de cada proceso: `git -C <repo>` y los hooks/editores que lanza viven ahí.
async fn git_running_in(worktree: &str, git_dir: &Path) -> bool {
    let out = tokio::process::Command::new("lsof")
        .args(["-a", "-d", "cwd", "-c", "git", "-Fn"])
        .stdin(std::process::Stdio::null())
        .output();
    let Ok(Ok(out)) = tokio::time::timeout(std::time::Duration::from_secs(5), out).await else {
        // Sin poder comprobarlo, se asume que sí: mejor no tocar el lock.
        return true;
    };
    let root = std::fs::canonicalize(worktree).unwrap_or_else(|_| PathBuf::from(worktree));
    let gd = std::fs::canonicalize(git_dir).unwrap_or_else(|_| git_dir.to_path_buf());
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.strip_prefix('n')).any(|cwd| {
        let cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| PathBuf::from(cwd));
        cwd.starts_with(&root) || cwd.starts_with(&gd)
    })
}

/// Edad del index.lock si parece huérfano (viejo y sin ningún git vivo en el repo).
/// `own_lock`: quien llama ya tiene el lock de Kerbero del repo (no cuenta como escritura viva).
async fn stale_lock_age(worktree: &str, git_dir: &Path, own_lock: bool) -> Option<i64> {
    let age = (crate::now() - mtime(&git_dir.join("index.lock"))?).max(0);
    if age < STALE_LOCK_SECS || (!own_lock && runner::is_locked(worktree)) || git_running_in(worktree, git_dir).await {
        return None;
    }
    Some(age)
}

fn mtime(p: &Path) -> Option<i64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    m.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_secs() as i64)
}

fn kind_of(xy: &str) -> String {
    let (x, y) = (xy.chars().next().unwrap_or('.'), xy.chars().nth(1).unwrap_or('.'));
    for k in ['D', 'A', 'R', 'M'] {
        if x == k || y == k {
            return if k == 'R' && y == 'D' { "D".into() } else { k.to_string() };
        }
    }
    "M".into()
}

pub async fn status(path: &str) -> Result<Status> {
    let raw = read(path, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]).await?;
    let mut st = Status::default();
    let mut it = raw.split('\0');
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.head ") {
                st.branch = (v != "(detached)").then(|| v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.oid ") {
                st.has_commits = v != "(initial)";
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                st.upstream = Some(v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                let mut p = v.split(' ');
                st.ahead = p.next().and_then(|s| s.trim_start_matches('+').parse().ok()).unwrap_or(0);
                st.behind = p.next().and_then(|s| s.trim_start_matches('-').parse().ok()).unwrap_or(0);
            }
            continue;
        }
        let (tag, rest) = rec.split_at(1);
        let change = match tag {
            "1" => {
                let f: Vec<&str> = rest[1..].splitn(8, ' ').collect();
                (f.len() == 8).then(|| FileChange {
                    path: f[7].into(), orig_path: None, kind: kind_of(f[0]), add: None, del: None,
                })
            }
            "2" => {
                let f: Vec<&str> = rest[1..].splitn(9, ' ').collect();
                let orig = it.next().map(str::to_string);
                (f.len() == 9).then(|| FileChange {
                    path: f[8].into(), orig_path: orig, kind: "R".into(), add: None, del: None,
                })
            }
            "u" => {
                let f: Vec<&str> = rest[1..].splitn(10, ' ').collect();
                (f.len() == 10).then(|| FileChange {
                    path: f[9].into(), orig_path: None, kind: "U".into(), add: None, del: None,
                })
            }
            "?" => Some(FileChange {
                path: rest[1..].into(), orig_path: None, kind: "?".into(), add: None, del: None,
            }),
            _ => None,
        };
        st.files.extend(change);
    }

    if st.has_commits && !st.files.is_empty() {
        if let Ok(ns) = read(path, &["diff", "--numstat", "-z", "HEAD"]).await {
            let mut stats: HashMap<String, (i64, i64)> = HashMap::new();
            let mut it = ns.split('\0');
            while let Some(rec) = it.next() {
                let f: Vec<&str> = rec.splitn(3, '\t').collect();
                if f.len() < 3 {
                    continue;
                }
                let nums = (f[0].parse().unwrap_or(0), f[1].parse().unwrap_or(0));
                let name = if f[2].is_empty() {
                    it.next();
                    it.next().unwrap_or("").to_string()
                } else {
                    f[2].to_string()
                };
                stats.insert(name, nums);
            }
            for fc in &mut st.files {
                if let Some((a, d)) = stats.get(&fc.path) {
                    fc.add = Some(*a);
                    fc.del = Some(*d);
                }
            }
        }
    }

    if let Some(p) = repo_paths(path).await {
        st.op_state = op_state_in(&p.git_dir).map(str::to_string);
        st.index_lock_age = stale_lock_age(path, &p.git_dir, false).await;
        st.paths = Some(p);
    }
    Ok(st)
}

pub async fn summary(path: &str) -> Summary {
    let Ok(st) = status(path).await else {
        return Summary::default();
    };
    let mut s = Summary {
        has_git: true,
        branch: st.branch,
        dirty_count: st.files.len() as i64,
        upstream: st.upstream,
        ahead: st.ahead,
        behind: st.behind,
        op_state: st.op_state,
        ..Default::default()
    };
    if let Some(p) = &st.paths {
        // Un worktree enlazado escribe su propio FETCH_HEAD; vale el fetch más reciente.
        s.last_fetch_at = mtime(&p.git_dir.join("FETCH_HEAD")).max(mtime(&p.common_dir.join("FETCH_HEAD")));
        s.stash_count = std::fs::read_to_string(p.common_dir.join("logs/refs/stash"))
            .map(|t| t.lines().filter(|l| !l.trim().is_empty()).count() as i64)
            .unwrap_or(0);
    }
    if st.has_commits {
        if let Ok(out) = read(path, &["log", "-1", "--format=%ct%x1f%s"]).await {
            let mut p = out.trim().splitn(2, '\x1f');
            s.last_commit_at = p.next().and_then(|t| t.parse().ok());
            s.last_commit_msg = p.next().map(str::to_string);
        }
    }
    s
}

pub async fn log(path: &str, limit: i64) -> Result<Vec<Commit>> {
    let n = format!("-n{}", limit.clamp(1, 500));
    let out = match read(path, &["log", &n, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1e"]).await {
        Ok(o) => o,
        Err(_) => return Ok(vec![]), // repo sin commits
    };
    Ok(out
        .split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim().split('\x1f').collect();
            (f.len() == 5).then(|| Commit {
                hash: f[0].into(),
                short: f[1].into(),
                subject: f[2].into(),
                author: f[3].into(),
                at: f[4].parse().unwrap_or(0),
            })
        })
        .collect())
}

/// Diff de los archivos indicados contra HEAD (o todo si la lista está vacía), truncado.
pub async fn diff(path: &str, files: &[String], max: usize) -> Result<String> {
    let st = status(path).await?;
    let wanted = |p: &str| files.is_empty() || files.iter().any(|f| f == p);
    let mut out = String::new();
    if st.has_commits {
        let mut args: Vec<&str> = vec!["diff", "HEAD", "--"];
        if files.is_empty() {
            args.push(".");
        } else {
            args.extend(files.iter().map(String::as_str));
        }
        out = read(path, &args).await.unwrap_or_default();
    }
    for f in st.files.iter().filter(|f| (f.kind == "?" || !st.has_commits) && wanted(&f.path)) {
        out.push_str(&format!("\nArchivo nuevo: {}\n", f.path));
        if let Ok(text) = tokio::fs::read_to_string(std::path::Path::new(path).join(&f.path)).await {
            out.extend(text.chars().take(4000));
            out.push('\n');
        }
    }
    if out.len() > max {
        let mut cut = max;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("\n… (diff truncado)");
    }
    Ok(out)
}

fn with_paths<'a>(head: &[&'a str], files: &'a [String]) -> Vec<&'a str> {
    head.iter().copied().chain(files.iter().map(String::as_str)).collect()
}

pub async fn commit(path: &str, files: &[String], message: &str, push_after: bool) -> Result<String> {
    if message.trim().is_empty() {
        bail!("el mensaje de commit está vacío");
    }
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    let _g = lock(path).await;
    write(path, &with_paths(&["add", "-A", "--"], files)).await?;
    let mut out = write(path, &with_paths(&["commit", "-m", message, "--"], files)).await?;
    if push_after {
        out.push_str(&push_locked(path).await?);
    }
    Ok(out)
}

async fn push_locked(path: &str) -> Result<String> {
    // Sin upstream se publica en origin con el mismo nombre de rama.
    let has_upstream = read(path, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).await.is_ok();
    if has_upstream {
        net(path, &["push", "--progress"]).await
    } else {
        net(path, &["push", "--progress", "-u", "origin", "HEAD"]).await
    }
}

pub async fn push(path: &str) -> Result<String> {
    let _g = lock(path).await;
    push_locked(path).await
}

pub async fn pull(path: &str) -> Result<String> {
    let _g = lock(path).await;
    net(path, &["pull", "--ff-only", "--progress"]).await
}

pub async fn init(path: &str) -> Result<String> {
    let _g = lock(path).await;
    write(path, &["init"]).await
}

/// Clona un repositorio. Solo transportes conocidos: `ext::` y similares pueden ejecutar comandos.
pub async fn clone(url: &str, dest: &str) -> Result<String> {
    let ok = ["https://", "http://", "ssh://", "git://", "file://", "/"].iter().any(|p| url.starts_with(p))
        || (url.contains('@') && url.contains(':') && !url.starts_with('-') && !url.contains("::"));
    if !ok || url.chars().any(char::is_whitespace) {
        bail!("URL de repositorio no admitida");
    }
    let args = ["-c", "protocol.ext.allow=never", "clone", "--progress", "--", url, dest];
    let opts = runner::Opts { label: Some(dest), ..Default::default() };
    match runner::exec_opts(None, &args, Kind::Net, opts).await {
        Ok(o) => Ok(runner::clean(&o.stderr)),
        Err(e) => {
            let err = e.to_string();
            let line = err
                .lines()
                .find(|l| l.starts_with("fatal:") || l.starts_with("ERROR:"))
                .or_else(|| err.lines().rev().find(|l| !l.trim().is_empty()))
                .unwrap_or("git clone falló");
            bail!("{}", line.trim())
        }
    }
}

pub async fn branches(path: &str) -> Result<Vec<String>> {
    let out = read(path, &["branch", "--format=%(refname:short)"]).await?;
    Ok(out.lines().map(str::to_string).filter(|l| !l.is_empty() && !l.starts_with('(')).collect())
}

pub async fn switch(path: &str, branch: &str) -> Result<String> {
    if branch.starts_with('-') {
        bail!("nombre de rama inválido");
    }
    let _g = lock(path).await;
    write(path, &["switch", branch]).await
}

/// Descarta cambios de los archivos indicados. Destructivo: el host debe confirmar antes.
pub async fn discard(path: &str, files: &[String]) -> Result<()> {
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    let _g = lock(path).await;
    let st = status(path).await?;
    let mut tracked = Vec::new();
    let mut untracked = Vec::new();
    let mut added = Vec::new();
    for f in st.files.iter().filter(|f| files.contains(&f.path)) {
        match f.kind.as_str() {
            "?" => untracked.push(f.path.clone()),
            "A" => added.push(f.path.clone()),
            _ if !st.has_commits => added.push(f.path.clone()),
            "R" => {
                added.push(f.path.clone());
                tracked.extend(f.orig_path.clone());
            }
            _ => tracked.push(f.path.clone()),
        }
    }
    if !added.is_empty() {
        write(path, &with_paths(&["rm", "-f", "-q", "--cached", "--"], &added)).await?;
        untracked.extend(added);
    }
    if !tracked.is_empty() {
        write(path, &with_paths(&["restore", "--source=HEAD", "--staged", "--worktree", "--"], &tracked)).await?;
    }
    if !untracked.is_empty() {
        write(path, &with_paths(&["clean", "-f", "-q", "--"], &untracked)).await?;
    }
    Ok(())
}

// ── Operaciones en curso (merge, rebase, cherry-pick…) ──────────────────

/// Continúa, omite o aborta la operación que haya quedado a medias en el repo.
pub async fn op_action(path: &str, action: &str) -> Result<String> {
    let flag = match action {
        "continue" => "--continue",
        "skip" => "--skip",
        "abort" => "--abort",
        _ => bail!("acción desconocida: {action}"),
    };
    let _g = lock(path).await;
    let st = status(path).await?;
    let Some(state) = st.op_state.as_deref() else {
        bail!("no hay ninguna operación en curso");
    };
    let args: Vec<&str> = match (state, action) {
        ("bisect", "abort") => vec!["bisect", "reset"],
        ("bisect", _) => bail!("el bisect se marca desde la terminal; aquí solo se puede terminar"),
        ("merge", "skip") => bail!("un merge no se puede omitir: continúalo o abórtalo"),
        (s, _) => vec![s, flag],
    };
    if action == "continue" {
        let n = st.files.iter().filter(|f| f.kind == "U").count();
        if n > 0 {
            bail!("quedan {n} archivo(s) en conflicto: resuélvelos y márcalos con git add antes de continuar");
        }
    }
    write(path, &args).await
}

/// Elimina un `index.lock` que quedó de un git interrumpido. Destructivo: el host confirma antes.
pub async fn remove_index_lock(path: &str) -> Result<()> {
    // Si Kerbero está escribiendo en el repo, el lock es suyo y está vivo.
    let Some(_g) = runner::try_lock(path) else {
        bail!("Kerbero está ejecutando una operación en este repositorio; espera a que termine");
    };
    let p = repo_paths(path).await.ok_or_else(|| anyhow!("no es un repositorio git"))?;
    let lock_file = p.git_dir.join("index.lock");
    if !lock_file.exists() {
        bail!("no hay ningún index.lock");
    }
    if stale_lock_age(path, &p.git_dir, true).await.is_none() {
        bail!("el index.lock está en uso: hay un git trabajando en este repositorio (terminal, editor u otra app) o es muy reciente");
    }
    std::fs::remove_file(&lock_file).map_err(|e| anyhow!("no se pudo eliminar {}: {e}", lock_file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;

    fn sh(dir: &Path, args: &[&str]) {
        let ok = StdCommand::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .env("GIT_EDITOR", "true")
            .output()
            .unwrap();
        assert!(ok.status.success() || args[0] == "merge", "git {args:?}: {}", String::from_utf8_lossy(&ok.stderr));
    }

    fn repo(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kerbero-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        sh(&d, &["init", "-q", "-b", "main"]);
        std::fs::write(d.join("a.txt"), "base\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "base"]);
        d
    }

    #[tokio::test]
    async fn detects_merge_conflict_and_aborts() {
        let d = repo("merge");
        sh(&d, &["switch", "-qc", "otra"]);
        std::fs::write(d.join("a.txt"), "otra\n").unwrap();
        sh(&d, &["commit", "-qam", "otra"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::write(d.join("a.txt"), "main\n").unwrap();
        sh(&d, &["commit", "-qam", "main"]);
        sh(&d, &["merge", "otra"]);
        let p = d.to_str().unwrap();
        let st = status(p).await.unwrap();
        assert_eq!(st.op_state.as_deref(), Some("merge"));
        assert!(op_action(p, "continue").await.unwrap_err().to_string().contains("conflicto"));
        assert!(op_action(p, "skip").await.is_err());
        op_action(p, "abort").await.unwrap();
        assert_eq!(status(p).await.unwrap().op_state, None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn cancelling_commit_leaves_no_index_lock() {
        let d = repo("cancel");
        let hook = d.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\nsleep 20\n").unwrap();
        StdCommand::new("chmod").arg("+x").arg(&hook).output().unwrap();
        std::fs::write(d.join("a.txt"), "cambio\n").unwrap();
        let p = d.to_str().unwrap().to_string();
        let p2 = p.clone();
        let h = tokio::spawn(async move { commit(&p2, &["a.txt".into()], "wip", false).await });
        let mut id = None;
        for _ in 0..100 {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            id = activity(Some(&p)).into_iter().find(|a| a.status == "running" && a.command.starts_with("git commit")).map(|a| a.id);
            if id.is_some() {
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(d.join(".git/index.lock").exists(), "el commit debería tener el lock tomado");
        assert!(cancel(id.expect("commit en curso")));
        assert!(h.await.unwrap().is_err());
        assert!(!d.join(".git/index.lock").exists(), "SIGTERM debe dejar que git limpie su lock");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn summary_reads_stash_and_lock() {
        let d = repo("stash");
        std::fs::write(d.join("a.txt"), "cambio\n").unwrap();
        sh(&d, &["stash", "-q"]);
        let p = d.to_str().unwrap();
        let s = summary(p).await;
        assert_eq!(s.stash_count, 1);
        assert_eq!(s.op_state, None);
        assert_eq!(s.last_fetch_at, None);

        let lock_file = d.join(".git/index.lock");
        std::fs::write(&lock_file, "").unwrap();
        // Recién creado: no se considera huérfano y no se deja borrar.
        assert!(status(p).await.unwrap().index_lock_age.is_none());
        assert!(remove_index_lock(p).await.is_err());
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(120);
        std::fs::File::options().write(true).open(&lock_file).unwrap().set_modified(old).unwrap();
        assert!(status(p).await.unwrap().index_lock_age.unwrap() >= 120);
        // Con un git vivo dentro del repo (editor de commit abierto) tampoco.
        let mut live = StdCommand::new("git").arg("-C").arg(&d).args(["-c", "alias.wait=!sleep 3", "wait"]).spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(status(p).await.unwrap().index_lock_age.is_none());
        assert!(remove_index_lock(p).await.is_err());
        live.kill().unwrap();
        let _ = live.wait();
        // El sh del alias puede seguir vivo hasta que termine su sleep.
        std::thread::sleep(std::time::Duration::from_millis(3200));
        remove_index_lock(p).await.unwrap();
        assert!(!lock_file.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn commit_and_push_to_local_remote() {
        let d = repo("push");
        let remote = std::env::temp_dir().join(format!("kerbero-test-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&remote);
        StdCommand::new("git").args(["init", "-q", "--bare"]).arg(&remote).output().unwrap();
        sh(&d, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&d, &["config", "user.name", "t"]);
        sh(&d, &["config", "user.email", "t@t"]);
        sh(&d, &["config", "commit.gpgsign", "false"]);
        std::fs::write(d.join("b.txt"), "nuevo\n").unwrap();
        let p = d.to_str().unwrap();
        commit(p, &["b.txt".into()], "feat: b", true).await.unwrap();
        let s = summary(p).await;
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!((s.ahead, s.behind), (0, 0));
        assert!(activity(Some(p)).iter().any(|a| a.command.starts_with("git push") && a.status == "ok"));
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&remote);
    }
}
