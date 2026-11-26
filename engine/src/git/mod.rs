//! Operaciones Git mediante la CLI del sistema.

pub mod remote;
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

pub(crate) async fn read(path: &str, args: &[&str]) -> Result<String> {
    Ok(runner::exec(Some(path), args, Kind::Read).await?.stdout)
}

pub(crate) async fn write<S: AsRef<str>>(path: &str, args: &[S]) -> Result<String> {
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
    push_with_locked(path, &PushOpts::default()).await
}

#[derive(Default, Debug)]
pub struct PushOpts {
    /// Remoto destino; por defecto el del upstream (o `origin` si la rama no tiene).
    pub remote: Option<String>,
    /// Rama destino en el remoto; por defecto la del upstream o la misma rama.
    pub branch: Option<String>,
    pub set_upstream: bool,
    /// `--force-with-lease`: reescribe el remoto solo si nadie más lo cambió desde el último fetch.
    pub force_with_lease: bool,
    /// `--follow-tags`: incluye los tags anotados que apuntan a los commits enviados.
    pub tags: bool,
}

async fn valid_branch_name(path: &str, name: &str) -> bool {
    !name.starts_with('-') && read(path, &["check-ref-format", "--branch", name]).await.is_ok()
}

/// Upstream de la rama actual según su configuración (`branch.<rama>.remote/merge`).
pub(crate) enum Upstream {
    /// Remoto y ref destino (`origin`, `refs/heads/feat/x`).
    Remote(String, String),
    /// Sigue a otra rama del mismo repo (`remote = .`): no hay remoto al que enviar.
    Local(String),
    None,
}

pub(crate) async fn upstream_of(path: &str) -> Upstream {
    let Ok(branch) = read(path, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await else {
        return Upstream::None;
    };
    let branch = branch.trim();
    let get = |k: String| async move { read(path, &["config", "--get", &k]).await.ok().map(|s| s.trim().to_string()) };
    let (Some(remote), Some(merge)) = (get(format!("branch.{branch}.remote")).await, get(format!("branch.{branch}.merge")).await) else {
        return Upstream::None;
    };
    if remote == "." {
        return Upstream::Local(merge.trim_start_matches("refs/heads/").to_string());
    }
    if remote.is_empty() || !merge.starts_with("refs/heads/") {
        return Upstream::None;
    }
    Upstream::Remote(remote, merge)
}

async fn push_with_locked(path: &str, o: &PushOpts) -> Result<String> {
    let upstream = upstream_of(path).await;
    if let (Upstream::Local(b), None) = (&upstream, &o.remote) {
        bail!("la rama sigue a la rama local «{b}», no a un remoto: elige el remoto en Push → Opciones…");
    }
    let (up_remote, up_merge) = match &upstream {
        Upstream::Remote(r, m) => (Some(r.clone()), Some(m.clone())),
        _ => (None, None),
    };
    let has_upstream = up_remote.is_some();
    let mut args: Vec<String> = vec!["push".into(), "--progress".into()];
    if o.force_with_lease {
        // Sin --force-if-includes, un fetch en segundo plano (auto-fetch) actualiza la ref
        // remota y el lease deja de proteger commits ajenos que nunca viste.
        args.push("--force-with-lease".into());
        args.push("--force-if-includes".into());
    }
    if o.tags {
        args.push("--follow-tags".into());
    }
    // Mismo remoto que el upstream y sin rama: se respeta la rama remota que sigue (puede
    // llamarse distinto que la local).
    let same_remote = o.remote.is_none() || o.remote == up_remote;
    if same_remote && o.branch.is_none() {
        if let (Some(remote), Some(merge)) = (up_remote.clone(), up_merge) {
            // Refspec explícito: funciona aunque la rama remota se llame distinto (push.default=simple).
            if o.set_upstream {
                args.push("-u".into());
            }
            args.extend(["--".into(), remote, format!("HEAD:{merge}")]);
            return Ok(net(path, &args.iter().map(String::as_str).collect::<Vec<_>>()).await?);
        }
        // Sin upstream se publica en origin con el mismo nombre de rama.
        args.extend(["-u".into(), "origin".into(), "HEAD".into()]);
        return Ok(net(path, &args.iter().map(String::as_str).collect::<Vec<_>>()).await?);
    }
    let remote = o.remote.clone().unwrap_or_else(|| "origin".into());
    if !remote::remotes(path).await?.iter().any(|r| r.name == remote) {
        bail!("no existe el remoto '{remote}'");
    }
    let refspec = match &o.branch {
        Some(b) => {
            if !valid_branch_name(path, b).await {
                bail!("nombre de rama inválido: '{b}'");
            }
            format!("HEAD:refs/heads/{b}")
        }
        None => "HEAD".into(),
    };
    if o.set_upstream || !has_upstream {
        args.push("-u".into());
    }
    args.extend(["--".into(), remote, refspec]);
    net(path, &args.iter().map(String::as_str).collect::<Vec<_>>()).await
}

pub async fn push(path: &str) -> Result<String> {
    let _g = lock(path).await;
    push_locked(path).await
}

pub async fn push_with(path: &str, o: &PushOpts) -> Result<String> {
    let _g = lock(path).await;
    push_with_locked(path, o).await
}

/// Modo de pull: `ff-only` (solo avanza), `merge` (crea merge si hace falta) o `rebase`.
pub async fn pull(path: &str, mode: &str, autostash: bool) -> Result<String> {
    let flag = match mode {
        "ff-only" => "--ff-only",
        "merge" => "--no-rebase",
        "rebase" => "--rebase",
        _ => bail!("modo de pull desconocido: {mode}"),
    };
    let mut args = vec!["pull", flag, "--progress"];
    if autostash {
        args.push("--autostash");
    }
    let _g = lock(path).await;
    net(path, &args).await
}

/// Trae todos los remotos y poda ramas remotas borradas. `auto`: tarea en segundo plano,
/// que se salta el repo si Kerbero ya está escribiendo en él.
pub async fn fetch(path: &str, auto: bool) -> Result<String> {
    let args = ["fetch", "--all", "--prune", "--progress"];
    if auto {
        let Some(_g) = runner::try_lock(path) else {
            bail!("ocupado");
        };
        let opts = runner::Opts { auto: true, ..Default::default() };
        return Ok(runner::exec_opts(Some(path), &args, Kind::Net, opts).await?.stdout);
    }
    let _g = lock(path).await;
    net(path, &args).await
}

pub async fn init(path: &str) -> Result<String> {
    let _g = lock(path).await;
    write(path, &["init"]).await
}

/// Clona un repositorio. Solo transportes conocidos: `ext::` y similares pueden ejecutar comandos.
pub async fn clone(url: &str, dest: &str) -> Result<String> {
    if !remote::valid_url(url) {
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

/// Cambia de rama. Con `autostash`, guarda los cambios en un stash, cambia y los reaplica.
pub async fn switch(path: &str, branch: &str, autostash: bool) -> Result<String> {
    if branch.starts_with('-') {
        bail!("nombre de rama inválido");
    }
    let _g = lock(path).await;
    if !autostash || status(path).await?.files.is_empty() {
        return write(path, &["switch", "--", branch]).await;
    }
    let msg = format!("kerbero: cambios guardados al cambiar a {branch}");
    let top = || async { read(path, &["rev-parse", "-q", "--verify", "refs/stash"]).await.ok().map(|s| s.trim().to_string()) };
    let before = top().await;
    write(path, &["stash", "push", "--include-untracked", "-m", &msg]).await?;
    // `stash push` sale bien sin crear nada si no había qué guardar (p. ej. solo un submódulo
    // sucio): en ese caso no hay que tocar los stashes del usuario.
    let ours = top().await.filter(|s| Some(s) != before.as_ref());
    // Saca exactamente el stash creado aquí, si sigue arriba.
    let pop = || async {
        match &ours {
            Some(sha) if top().await.as_ref() == Some(sha) => write(path, &["stash", "pop", "stash@{0}"]).await,
            Some(_) => bail!("el stash de Kerbero ya no es el último; aplícalo a mano"),
            None => Ok(String::new()),
        }
    };
    if let Err(e) = write(path, &["switch", "--", branch]).await {
        // No se pudo cambiar: se devuelven los cambios a donde estaban.
        let _ = pop().await;
        return Err(e);
    }
    match pop().await {
        Ok(o) => Ok(o),
        Err(e) => bail!(
            "se cambió a {branch}, pero tus cambios chocan con esa rama: quedaron aplicados con conflictos y siguen guardados en el stash («{msg}»).\n{e}"
        ),
    }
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

    /// Repo con remoto bare local y la rama main publicada.
    fn repo_with_remote(name: &str) -> (PathBuf, PathBuf) {
        let d = repo(name);
        let remote = std::env::temp_dir().join(format!("kerbero-test-{name}-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&remote);
        StdCommand::new("git").args(["init", "-q", "--bare", "-b", "main"]).arg(&remote).output().unwrap();
        for (k, v) in [("user.name", "t"), ("user.email", "t@t"), ("commit.gpgsign", "false"), ("tag.gpgsign", "false")] {
            sh(&d, &["config", k, v]);
        }
        sh(&d, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&d, &["push", "-q", "-u", "origin", "main"]);
        (d, remote)
    }

    fn clone_of(remote: &Path, name: &str) -> PathBuf {
        let c = std::env::temp_dir().join(format!("kerbero-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&c);
        StdCommand::new("git").args(["clone", "-q"]).arg(remote).arg(&c).output().unwrap();
        for (k, v) in [("user.name", "o"), ("user.email", "o@o"), ("commit.gpgsign", "false")] {
            sh(&c, &["config", k, v]);
        }
        c
    }

    #[tokio::test]
    async fn fetch_pull_modes_and_autostash() {
        let (d, remote) = repo_with_remote("pull");
        let other = clone_of(&remote, "pull-other");
        std::fs::write(other.join("b.txt"), "remoto\n").unwrap();
        sh(&other, &["add", "."]);
        sh(&other, &["commit", "-qm", "remoto"]);
        sh(&other, &["push", "-q"]);

        let p = d.to_str().unwrap();
        fetch(p, false).await.unwrap();
        let s = summary(p).await;
        assert_eq!(s.behind, 1);
        assert!(s.last_fetch_at.is_some());

        // Cambio local sin commitear en otro archivo: ff-only con autostash lo conserva.
        std::fs::write(d.join("a.txt"), "local\n").unwrap();
        pull(p, "ff-only", true).await.unwrap();
        let s = summary(p).await;
        assert_eq!((s.behind, s.dirty_count), (0, 1));
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "local\n");
        assert!(pull(p, "otro", false).await.is_err());

        // Divergencia: ff-only falla, rebase la resuelve.
        sh(&d, &["commit", "-qam", "local"]);
        std::fs::write(other.join("c.txt"), "x\n").unwrap();
        sh(&other, &["add", "."]);
        sh(&other, &["commit", "-qm", "otro"]);
        sh(&other, &["push", "-q"]);
        assert!(pull(p, "ff-only", false).await.is_err());
        pull(p, "rebase", false).await.unwrap();
        let s = summary(p).await;
        assert_eq!((s.ahead, s.behind), (1, 0));

        // Auto-fetch se salta el repo si Kerbero está escribiendo en él.
        let g = lock(p).await;
        assert_eq!(fetch(p, true).await.unwrap_err().to_string(), "ocupado");
        drop(g);
        fetch(p, true).await.unwrap();
        assert!(activity(Some(p)).iter().any(|a| a.auto && a.command.starts_with("git fetch")));
        for x in [&d, &remote, &other] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn push_options() {
        let (d, remote) = repo_with_remote("pushopt");
        let p = d.to_str().unwrap();
        // A otra rama del remoto, con upstream.
        std::fs::write(d.join("a.txt"), "uno\n").unwrap();
        sh(&d, &["commit", "-qam", "uno"]);
        let o = PushOpts { branch: Some("feat/x".into()), set_upstream: true, ..Default::default() };
        push_with(p, &o).await.unwrap();
        assert_eq!(summary(p).await.upstream.as_deref(), Some("origin/feat/x"));
        // Reescribir historia (flujo típico: rama nueva publicada, amend, push forzado).
        // --force-if-includes compara fechas del reflog con resolución de segundos.
        sh(&d, &["switch", "-q", "-c", "feat/y"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "y"]);
        std::thread::sleep(std::time::Duration::from_millis(1100));
        push(p).await.unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        sh(&d, &["commit", "-q", "--amend", "--allow-empty", "-m", "y bis"]);
        assert!(push(p).await.is_err());
        push_with(p, &PushOpts { force_with_lease: true, ..Default::default() }).await.unwrap();
        // Tags anotados con --follow-tags.
        sh(&d, &["tag", "-a", "v1", "-m", "v1"]);
        push_with(p, &PushOpts { tags: true, ..Default::default() }).await.unwrap();
        let tags = StdCommand::new("git").arg("-C").arg(&remote).args(["tag"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&tags.stdout).trim(), "v1");
        // Validaciones.
        assert!(push_with(p, &PushOpts { remote: Some("nope".into()), ..Default::default() }).await.is_err());
        assert!(push_with(p, &PushOpts { branch: Some("-x".into()), ..Default::default() }).await.is_err());
        assert!(push_with(p, &PushOpts { branch: Some("a..b".into()), ..Default::default() }).await.is_err());
        for x in [&d, &remote] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn push_respects_upstream_name_and_local_tracking() {
        let (d, remote) = repo_with_remote("pushup");
        let p = d.to_str().unwrap();
        // Rama local feat2 que sigue a origin/feature-x.
        sh(&d, &["push", "-q", "origin", "main:feature-x"]);
        sh(&d, &["switch", "-q", "-c", "feat2", "--track", "origin/feature-x"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "f"]);
        // Remoto explícito igual al del upstream y sin rama → va a feature-x, no crea feat2.
        push_with(p, &PushOpts { remote: Some("origin".into()), ..Default::default() }).await.unwrap();
        let heads = StdCommand::new("git").arg("-C").arg(&remote).args(["branch", "--format=%(refname:short)"]).output().unwrap();
        let heads = String::from_utf8_lossy(&heads.stdout);
        assert!(!heads.lines().any(|l| l == "feat2"), "{heads}");
        assert_eq!(summary(p).await.ahead, 0);
        // Rama que sigue a una rama local: no se publica sola en origin.
        sh(&d, &["switch", "-q", "-c", "loc", "--track", "main"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "l"]);
        assert!(push(p).await.unwrap_err().to_string().contains("rama local"));
        let cfg = StdCommand::new("git").arg("-C").arg(&d).args(["config", "branch.loc.remote"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&cfg.stdout).trim(), ".");
        // Remotos con token: la URL llega a la UI sin credenciales.
        remote::remote_add(p, "tok", "https://user:ghp_SECRET@github.com/a/b.git").await.unwrap();
        let r = remote::remotes(p).await.unwrap();
        assert!(r.iter().all(|x| !x.fetch_url.contains("SECRET") && !x.push_url.contains("SECRET")));
        for x in [&d, &remote] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn autostash_never_pops_a_foreign_stash() {
        let d = repo("foreign");
        sh(&d, &["branch", "otra"]);
        // Stash previo del usuario.
        std::fs::write(d.join("a.txt"), "del usuario\n").unwrap();
        sh(&d, &["stash", "-q"]);
        let p = d.to_str().unwrap();
        // Nada que guardar pero autostash pedido: el stash del usuario sigue intacto.
        let st_before = summary(p).await.stash_count;
        // Submódulo con solo contenido sin seguimiento: status lo lista, pero `stash push` no
        // guarda nada. El stash del usuario no debe salir de la pila.
        let sub = std::env::temp_dir().join(format!("kerbero-test-sub-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sub);
        let subrepo = repo(&format!("subsrc-{}", std::process::id()));
        StdCommand::new("git").args(["clone", "-q"]).arg(&subrepo).arg(&sub).output().unwrap();
        let _ = std::fs::remove_dir_all(&sub);
        sh(&d, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", subrepo.to_str().unwrap(), "sub"]);
        sh(&d, &["commit", "-qm", "sub"]);
        sh(&d, &["branch", "-f", "otra"]);
        std::fs::write(d.join("sub/suelto.txt"), "x\n").unwrap();
        assert!(!status(p).await.unwrap().files.is_empty());
        switch(p, "otra", true).await.unwrap();
        assert_eq!(summary(p).await.stash_count, st_before);
        let top = StdCommand::new("git").arg("-C").arg(&d).args(["stash", "list"]).output().unwrap();
        assert!(String::from_utf8_lossy(&top.stdout).contains("WIP"), "el stash del usuario debe seguir");
        let _ = std::fs::remove_dir_all(&subrepo);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn switch_with_autostash() {
        let d = repo("switch");
        sh(&d, &["branch", "otra"]);
        std::fs::write(d.join("nuevo.txt"), "wip\n").unwrap();
        std::fs::write(d.join("a.txt"), "wip\n").unwrap();
        let p = d.to_str().unwrap();
        switch(p, "otra", true).await.unwrap();
        let st = status(p).await.unwrap();
        assert_eq!(st.branch.as_deref(), Some("otra"));
        assert_eq!(st.files.len(), 2);
        assert_eq!(summary(p).await.stash_count, 0);
        // Conflicto al reaplicar: el stash se conserva.
        sh(&d, &["stash", "-q", "-u"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::write(d.join("a.txt"), "main cambia\n").unwrap();
        sh(&d, &["commit", "-qam", "main cambia"]);
        sh(&d, &["switch", "-q", "otra"]);
        sh(&d, &["stash", "pop", "-q"]);
        let err = switch(p, "main", true).await.unwrap_err().to_string();
        assert!(err.contains("stash"), "{err}");
        assert_eq!(summary(p).await.stash_count, 1);
        assert!(switch(p, "-x", false).await.is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn remotes_web_identity_publish() {
        let d = repo("remotes");
        let p = d.to_str().unwrap();
        remote::remote_add(p, "origin", "git@github.com:yo/proyecto.git").await.unwrap();
        assert!(remote::remote_add(p, "x", "ext::sh -c id").await.is_err());
        assert!(remote::remote_add(p, "-x", "git@github.com:a/b.git").await.is_err());
        remote::remote_add(p, "gl", "ssh://git@git.example.org:2222/g/p.git").await.unwrap();
        remote::remote_rename(p, "gl", "lab").await.unwrap();
        let list = remote::remotes(p).await.unwrap();
        assert_eq!(list.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["lab", "origin"]);
        assert_eq!(remote::web_url(p, "repo", None).await.unwrap(), "https://github.com/yo/proyecto");
        assert_eq!(remote::web_url(p, "branch", None).await.unwrap(), "https://github.com/yo/proyecto/tree/main");
        let sha = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(remote::web_url(p, "commit", Some(sha)).await.unwrap(), format!("https://github.com/yo/proyecto/commit/{sha}"));
        assert!(remote::web_url(p, "commit", Some("zz; rm")).await.is_err());
        remote::remote_remove(p, "origin").await.unwrap();
        assert_eq!(remote::web_url(p, "repo", None).await.unwrap(), "https://git.example.org/g/p");
        assert_eq!(remote::web_url(p, "compare", Some("main")).await.unwrap(), "https://git.example.org/g/p/-/compare/main...main");
        remote::remote_remove(p, "lab").await.unwrap();

        remote::set_identity(p, "Ana Test", "ana@example.com").await.unwrap();
        let id = remote::identity(p).await.unwrap();
        assert_eq!((id.name.as_deref(), id.email.as_deref(), id.scope.as_deref()), (Some("Ana Test"), Some("ana@example.com"), Some("local")));
        assert!(remote::set_identity(p, "x", "sin-arroba").await.is_err());

        // gh simulado: registra los argumentos y crea el remoto como lo haría el real.
        let bin = std::env::temp_dir().join(format!("kerbero-test-bin-{}", std::process::id()));
        std::fs::create_dir_all(&bin).unwrap();
        let bare = std::env::temp_dir().join(format!("kerbero-test-pub-{}.git", std::process::id()));
        let _ = std::fs::remove_dir_all(&bare);
        StdCommand::new("git").args(["init", "-q", "--bare"]).arg(&bare).output().unwrap();
        let gh = bin.join("gh");
        std::fs::write(
            &gh,
            format!("#!/bin/sh\necho \"$@\" > \"{0}/args\"\ngit remote add origin {1} && git push -q -u origin HEAD\n", bin.display(), bare.display()),
        )
        .unwrap();
        StdCommand::new("chmod").arg("+x").arg(&gh).output().unwrap();
        let path_env = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
        // Solo esta prueba usa gh; el PATH del proceso se restaura al terminar.
        let old = std::env::var("PATH").unwrap();
        unsafe { std::env::set_var("PATH", &path_env) };
        assert!(remote::publish(p, "gh", "../x", true).await.is_err());
        let res = remote::publish(p, "gh", "mi-repo", true).await;
        unsafe { std::env::set_var("PATH", old) };
        res.unwrap();
        let args = std::fs::read_to_string(bin.join("args")).unwrap();
        assert_eq!(args.trim(), "repo create mi-repo --private --source . --remote origin --push");
        assert!(summary(p).await.upstream.is_some());
        assert!(remote::publish(p, "gh", "otro", true).await.unwrap_err().to_string().contains("origin"));
        for x in [&d, &bin, &bare] {
            let _ = std::fs::remove_dir_all(x);
        }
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
