//! Operaciones Git mediante la CLI del sistema.

pub mod aictx;
pub mod compose;
pub mod extras;
pub mod graph;
pub mod lfs;
pub mod history;
pub mod merge;
pub mod refs;
pub mod remote;
pub mod runner;
pub mod templates;
pub mod work;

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
    /// Carpeta git compartida (la del repo principal en un worktree enlazado).
    pub common_dir: Option<String>,
    /// Es un worktree enlazado de otro repo.
    pub is_worktree: bool,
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
    /// Cambio preparado en el índice (M/A/D/R/U), si lo hay.
    pub staged: Option<String>,
    /// Cambio en el árbol de trabajo sin preparar (M/D/?/U), si lo hay.
    pub unstaged: Option<String>,
    /// git lo trata como binario (numstat sin líneas).
    pub binary: bool,
    /// Tamaño en bytes del archivo en disco, solo si es grande (≥ 1 MB).
    pub size: Option<u64>,
    /// El archivo pasa por Git LFS (atributo filter=lfs).
    pub lfs: bool,
    /// Tipo de conflicto (par XY de git): UU ambos modificaron, AA ambos agregaron, DU/UD uno
    /// borró y el otro modificó, AU/UA uno agregó, DD ambos borraron.
    pub conflict: Option<String>,
}

/// Archivos a partir de este tamaño no se muestran como texto en el diff.
pub const BIG_FILE: u64 = 1024 * 1024;
/// A partir de aquí se avisa antes de commitear si no va por LFS (GitHub rechaza > 100 MB).
pub const HUGE_FILE: u64 = 50 * 1024 * 1024;

/// Letra de un lado del par XY de porcelain v2 → tipo de cambio.
fn side(c: char) -> Option<String> {
    match c {
        'M' | 'T' => Some("M".into()),
        'A' => Some("A".into()),
        'D' => Some("D".into()),
        'R' | 'C' => Some("R".into()),
        'U' => Some("U".into()),
        _ => None,
    }
}

fn change(path: &str, orig: Option<String>, kind: String, xy: &str) -> FileChange {
    let mut c = xy.chars();
    let (x, y) = (c.next().unwrap_or('.'), c.next().unwrap_or('.'));
    let (staged, unstaged) = match kind.as_str() {
        "U" => (Some("U".into()), Some("U".into())),
        "?" => (None, Some("?".into())),
        _ => (side(x), side(y)),
    };
    let conflict = (kind == "U").then(|| xy.to_string());
    FileChange { path: path.into(), orig_path: orig, kind, add: None, del: None, staged, unstaged, binary: false, size: None, lfs: false, conflict }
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
    /// Clon superficial (historia incompleta).
    pub shallow: bool,
    /// Tiene submódulos (.gitmodules).
    pub has_submodules: bool,
    /// Declara patrones de Git LFS en .gitattributes.
    pub uses_lfs: bool,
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
    let out = tokio::process::Command::new(runner::git_program()).arg("--version").output().await.ok()?;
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
                (f.len() == 8).then(|| change(f[7], None, kind_of(f[0]), f[0]))
            }
            "2" => {
                let f: Vec<&str> = rest[1..].splitn(9, ' ').collect();
                let orig = it.next().map(str::to_string);
                (f.len() == 9).then(|| change(f[8], orig, "R".into(), f[0]))
            }
            "u" => {
                let f: Vec<&str> = rest[1..].splitn(10, ' ').collect();
                (f.len() == 10).then(|| change(f[9], None, "U".into(), f[0]))
            }
            "?" => Some(change(&rest[1..], None, "?".into(), ".?")),
            _ => None,
        };
        st.files.extend(change);
    }

    if st.has_commits && !st.files.is_empty() {
        if let Ok(ns) = read(path, &["diff", "--numstat", "-z", "HEAD"]).await {
            let mut stats: HashMap<String, (Option<i64>, Option<i64>)> = HashMap::new();
            let mut it = ns.split('\0');
            while let Some(rec) = it.next() {
                let f: Vec<&str> = rec.splitn(3, '\t').collect();
                if f.len() < 3 {
                    continue;
                }
                // Binario: numstat escribe "-" en lugar de líneas.
                let nums = (f[0].parse().ok(), f[1].parse().ok());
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
                    fc.binary = a.is_none() && d.is_none();
                    fc.add = Some(a.unwrap_or(0));
                    fc.del = Some(d.unwrap_or(0));
                }
            }
        }
    }

    // Tamaños y LFS: solo se mira el disco de lo que cambió, y LFS solo para los enormes.
    let root = Path::new(path);
    for fc in &mut st.files {
        if let Ok(m) = std::fs::metadata(root.join(&fc.path)) {
            if m.is_file() && m.len() >= BIG_FILE {
                fc.size = Some(m.len());
            }
        }
    }
    let huge: Vec<String> = st.files.iter().filter(|f| f.size.is_some_and(|s| s >= HUGE_FILE)).map(|f| f.path.clone()).collect();
    if !huge.is_empty() {
        if let Ok(out) = read(path, &with_paths(&["check-attr", "-z", "filter", "--"], &huge)).await {
            // path\0filter\0valor\0…
            let parts: Vec<&str> = out.split('\0').collect();
            for c in parts.chunks(3) {
                if c.len() == 3 && c[2] == "lfs" {
                    if let Some(fc) = st.files.iter_mut().find(|f| f.path == c[0]) {
                        fc.lfs = true;
                    }
                }
            }
        }
    }

    if let Some(p) = repo_paths(path).await {
        st.op_state = op_state_in(&p.git_dir).map(str::to_string);
        st.shallow = p.common_dir.join("shallow").exists();
        st.has_submodules = Path::new(path).join(".gitmodules").exists();
        st.uses_lfs = std::fs::read_to_string(Path::new(path).join(".gitattributes")).is_ok_and(|t| t.contains("filter=lfs"));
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
        s.common_dir = Some(p.common_dir.to_string_lossy().into_owned());
        s.is_worktree = p.git_dir != p.common_dir;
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

/// Qué se compara en un diff de cambios locales.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DiffMode {
    /// Árbol de trabajo + índice contra HEAD (todo lo pendiente).
    Head,
    /// Solo lo preparado (índice contra HEAD).
    Staged,
    /// Solo lo no preparado (árbol de trabajo contra índice), más los archivos nuevos.
    Worktree,
}

impl DiffMode {
    pub fn parse(s: Option<&str>) -> Result<Self> {
        Ok(match s.unwrap_or("head") {
            "head" => DiffMode::Head,
            "staged" => DiffMode::Staged,
            "worktree" => DiffMode::Worktree,
            other => bail!("modo de diff desconocido: {other}"),
        })
    }
}

/// ¿Parece binario? (un byte nulo en los primeros 8 KB, como hace git).
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|&b| b == 0)
}

/// Diff de los archivos indicados (o de todo si la lista está vacía), truncado a `max`.
/// Los archivos nuevos grandes o binarios no se vuelcan como texto.
pub async fn diff(path: &str, files: &[String], max: usize, mode: DiffMode) -> Result<String> {
    let st = status(path).await?;
    let wanted = |p: &str| files.is_empty() || files.iter().any(|f| f == p);
    let mut out = String::new();
    let mut args: Vec<&str> = match mode {
        DiffMode::Head if st.has_commits => vec!["diff", "HEAD"],
        DiffMode::Head => vec!["diff", "--cached"],
        DiffMode::Staged => vec!["diff", "--cached"],
        DiffMode::Worktree => vec!["diff"],
    };
    args.extend(["--no-color", "--src-prefix=a/", "--dst-prefix=b/"]);
    args.push("--");
    let mut args: Vec<String> = args.into_iter().map(str::to_string).collect();
    if files.is_empty() {
        args.push(".".into());
    } else {
        args.extend(files.iter().map(|f| format!(":(literal){f}")));
    }
    out.push_str(&runner::exec(Some(path), &args, Kind::Read).await.map(|o| o.stdout).unwrap_or_default());
    if mode != DiffMode::Staged {
        for f in st.files.iter().filter(|f| f.kind == "?" && wanted(&f.path)) {
            out.push_str(&format!("\nArchivo nuevo: {}\n", f.path));
            if f.size.is_some() {
                out.push_str(&format!("(archivo grande, {} KB: no se muestra)\n", f.size.unwrap_or(0) / 1024));
                continue;
            }
            if let Ok(bytes) = tokio::fs::read(Path::new(path).join(&f.path)).await {
                if looks_binary(&bytes) {
                    out.push_str("(archivo binario)\n");
                    continue;
                }
                out.extend(String::from_utf8_lossy(&bytes).chars().take(4000));
                out.push('\n');
            }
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

/// Diff de lo que quedaría en un amend: índice contra el padre del último commit.
pub async fn read_diff_amend(path: &str) -> Result<String> {
    let parent = if read(path, &["rev-parse", "-q", "--verify", "HEAD~1"]).await.is_ok() {
        "HEAD~1".to_string()
    } else {
        // Primer commit: contra el árbol vacío del formato de objetos del repo (sha1 o sha256).
        read(path, &["hash-object", "-t", "tree", "/dev/null"]).await?.trim().to_string()
    };
    let mut d = read(path, &["diff", "--cached", &parent]).await?;
    if d.len() > 60_000 {
        let mut cut = 60_000;
        while !d.is_char_boundary(cut) {
            cut -= 1;
        }
        d.truncate(cut);
    }
    Ok(d)
}

pub(crate) fn with_paths<'a>(head: &[&'a str], files: &'a [String]) -> Vec<&'a str> {
    head.iter().copied().chain(files.iter().map(String::as_str)).collect()
}

/// Como `with_paths`, pero cada ruta va como pathspec literal (`:(literal)ruta`): un archivo
/// llamado `*`, `[ab].txt` o `:!x` no se expande a otros (restore/clean borrarían de más).
/// Solo para comandos que reciben pathspecs (add, restore, clean, rm, diff, commit).
pub(crate) fn with_literal(head: &[&str], files: &[String]) -> Vec<String> {
    head.iter().map(|s| s.to_string()).chain(files.iter().map(|f| format!(":(literal){f}"))).collect()
}

pub async fn commit(path: &str, files: &[String], message: &str, push_after: bool) -> Result<String> {
    if message.trim().is_empty() {
        bail!("el mensaje de commit está vacío");
    }
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    let _g = lock(path).await;
    write(path, &with_literal(&["add", "-A", "--"], files)).await?;
    let mut out = write(path, &with_literal(&["commit", "-m", message, "--"], files)).await?;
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

/// `git init` con la rama inicial elegida (por defecto `main`, no la de la configuración global).
pub async fn init_with(path: &str, branch: Option<&str>) -> Result<String> {
    let b = branch.map(str::trim).filter(|b| !b.is_empty()).unwrap_or("main");
    valid_branch(b).await?;
    let _g = lock(path).await;
    write(path, &["init", "-b", b]).await
}

pub async fn valid_branch(b: &str) -> Result<()> {
    if b.starts_with('-') || b.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("nombre de rama inválido: {b}");
    }
    let ok = tokio::process::Command::new(runner::git_program())
        .args(["check-ref-format", "--branch", b])
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ok {
        bail!("nombre de rama inválido: {b}");
    }
    Ok(())
}

/// Primer commit de un proyecto nuevo: README.md (si no existe) y lo que ya haya (.gitignore).
pub async fn first_commit(path: &str, title: &str, description: &str) -> Result<String> {
    let readme = Path::new(path).join("README.md");
    if !readme.exists() {
        let mut t = format!("# {}\n", title.trim());
        if !description.trim().is_empty() {
            t.push_str(&format!("\n{}\n", description.trim()));
        }
        std::fs::write(&readme, t)?;
    }
    let _g = lock(path).await;
    write(path, &["add", "-A"]).await?;
    write(path, &["commit", "-q", "-m", "chore: commit inicial"]).await
}

#[derive(serde::Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct CloneOpts {
    /// Solo los últimos N commits (clon superficial).
    pub depth: Option<u32>,
    pub branch: Option<String>,
    pub single_branch: bool,
    pub recurse_submodules: bool,
}

/// Clona un repositorio. Solo transportes conocidos: `ext::` y similares pueden ejecutar comandos.
pub async fn clone_with(url: &str, dest: &str, o: &CloneOpts) -> Result<String> {
    if !remote::valid_url(url) {
        bail!("URL de repositorio no admitida");
    }
    let mut args: Vec<String> = ["-c", "protocol.ext.allow=never", "clone", "--progress"].map(String::from).to_vec();
    let mut url = url.to_string();
    if let Some(d) = o.depth.filter(|d| *d > 0) {
        // Con rutas locales git ignora --depth: se pasa como URL file://.
        if url.starts_with('/') {
            url = format!("file://{url}");
        }
        args.push(format!("--depth={d}"));
    }
    if let Some(b) = o.branch.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        valid_branch(b).await?;
        args.push(format!("--branch={b}"));
    }
    if o.single_branch {
        args.push("--single-branch".into());
    }
    if o.recurse_submodules {
        args.push("--recurse-submodules".into());
    }
    args.extend(["--".into(), url, dest.to_string()]);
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
        write(path, &with_literal(&["rm", "-f", "-q", "--cached", "--"], &added)).await?;
        untracked.extend(added);
    }
    if !tracked.is_empty() {
        write(path, &with_literal(&["restore", "--source=HEAD", "--staged", "--worktree", "--"], &tracked)).await?;
    }
    if !untracked.is_empty() {
        write(path, &with_literal(&["clean", "-f", "-q", "--"], &untracked)).await?;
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
    async fn index_model_stage_unstage_and_commit_options() {
        let d = repo("index");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("a.txt"), "uno\n").unwrap();
        std::fs::write(d.join("b.txt"), "nuevo\n").unwrap();
        work::stage(p, &["a.txt".into()]).await.unwrap();
        std::fs::write(d.join("a.txt"), "uno y dos\n").unwrap();
        let st = status(p).await.unwrap();
        let a = st.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!((a.staged.as_deref(), a.unstaged.as_deref()), (Some("M"), Some("M")));
        let b = st.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert_eq!((b.staged.as_deref(), b.unstaged.as_deref()), (None, Some("?")));
        // Diff por modo: lo preparado no incluye "dos"; lo no preparado sí, más el archivo nuevo.
        let staged = diff(p, &[], 100_000, DiffMode::Staged).await.unwrap();
        assert!(staged.contains("+uno") && !staged.contains("dos") && !staged.contains("b.txt"));
        let wt = diff(p, &[], 100_000, DiffMode::Worktree).await.unwrap();
        assert!(wt.contains("dos") && wt.contains("Archivo nuevo: b.txt"));
        // Commit solo del índice, con trailer y signoff; la co-autoría de una IA nunca entra.
        let opts = work::CommitOpts {
            signoff: true,
            trailers: vec!["Co-authored-by: Ana <ana@x.com>".into(), "Co-authored-by: Claude <noreply@anthropic.com>".into()],
            ..Default::default()
        };
        work::commit(p, "feat: a\n\nCo-authored-by: Claude <noreply@anthropic.com>", &opts).await.unwrap();
        let body = work::last_message(p).await.unwrap();
        assert!(body.contains("Signed-off-by:") && body.contains("Co-authored-by: Ana"), "{body}");
        assert!(!body.to_lowercase().contains("claude"), "{body}");
        let st = status(p).await.unwrap();
        assert_eq!(st.files.len(), 2, "lo no preparado sigue pendiente");
        // Amend sin mensaje: conserva el mensaje y suma lo preparado.
        work::stage(p, &["b.txt".into()]).await.unwrap();
        work::commit(p, "", &work::CommitOpts { amend: true, ..Default::default() }).await.unwrap();
        assert!(work::last_message(p).await.unwrap().starts_with("feat: a"));
        assert_eq!(status(p).await.unwrap().files.len(), 1);
        // Descartar lo no preparado conserva lo preparado.
        std::fs::write(d.join("a.txt"), "preparado\n").unwrap();
        work::stage(p, &["a.txt".into()]).await.unwrap();
        std::fs::write(d.join("a.txt"), "encima\n").unwrap();
        work::discard_worktree(p, &["a.txt".into()]).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "preparado\n");
        assert_eq!(status(p).await.unwrap().files[0].unstaged, None);
        // Unstage.
        work::stage(p, &["a.txt".into()]).await.unwrap();
        work::unstage(p, &["a.txt".into()]).await.unwrap();
        assert_eq!(status(p).await.unwrap().files[0].staged, None);
        // Modo simple: todo.
        work::commit(p, "chore: todo", &work::CommitOpts { all: true, ..Default::default() }).await.unwrap();
        assert!(status(p).await.unwrap().files.is_empty());
        assert!(work::commit(p, "x", &work::CommitOpts { trailers: vec!["mal\nX: y".into()], ..Default::default() }).await.is_err());
        assert_eq!(work::recent_messages(p).await[0], "chore: todo");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn hooks_template_and_no_verify() {
        let d = repo("hooks");
        let p = d.to_str().unwrap();
        // Hooks al estilo husky: core.hooksPath.
        std::fs::create_dir_all(d.join(".husky")).unwrap();
        let hook = d.join(".husky/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\necho 'lint: 2 errores' >&2\necho 'detalle en stdout'\nexit 1\n").unwrap();
        StdCommand::new("chmod").arg("+x").arg(&hook).output().unwrap();
        sh(&d, &["config", "core.hooksPath", ".husky"]);
        assert_eq!(work::hooks(p).await, ["pre-commit"]);
        std::fs::write(d.join("a.txt"), "x\n").unwrap();
        let err = work::commit(p, "m", &work::CommitOpts { all: true, ..Default::default() }).await.unwrap_err().to_string();
        assert!(err.contains("lint: 2 errores") && err.contains("detalle en stdout"), "{err}");
        work::commit(p, "m", &work::CommitOpts { all: true, no_verify: true, ..Default::default() }).await.unwrap();
        // Plantilla con comentarios.
        std::fs::write(d.join(".gitmessage"), "# comentario\ntipo(ámbito): \n\nPor qué:\n").unwrap();
        sh(&d, &["config", "commit.template", ".gitmessage"]);
        assert_eq!(work::commit_template(p).await.as_deref(), Some("tipo(ámbito): \n\nPor qué:"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn ignore_untrack_and_list_ignored() {
        let d = repo("ignore");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("debug.log"), "x\n").unwrap();
        sh(&d, &["add", "debug.log"]);
        sh(&d, &["commit", "-qm", "log"]);
        std::fs::create_dir_all(d.join("build")).unwrap();
        std::fs::write(d.join("build/out.bin"), [0u8, 1, 2]).unwrap();
        work::ignore(p, "*.log", true).await.unwrap();
        work::ignore(p, "/build/", false).await.unwrap();
        work::ignore(p, "*.log", false).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join(".gitignore")).unwrap(), "*.log\n/build/\n");
        assert!(d.join("debug.log").exists(), "untrack no borra del disco");
        let st = status(p).await.unwrap();
        assert!(st.files.iter().any(|f| f.path == "debug.log" && f.staged.as_deref() == Some("D")));
        let ign = work::ignored(p).await.unwrap();
        let b = ign.iter().find(|i| i.path == "build/").expect("build ignorada");
        assert!(b.rule.as_deref().unwrap().ends_with(":2:/build/"), "{:?}", b.rule);
        assert!(work::ignore(p, "!x", false).await.is_err());
        assert!(work::ignore(p, "a\nb", false).await.is_err());
        // Plantillas.
        templates::write(&d, &["Node".into(), "macOS".into(), "Node".into()]).unwrap();
        let gi = std::fs::read_to_string(d.join(".gitignore")).unwrap();
        assert_eq!(gi.matches("# Node").count(), 1);
        assert!(gi.contains("node_modules/") && gi.contains(".DS_Store"));
        assert!(templates::write(&d, &["Cobol".into()]).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn big_and_binary_files_are_flagged() {
        let d = repo("big");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("img.bin"), [0u8, 159, 146, 150, 0, 1]).unwrap();
        sh(&d, &["add", "img.bin"]);
        sh(&d, &["commit", "-qm", "bin"]);
        std::fs::write(d.join("img.bin"), [0u8, 1, 2, 3, 0, 9]).unwrap();
        // Archivo enorme disperso (no ocupa disco) y marcado como LFS por atributo.
        let f = std::fs::File::create(d.join("video.mov")).unwrap();
        f.set_len(HUGE_FILE + 10).unwrap();
        std::fs::write(d.join(".gitattributes"), "*.mov filter=lfs diff=lfs merge=lfs -text\n").unwrap();
        let st = status(p).await.unwrap();
        assert!(st.files.iter().find(|f| f.path == "img.bin").unwrap().binary);
        let v = st.files.iter().find(|f| f.path == "video.mov").unwrap();
        assert!(v.size.unwrap() >= HUGE_FILE && v.lfs);
        let wt = diff(p, &["video.mov".into()], 100_000, DiffMode::Worktree).await.unwrap();
        assert!(wt.contains("archivo grande"), "{wt}");
        // Ejecutable de git configurable.
        assert!(runner::probe_git("/bin/ls").await.is_err());
        assert!(runner::probe_git("git").await.is_err());
        let real = String::from_utf8(StdCommand::new("sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap();
        assert!(runner::probe_git(real.trim()).await.unwrap().starts_with("git version"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn paths_are_literal_never_patterns() {
        let d = repo("literal");
        let p = d.to_str().unwrap();
        for f in ["[ab].txt", "a.txt", "*"] {
            std::fs::write(d.join(f), "v1\n").unwrap();
        }
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "base"]);
        for f in ["[ab].txt", "a.txt", "*"] {
            std::fs::write(d.join(f), "v2\n").unwrap();
        }
        std::fs::write(d.join(":!keep.log"), "x\n").unwrap();
        std::fs::write(d.join("keep.log"), "x\n").unwrap();
        std::fs::write(d.join("other.txt"), "x\n").unwrap();
        work::discard_worktree(p, &["[ab].txt".into(), ":!keep.log".into(), "*".into()]).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "v2\n", "a.txt no debía descartarse");
        assert!(d.join("other.txt").exists() && d.join("keep.log").exists(), "clean borró de más");
        assert!(!d.join(":!keep.log").exists());
        work::stage(p, &["*".into()]).await.unwrap();
        let st = status(p).await.unwrap();
        assert!(st.files.iter().all(|f| f.staged.is_none()), "nada debía quedar preparado: * ya estaba descartado");
        // Ignorar con untrack: solo lo que coincide con el patrón (escapado) y nunca globs sueltos.
        work::ignore(p, "/\\[ab\\].txt", true).await.unwrap();
        let st = status(p).await.unwrap();
        assert!(st.files.iter().any(|f| f.path == "[ab].txt" && f.staged.as_deref() == Some("D")));
        assert!(!st.files.iter().any(|f| f.path == "a.txt" && f.staged.as_deref() == Some("D")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn guards_for_conflicts_symlinks_and_fresh_repos() {
        // .gitignore como symlink: no se escribe fuera.
        let d = repo("guards");
        let p = d.to_str().unwrap();
        let outside = std::env::temp_dir().join(format!("kerbero-test-outside-{}", std::process::id()));
        std::fs::write(&outside, "original\n").unwrap();
        std::os::unix::fs::symlink(&outside, d.join(".gitignore")).unwrap();
        assert!(work::ignore(p, "x", false).await.is_err());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "original\n");
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_file(d.join(".gitignore"));
        // Conflicto: no se deja quitar de preparados ni commitear todo.
        sh(&d, &["switch", "-qc", "otra"]);
        std::fs::write(d.join("a.txt"), "otra\n").unwrap();
        sh(&d, &["commit", "-qam", "otra"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::write(d.join("a.txt"), "main\n").unwrap();
        sh(&d, &["commit", "-qam", "main"]);
        sh(&d, &["merge", "otra"]);
        assert!(work::unstage(p, &["a.txt".into()]).await.unwrap_err().to_string().contains("conflicto"));
        assert!(work::commit(p, "x", &work::CommitOpts { all: true, ..Default::default() }).await.is_err());
        assert_eq!(status(p).await.unwrap().files[0].kind, "U");
        let _ = std::fs::remove_dir_all(&d);
        // Repo sin commits: archivo preparado y luego editado (AM) se puede quitar.
        let f = std::env::temp_dir().join(format!("kerbero-test-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&f);
        std::fs::create_dir_all(&f).unwrap();
        sh(&f, &["init", "-q"]);
        std::fs::write(f.join("a"), "1\n").unwrap();
        let fp = f.to_str().unwrap();
        work::stage(fp, &["a".into()]).await.unwrap();
        std::fs::write(f.join("a"), "2\n").unwrap();
        work::unstage(fp, &["a".into()]).await.unwrap();
        assert_eq!(status(fp).await.unwrap().files[0].unstaged.as_deref(), Some("?"));
        assert_eq!(std::fs::read_to_string(f.join("a")).unwrap(), "2\n");
        let _ = std::fs::remove_dir_all(&f);
    }

    #[tokio::test]
    async fn history_show_diff_compare_tree_blame() {
        use history::*;
        let d = repo("hist");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("a.txt"), "uno\ndos\ntres\n").unwrap();
        sh(&d, &["commit", "-qam", "feat: tres lineas"]);
        std::fs::create_dir_all(d.join("src")).unwrap();
        std::fs::write(d.join("src/x.rs"), "fn x() {}\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "feat: x"]);
        sh(&d, &["tag", "v1"]);
        std::fs::write(d.join("a.txt"), "uno\nDOS\ntres\n").unwrap();
        sh(&d, &["commit", "-qam", "fix: dos"]);

        let all = log(p, &LogQuery { limit: 50, ..Default::default() }).await.unwrap();
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].subject, "fix: dos");
        assert!(all[1].refs.iter().any(|r| r == "tag: v1"));
        assert_eq!(all[3].parents.len(), 0);
        let found = log(p, &LogQuery { limit: 50, grep: Some("TRES".into()), ..Default::default() }).await.unwrap();
        assert_eq!(found.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["feat: tres lineas"]);
        let pick = log(p, &LogQuery { limit: 50, text: Some("DOS".into()), ..Default::default() }).await.unwrap();
        assert_eq!(pick.len(), 1);
        let byfile = log(p, &LogQuery { limit: 50, file: Some("src/x.rs".into()), ..Default::default() }).await.unwrap();
        assert_eq!(byfile.len(), 1);
        let page = log(p, &LogQuery { limit: 2, skip: 2, ..Default::default() }).await.unwrap();
        assert_eq!(page[0].subject, "feat: tres lineas");
        assert!(log(p, &LogQuery { limit: 5, rev: Some("--all".into()), ..Default::default() }).await.is_err());
        assert!(log(p, &LogQuery { limit: 5, author: Some("t.*(".into()), ..Default::default() }).await.is_ok());

        let c = show(p, "HEAD~1").await.unwrap();
        assert_eq!(c.subject, "feat: x");
        assert_eq!(c.files.len(), 1);
        assert_eq!((c.files[0].path.as_str(), c.files[0].status.as_str(), c.files[0].add), ("src/x.rs", "A", Some(1)));
        assert!(c.branches.iter().any(|b| b == "main") && c.tags == ["v1"]);
        let root = show(p, &all[3].hash).await.unwrap();
        assert_eq!(root.files[0].path, "a.txt");

        let dq = DiffQuery { b: Some("HEAD".into()), ..Default::default() };
        let t = diff_text(p, &dq, 100_000).await.unwrap();
        assert!(t.contains("-dos") && t.contains("+DOS"));
        let t = diff_text(p, &DiffQuery { a: Some("v1".into()), b: Some("HEAD".into()), files: vec!["a.txt".into()], ..Default::default() }, 100_000).await.unwrap();
        assert!(t.contains("+DOS"));
        let ws = diff_text(p, &DiffQuery { b: Some("HEAD".into()), context: Some(0), ..Default::default() }, 100_000).await.unwrap();
        assert!(!ws.lines().any(|l| l == " uno"), "sin contexto no hay líneas de contexto");
        assert!(diff_text(p, &DiffQuery { a: Some("x..y".into()), ..Default::default() }, 1000).await.is_err());
        let cmp = compare(p, "v1", Some("HEAD")).await.unwrap();
        assert_eq!(cmp.len(), 1);
        std::fs::write(d.join("nuevo.txt"), "w\n").unwrap();
        sh(&d, &["add", "nuevo.txt"]);
        assert!(compare(p, "HEAD", None).await.unwrap().iter().any(|f| f.path == "nuevo.txt"));
        sh(&d, &["rm", "-q", "--cached", "nuevo.txt"]);
        std::fs::remove_file(d.join("nuevo.txt")).unwrap();

        let t = tree(p, "HEAD", "").await.unwrap();
        assert_eq!(t[0].name, "src");
        assert_eq!(t[0].kind, "tree");
        assert_eq!(tree(p, "HEAD", "src").await.unwrap()[0].path, "src/x.rs");
        assert_eq!(blob_text(p, "v1", "a.txt").await.unwrap(), "uno\ndos\ntres\n");
        assert!(blob_text(p, "HEAD", "../etc/passwd").await.is_err());
        let dest = std::env::temp_dir().join(format!("kerbero-test-save-{}", std::process::id()));
        save_blob(p, "v1", "a.txt", dest.to_str().unwrap()).await.unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "uno\ndos\ntres\n");
        let _ = std::fs::remove_file(&dest);

        let b = blame(p, None, "a.txt").await.unwrap();
        assert_eq!(b.len(), 3);
        assert_eq!((b[1].text.as_str(), b[1].summary.as_str()), ("DOS", "fix: dos"));
        assert_eq!(b[0].summary, "feat: tres lineas");
        let lh = line_history(p, "a.txt", 2, 2).await.unwrap();
        assert!(lh.len() >= 2, "{:?}", lh.iter().map(|x| &x.commit.subject).collect::<Vec<_>>());
        assert_eq!(lh[0].commit.subject, "fix: dos");
        assert!(lh[0].patch.contains("+DOS"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn revert_reset_restore_reflog_and_partial_patches() {
        use history::*;
        let d = repo("undo");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("a.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n").unwrap();
        sh(&d, &["commit", "-qam", "diez"]);
        std::fs::write(d.join("a.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n9\nDIEZ\n").unwrap();
        sh(&d, &["commit", "-qam", "malo"]);
        revert(p, "HEAD").await.unwrap();
        assert!(std::fs::read_to_string(d.join("a.txt")).unwrap().ends_with("10\n"));
        assert!(work::last_message(p).await.unwrap().starts_with("Revert \"malo\""));

        // Reset duro con respaldo.
        let head = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-parse", "HEAD"]).output().unwrap().stdout).unwrap();
        let backup = reset(p, "HEAD~2", "hard").await.unwrap();
        assert_eq!(work::last_message(p).await.unwrap(), "diez");
        let saved = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-parse", &backup]).output().unwrap().stdout).unwrap();
        assert_eq!(saved, head);
        assert_eq!(backups(p).await.len(), 1);
        assert!(reset(p, "HEAD", "otro").await.is_err());
        // Reflog y rescatar una rama.
        let rl = reflog(p, 20).await.unwrap();
        assert!(rl.iter().any(|r| r.action.starts_with("reset")));
        branch_at(p, "rescate", head.trim()).await.unwrap();
        assert!(branch_at(p, "-x", "HEAD").await.is_err());
        // Restaurar un archivo desde otra revisión.
        restore_files(p, "rescate~1", &["a.txt".into()]).await.unwrap();
        assert!(std::fs::read_to_string(d.join("a.txt")).unwrap().contains("DIEZ"));
        sh(&d, &["reset", "-q", "--hard"]);

        // Parche parcial: dos cambios separados, solo se prepara el primero.
        std::fs::write(d.join("a.txt"), "UNO\n2\n3\n4\n5\n6\n7\n8\n9\nDIEZ\n").unwrap();
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n-1\n+UNO\n 2\n 3\n";
        apply_patch(p, patch, true, false).await.unwrap();
        let staged = diff_text(p, &DiffQuery { staged: true, ..Default::default() }, 100_000).await.unwrap();
        assert!(staged.contains("+UNO") && !staged.contains("DIEZ"));
        // Quitarlo de preparados (al revés sobre el índice).
        apply_patch(p, patch, true, true).await.unwrap();
        assert!(diff_text(p, &DiffQuery { staged: true, ..Default::default() }, 100_000).await.unwrap().is_empty());
        // Descartar solo ese hunk del árbol de trabajo.
        apply_patch(p, patch, false, true).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "1\n2\n3\n4\n5\n6\n7\n8\n9\nDIEZ\n");
        assert!(apply_patch(p, "diff --git a/x b/x\n--- /etc/passwd\n+++ b/x\n", true, false).await.is_err());
        assert!(apply_patch(p, "diff --git a/../x b/../x\n--- a/../x\n+++ b/../x\n", true, false).await.is_err());
        assert!(apply_patch(p, "--- a/x\n+++ b/x\n", true, false).await.is_err());
        // Una línea de contenido que empieza por "-- " (comentario SQL) no es una cabecera.
        std::fs::write(d.join("q.sql"), "-- uno\nselect 1;\n").unwrap();
        sh(&d, &["add", "q.sql"]);
        sh(&d, &["commit", "-qm", "sql"]);
        std::fs::write(d.join("q.sql"), "select 1;\n").unwrap();
        let sql = "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1 @@\n--- uno\n select 1;\n";
        apply_patch(p, sql, true, false).await.unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn history_edge_cases() {
        use history::*;
        let d = repo("histedge");
        let p = d.to_str().unwrap();
        // Rama con Unicode y tag con '+': revisiones válidas.
        sh(&d, &["branch", "feat/añadir-login"]);
        sh(&d, &["tag", "v1.0+build.5"]);
        assert!(resolve(p, "feat/añadir-login").await.is_ok());
        assert!(resolve(p, "v1.0+build.5").await.is_ok());
        assert!(resolve(p, "HEAD:a.txt").await.is_err());
        assert!(resolve(p, "a b").await.is_err());
        // Asunto con separadores raros: no desaparece ni se desalinea.
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "raro \u{1f} medio \u{1e} fin"]);
        let l = log(p, &LogQuery { limit: 10, ..Default::default() }).await.unwrap();
        assert_eq!(l.len(), 2);
        assert!(l[0].subject.starts_with("raro"));
        let c = show(p, "HEAD").await.unwrap();
        assert!(c.subject.starts_with("raro") && c.body.is_empty());
        // diff.noprefix del usuario no cambia las rutas que lee la UI.
        sh(&d, &["config", "diff.noprefix", "true"]);
        std::fs::create_dir_all(d.join("c")).unwrap();
        std::fs::write(d.join("c/main.c"), "x\n").unwrap();
        sh(&d, &["add", "."]);
        let t = diff_text(p, &DiffQuery { staged: true, ..Default::default() }, 10_000).await.unwrap();
        assert!(t.contains("+++ b/c/main.c"), "{t}");
        // Reflog con la fecha del movimiento, no la del commit.
        sh(&d, &["commit", "-qm", "main.c"]);
        let old = StdCommand::new("git")
            .arg("-C")
            .arg(&d)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "viejo"])
            .env("GIT_COMMITTER_DATE", "2001-01-01T00:00:00")
            .output()
            .unwrap();
        assert!(old.status.success());
        sh(&d, &["checkout", "-q", "HEAD~1"]);
        sh(&d, &["checkout", "-q", "HEAD@{1}"]);
        let rl = reflog(p, 5).await.unwrap();
        assert!(rl[0].at > 1_700_000_000, "{:?}", rl.iter().map(|r| (&r.action, r.at)).collect::<Vec<_>>());
        // En HEAD separado, "(HEAD detached …)" no es una rama.
        assert!(show(p, "HEAD").await.unwrap().branches.iter().all(|b| !b.starts_with('(')));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn branches_tags_ff_and_stale() {
        use refs::*;
        let (d, remote) = repo_with_remote("refs");
        let p = d.to_str().unwrap();
        create_branch(p, "feat/x", None, false).await.unwrap();
        assert!(create_branch(p, "-x", None, false).await.is_err());
        assert!(create_branch(p, "a..b", None, false).await.is_err());
        rename_branch(p, "feat/x", "feat/y").await.unwrap();
        let r = refs(p).await.unwrap();
        assert!(r.branches.iter().any(|b| b.name == "feat/y" && !b.remote));
        assert!(r.branches.iter().any(|b| b.name == "origin/main" && b.remote));
        assert!(r.branches.iter().any(|b| b.name == "main" && b.current && b.upstream.as_deref() == Some("origin/main")));
        assert_eq!(r.default_branch.as_deref(), Some("main"));
        // Tags anotado y ligero, push y borrado remoto.
        create_tag(p, "v1", "HEAD", Some("primera")).await.unwrap();
        create_tag(p, "ligero", "HEAD", None).await.unwrap();
        let r = refs(p).await.unwrap();
        assert!(r.tags.iter().any(|t| t.name == "v1" && t.annotated && t.message == "primera"));
        assert!(r.tags.iter().any(|t| t.name == "ligero" && !t.annotated));
        push_tag(p, "origin", "v1", false).await.unwrap();
        let rt = StdCommand::new("git").arg("-C").arg(&remote).arg("tag").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&rt.stdout).trim(), "v1");
        push_tag(p, "origin", "v1", true).await.unwrap();
        delete_tag(p, "ligero").await.unwrap();
        // Fast-forward de otra rama sin cambiarse: feat/y sigue a origin/feat/y que avanzó.
        sh(&d, &["push", "-q", "-u", "origin", "feat/y"]);
        let other = clone_of(&remote, "refs-other");
        sh(&other, &["switch", "-q", "feat/y"]);
        sh(&other, &["commit", "-q", "--allow-empty", "-m", "remoto"]);
        sh(&other, &["push", "-q"]);
        fast_forward(p, "feat/y").await.unwrap();
        let tip = StdCommand::new("git").arg("-C").arg(&d).args(["log", "-1", "--format=%s", "feat/y"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&tip.stdout).trim(), "remoto");
        assert!(fast_forward(p, "main").await.is_err(), "la actual se actualiza con pull");
        // Ramas obsoletas: una fusionada y otra cuyo remoto se borró.
        // "hecha" tiene un commit propio que luego se fusiona en main; "recien" está en el mismo
        // commit que main (recién creada) y no debe sugerirse.
        create_branch(p, "hecha", None, true).await.unwrap();
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "trabajo"]);
        sh(&d, &["switch", "-q", "main"]);
        sh(&d, &["merge", "-q", "--no-ff", "-m", "merge hecha", "hecha"]);
        create_branch(p, "recien", None, false).await.unwrap();
        sh(&d, &["push", "-q", "-u", "origin", "feat/y"]);
        delete_remote_branch(p, "origin", "feat/y").await.unwrap();
        sh(&d, &["fetch", "-q", "--prune"]);
        let stale = stale_branches(p).await.unwrap();
        assert!(stale.iter().any(|s| s.name == "hecha" && s.reason == "merged"));
        assert!(stale.iter().any(|s| s.name == "feat/y" && s.reason == "gone"));
        assert!(stale.iter().all(|s| s.name != "main"));
        assert!(stale.iter().all(|s| s.name != "recien"));
        assert!(delete_branch(p, "feat/y", false).await.is_err(), "no fusionada: pide forzar");
        delete_branch(p, "feat/y", true).await.unwrap();
        // checkout de rama remota crea la local con tracking.
        sh(&other, &["switch", "-q", "-c", "nueva"]);
        sh(&other, &["push", "-q", "-u", "origin", "nueva"]);
        sh(&d, &["fetch", "-q"]);
        checkout_remote(p, "origin/nueva").await.unwrap();
        assert_eq!(status(p).await.unwrap().upstream.as_deref(), Some("origin/nueva"));
        set_upstream(p, "nueva", None).await.unwrap();
        assert_eq!(status(p).await.unwrap().upstream, None);
        for x in [&d, &remote, &other] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn stash_full_cycle_and_snapshot() {
        use refs::*;
        let d = repo("stash2");
        let p = d.to_str().unwrap();
        assert!(stash_push(p, &StashPush::default()).await.is_err(), "sin cambios");
        std::fs::write(d.join("a.txt"), "cambio\n").unwrap();
        std::fs::write(d.join("nuevo.txt"), "n\n").unwrap();
        stash_push(p, &StashPush { message: Some("mi stash".into()), include_untracked: true, ..Default::default() }).await.unwrap();
        assert!(status(p).await.unwrap().files.is_empty());
        let l = stash_list(p).await.unwrap();
        assert_eq!(l.len(), 1);
        assert_eq!((l[0].message.as_str(), l[0].branch.as_deref(), l[0].files), ("On main: mi stash", Some("main"), 2));
        let show = stash_show(p, 0, None).await.unwrap();
        assert!(show.contains("+cambio") && show.contains("nuevo.txt"));
        // Traer un solo archivo (sin seguimiento → desde ^3).
        stash_apply_file(p, 0, None, "nuevo.txt").await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("nuevo.txt")).unwrap(), "n\n");
        std::fs::remove_file(d.join("nuevo.txt")).unwrap();
        stash_rename(p, 0, None, "renombrado").await.unwrap();
        let l = stash_list(p).await.unwrap();
        assert_eq!((l.len(), l[0].message.as_str()), (1, "renombrado"));
        stash_apply(p, 0, None, true, false).await.unwrap();
        assert!(stash_list(p).await.unwrap().is_empty());
        assert_eq!(status(p).await.unwrap().files.len(), 2);
        // Snapshot: copia en la lista sin tocar el árbol.
        assert!(stash_snapshot(p, "kerbero: antes del agente", false).await.unwrap());
        assert_eq!(status(p).await.unwrap().files.len(), 2);
        assert_eq!(stash_list(p).await.unwrap()[0].message, "kerbero: antes del agente");
        // La copia incluye los archivos nuevos (nuevo.txt) y no limpió nada.
        assert!(stash_show(p, 0, None).await.unwrap().contains("nuevo.txt"));
        assert!(d.join("nuevo.txt").exists());
        // Por hash: aunque otro stash se meta arriba, se opera el correcto.
        let target = stash_list(p).await.unwrap()[0].hash.clone();
        std::fs::write(d.join("a.txt"), "otro\n").unwrap();
        assert!(stash_snapshot(p, "encima", true).await.unwrap());
        stash_drop(p, 0, Some(&target)).await.unwrap();
        let l = stash_list(p).await.unwrap();
        assert_eq!((l.len(), l[0].message.as_str()), (1, "encima"));
        assert!(stash_drop(p, 0, Some("0000000000000000000000000000000000000000")).await.is_err());
        stash_drop(p, 0, None).await.unwrap();
        assert!(stash_drop(p, 3, None).await.is_err());
        // Solo archivos nuevos: también hay copia.
        sh(&d, &["checkout", "-q", "--", "a.txt"]);
        assert!(stash_snapshot(p, "solo nuevos", true).await.unwrap());
        // Ocupado: sin esperar, falla en lugar de bloquear.
        let g = lock(p).await;
        assert!(stash_snapshot(p, "x", false).await.is_err());
        drop(g);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn worktrees_add_list_lock_remove_and_setup() {
        use refs::*;
        let d = repo("wt");
        let p = d.to_str().unwrap();
        let dir = worktree_add(p, &WorktreeAdd { branch: "feat/wt".into(), new_branch: true, ..Default::default() }).await.unwrap();
        assert!(dir.ends_with("kerbero-test-wt-".to_string().as_str()) || dir.contains(".worktrees/feat-wt"));
        let list = worktrees(p).await.unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].main && list[0].current);
        assert_eq!(list[1].branch.as_deref(), Some("feat/wt"));
        assert_eq!(list[1].dirty, Some(0));
        let s = summary(&dir).await;
        assert!(s.is_worktree);
        assert!(!summary(p).await.is_worktree);
        // La rama abierta en el worktree aparece con su carpeta.
        assert!(refs(p).await.unwrap().branches.iter().any(|b| b.name == "feat/wt" && b.worktree.is_some()));
        // Comandos de preparación.
        run_setup(&dir, "# comentario\necho hola > listo.txt\n").await.unwrap();
        assert!(Path::new(&dir).join("listo.txt").exists());
        assert!(run_setup(&dir, "false").await.is_err());
        worktree_lock(p, &dir, true, Some("en uso")).await.unwrap();
        assert_eq!(worktrees(p).await.unwrap()[1].locked.as_deref(), Some("en uso"));
        worktree_lock(p, &dir, false, None).await.unwrap();
        assert!(worktree_remove(p, &dir, false).await.is_err(), "tiene listo.txt sin seguimiento");
        worktree_remove(p, &dir, true).await.unwrap();
        assert_eq!(worktrees(p).await.unwrap().len(), 1);
        assert!(!Path::new(&dir).parent().unwrap().exists(), "la carpeta .worktrees vacía se borra");
        assert!(worktree_remove(p, p, true).await.is_err(), "el principal no se quita");
        assert!(worktree_add(p, &WorktreeAdd { branch: "nope".into(), ..Default::default() }).await.is_err());
        let _ = std::fs::remove_dir_all(Path::new(&dir).parent().unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn graph_pages_filters_and_markers() {
        use graph::*;
        let (d, remote) = repo_with_remote("graph");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-q", "-c", "feat"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "f1"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "f2"]);
        sh(&d, &["switch", "-q", "main"]);
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "m1"]);
        sh(&d, &["merge", "-q", "--no-ff", "-m", "merge feat", "feat"]);
        // Un commit por enviar y un stash.
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "local"]);
        std::fs::write(d.join("a.txt"), "wip\n").unwrap();
        sh(&d, &["stash", "-q"]);
        std::fs::write(d.join("a.txt"), "wip2\n").unwrap();

        let g = graph(p, &GraphQuery { limit: 100, wip: true, ..Default::default() }).await.unwrap();
        assert!(g.rows[0].wip, "fila de cambios sin commitear arriba");
        let subj = |r: &GraphRow| r.commit.as_ref().map(|c| c.subject.clone()).unwrap_or_default();
        assert_eq!(subj(&g.rows[1]), "local");
        assert!(g.rows[1].ahead && g.rows[1].head);
        assert_eq!(g.rows[1].stashes, ["stash@{0}"]);
        assert!(g.width >= 2, "la rama feat abre una segunda columna");
        let f1 = g.rows.iter().find(|r| subj(r) == "f1").unwrap();
        let m1 = g.rows.iter().find(|r| subj(r) == "m1").unwrap();
        assert_ne!(f1.col, m1.col);
        // Paginación estable: la segunda página conserva columnas.
        let p1 = graph(p, &GraphQuery { limit: 3, ..Default::default() }).await.unwrap();
        let p2 = graph(p, &GraphQuery { skip: 3, limit: 3, ..Default::default() }).await.unwrap();
        assert!(p1.more);
        let full = graph(p, &GraphQuery { limit: 100, ..Default::default() }).await.unwrap();
        assert_eq!(subj(&p2.rows[0]), subj(&full.rows[3]));
        assert_eq!(p2.rows[0].col, full.rows[3].col);
        // Filtros: solo primer padre oculta f1/f2.
        let fp = graph(p, &GraphQuery { limit: 100, first_parent: true, only: vec!["main".into()], ..Default::default() }).await.unwrap();
        // Solo primer padre: ningún carril queda colgando (ancho 1).
        assert_eq!(fp.width, 1);
        // Por autor: sin carriles infinitos.
        let by = graph(p, &GraphQuery { limit: 100, author: Some("t".into()), ..Default::default() }).await.unwrap();
        assert!(by.width <= 2, "ancho {}", by.width);
        // Ocultar la rama actual la oculta de verdad.
        let hid = graph(p, &GraphQuery { limit: 100, hide: vec!["main".into()], ..Default::default() }).await.unwrap();
        assert!(!hid.rows.iter().any(|r| subj(r) == "local"));
        assert!(!fp.rows.iter().any(|r| subj(r) == "f1"));
        let only = graph(p, &GraphQuery { limit: 100, only: vec!["feat".into()], ..Default::default() }).await.unwrap();
        assert_eq!(subj(&only.rows[0]), "f2");
        assert!(graph(p, &GraphQuery { limit: 5, only: vec!["--all".into()], ..Default::default() }).await.is_err());
        for x in [&d, &remote] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn cherry_pick_and_squash() {
        use graph::*;
        let d = repo("pick");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-q", "-c", "otra"]);
        std::fs::write(d.join("x.txt"), "x\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "x"]);
        std::fs::write(d.join("y.txt"), "y\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "y"]);
        let shas: Vec<String> = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-list", "-n", "2", "HEAD"]).output().unwrap().stdout)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        sh(&d, &["switch", "-q", "main"]);
        // Selección en orden inverso: se aplica del más viejo al más nuevo.
        cherry_pick(p, &shas, true, false).await.unwrap();
        assert!(d.join("x.txt").exists() && d.join("y.txt").exists());
        assert!(work::last_message(p).await.unwrap().contains("cherry picked from commit"));
        // Ya en la rama: se rechaza en lugar de dejar un cherry-pick vacío a medias.
        assert!(cherry_pick(p, &["HEAD".into()], true, false).await.unwrap_err().to_string().contains("ya están"));
        // Padre e hijo con la misma fecha: igual se aplica primero el padre.
        sh(&d, &["switch", "-q", "-c", "mismo-seg"]);
        for (f, m) in [("p.txt", "padre"), ("h.txt", "hijo")] {
            std::fs::write(d.join(f), "1\n").unwrap();
            sh(&d, &["add", "."]);
            let out = StdCommand::new("git")
                .arg("-C")
                .arg(&d)
                .args(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", m])
                .env("GIT_COMMITTER_DATE", "2020-01-01T00:00:00")
                .env("GIT_AUTHOR_DATE", "2020-01-01T00:00:00")
                .output()
                .unwrap();
            assert!(out.status.success());
        }
        let two: Vec<String> = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-list", "-n", "2", "HEAD"]).output().unwrap().stdout)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        sh(&d, &["switch", "-q", "main"]);
        cherry_pick(p, &[two[0].clone(), two[1].clone()], false, false).await.unwrap();
        assert!(status(p).await.unwrap().op_state.is_none());
        sh(&d, &["reset", "-q", "--hard", "HEAD~2"]);
        // Squash de los dos últimos (y, x) en uno.
        let top: Vec<String> = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-list", "-n", "2", "HEAD"]).output().unwrap().stdout)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        let backup = squash(p, &top, "feat: x e y", false).await.unwrap();
        assert!(backup.starts_with("refs/kerbero/backup/"));
        let log = StdCommand::new("git").arg("-C").arg(&d).args(["log", "--format=%s"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&log.stdout).lines().collect::<Vec<_>>(), ["feat: x e y", "base"]);
        assert!(d.join("x.txt").exists() && d.join("y.txt").exists());
        // No seguidos / sin HEAD / con el primer commit: rechazados.
        let all: Vec<String> = String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-list", "HEAD"]).output().unwrap().stdout)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert!(squash(p, &all, "x", false).await.is_err(), "incluye el primer commit");
        assert!(squash(p, &[all[1].clone()], "x", false).await.is_err(), "uno solo");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Repo con conflicto preparado: main y "otra" cambian la misma línea de a.txt.
    fn conflicting(name: &str) -> PathBuf {
        let d = repo(name);
        sh(&d, &["switch", "-qc", "otra"]);
        std::fs::write(d.join("a.txt"), "otra\n").unwrap();
        sh(&d, &["commit", "-qam", "otra"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::write(d.join("a.txt"), "main\n").unwrap();
        sh(&d, &["commit", "-qam", "main"]);
        d
    }

    #[tokio::test]
    async fn merge_predict_and_resolve() {
        use merge::*;
        let d = conflicting("mergeres");
        let p = d.to_str().unwrap();
        let pr = predict(p, "otra").await.unwrap();
        assert!(!pr.clean && pr.files == ["a.txt"]);
        // Sin conflicto (rama que solo agrega un archivo) y avance rápido.
        sh(&d, &["switch", "-qc", "limpia", "main"]);
        std::fs::write(d.join("b.txt"), "b\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "b"]);
        sh(&d, &["switch", "-q", "main"]);
        let pr = predict(p, "limpia").await.unwrap();
        assert!(pr.clean && pr.fast_forward);
        // Merge con conflicto → archivo con XY y tres versiones.
        assert!(merge(p, "otra", &MergeOpts { mode: "no-ff".into(), ..Default::default() }).await.is_err());
        let st = status(p).await.unwrap();
        assert_eq!(st.op_state.as_deref(), Some("merge"));
        assert_eq!(st.files[0].conflict.as_deref(), Some("UU"));
        let c = conflict_file(p, "a.txt").await.unwrap();
        assert_eq!((c.base.as_deref(), c.ours.as_deref(), c.theirs.as_deref()), (Some("base\n"), Some("main\n"), Some("otra\n")));
        assert!(c.worktree.unwrap().contains("<<<<<<<"));
        // Marcar como resuelto con marcadores: rechazado; con contenido: OK.
        assert!(resolve_conflict(p, "a.txt", "mark", None).await.is_err());
        assert!(resolve_conflict(p, "a.txt", "content", Some("<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n")).await.is_err());
        resolve_conflict(p, "a.txt", "content", Some("main y otra\n")).await.unwrap();
        op_action(p, "continue").await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "main y otra\n");
        assert!(status(p).await.unwrap().op_state.is_none());
        // Merge sin conflicto en modo squash: deja los cambios preparados.
        merge(p, "limpia", &MergeOpts { mode: "squash".into(), ..Default::default() }).await.unwrap();
        assert!(status(p).await.unwrap().files.iter().any(|f| f.path == "b.txt" && f.staged.is_some()));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn resolve_with_theirs_on_rebase_and_delete_conflict() {
        use merge::*;
        let d = conflicting("rebaseres");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-q", "otra"]);
        assert!(rebase(p, "main", &RebaseOpts::default()).await.is_err());
        let c = conflict_file(p, "a.txt").await.unwrap();
        assert!(c.ours_label.contains("base"));
        // En rebase, "theirs" es tu commit (otra).
        resolve_conflict(p, "a.txt", "theirs", None).await.unwrap();
        op_action(p, "continue").await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "otra\n");
        let _ = std::fs::remove_dir_all(&d);
        // Borrado contra modificación: resolver borrando.
        let d = repo("delconf");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-qc", "borra"]);
        sh(&d, &["rm", "-q", "a.txt"]);
        sh(&d, &["commit", "-qm", "borra"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::write(d.join("a.txt"), "cambio\n").unwrap();
        sh(&d, &["commit", "-qam", "cambio"]);
        assert!(merge(p, "borra", &MergeOpts::default()).await.is_err());
        let st = status(p).await.unwrap();
        assert_eq!(st.files[0].conflict.as_deref(), Some("UD"));
        resolve_conflict(p, "a.txt", "theirs", None).await.unwrap();
        op_action(p, "continue").await.unwrap();
        assert!(!d.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn interactive_rebase_onto_bisect_and_orig() {
        use merge::*;
        let d = repo("irebase");
        let p = d.to_str().unwrap();
        for n in ["uno", "dos", "tres", "cuatro"] {
            std::fs::write(d.join(format!("{n}.txt")), format!("{n}\n")).unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", n]);
        }
        let plan = rebase_plan(p, "HEAD~4").await.unwrap();
        assert_eq!(plan.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["uno", "dos", "tres", "cuatro"]);
        // Reordenar, reword, squash con mensaje, drop.
        let todo = vec![
            TodoItem { action: "pick".into(), hash: plan[1].hash.clone(), message: None },
            TodoItem { action: "reword".into(), hash: plan[0].hash.clone(), message: Some("uno: con 'comillas' y $HOME".into()) },
            TodoItem { action: "squash".into(), hash: plan[2].hash.clone(), message: Some("uno y tres".into()) },
            TodoItem { action: "drop".into(), hash: plan[3].hash.clone(), message: None },
        ];
        rebase_interactive(p, "HEAD~4", &todo).await.unwrap();
        let log = StdCommand::new("git").arg("-C").arg(&d).args(["log", "--format=%s"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&log.stdout).lines().collect::<Vec<_>>(), ["uno y tres", "dos", "base"]);
        assert!(!d.join("cuatro.txt").exists() && d.join("tres.txt").exists());
        // Plan desfasado: rechazado.
        assert!(rebase_interactive(p, "HEAD~2", &todo).await.is_err());
        // rebase --onto: mover "dos" sobre base dejando fuera "uno y tres".
        sh(&d, &["switch", "-qc", "solo-dos", "HEAD~1"]);
        rebase_onto(p, "HEAD~1", "HEAD~1").await.unwrap();
        // Bisect: encuentra el commit malo.
        sh(&d, &["switch", "-q", "main"]);
        for n in 1..=6 {
            std::fs::write(d.join("n.txt"), format!("{n}\n")).unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", &format!("n{n}")]);
        }
        // "malo" = n.txt >= 4
        bisect_start(p, "HEAD", "HEAD~6").await.unwrap();
        let mut culprit = None;
        for _ in 0..10 {
            let v: u32 = std::fs::read_to_string(d.join("n.txt")).unwrap_or("0".into()).trim().parse().unwrap_or(0);
            let out = bisect_mark(p, if v >= 4 { "bad" } else { "good" }).await.unwrap();
            if out.starts_with("Encontrado") {
                culprit = Some(out);
                break;
            }
        }
        let st = bisect_state(p).await.unwrap();
        assert!(st.active && culprit.is_some());
        let n4 = StdCommand::new("git").arg("-C").arg(&d).args(["log", "--format=%H", "--grep=^n4$", "main"]).output().unwrap();
        assert!(culprit.unwrap().contains(String::from_utf8_lossy(&n4.stdout).trim()));
        op_action(p, "abort").await.unwrap();
        assert!(!bisect_state(p).await.unwrap().active);
        // .orig
        std::fs::write(d.join("x.orig"), "x").unwrap();
        assert_eq!(orig_files(p).await.unwrap(), ["x.orig"]);
        assert_eq!(clean_orig(p).await.unwrap(), 1);
        assert!(!d.join("x.orig").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn undo_and_redo_last_action() {
        use crate::undo;
        let d = repo("undo2");
        let p = d.to_str().unwrap();
        let head = || String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-parse", "HEAD"]).output().unwrap().stdout).unwrap();
        let none = serde_json::json!({});
        // Commit → deshacer deja los cambios preparados; rehacer vuelve al commit.
        let before = head();
        std::fs::write(d.join("a.txt"), "cambio\n").unwrap();
        let b = undo::before(p, "git.commitIndex", &none).await;
        work::commit(p, "c", &work::CommitOpts { all: true, ..Default::default() }).await.unwrap();
        undo::record(p, "git.commitIndex", &none, b).await;
        let after = head();
        assert_eq!(undo::info(p).await.undo.as_deref(), Some("commit"));
        undo::undo(p).await.unwrap();
        assert_eq!(head(), before);
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "cambio\n");
        assert_eq!(undo::info(p).await.redo.as_deref(), Some("commit"));
        undo::redo(p).await.unwrap();
        assert_eq!(head(), after);
        // Cambio de rama.
        sh(&d, &["branch", "otra"]);
        let b = undo::before(p, "git.switch", &none).await;
        switch(p, "otra", false).await.unwrap();
        undo::record(p, "git.switch", &none, b).await;
        undo::undo(p).await.unwrap();
        assert_eq!(status(p).await.unwrap().branch.as_deref(), Some("main"));
        // Borrado de rama.
        let args = serde_json::json!({ "name": "otra" });
        let b = undo::before(p, "git.branchDelete", &args).await;
        refs::delete_branch(p, "otra", true).await.unwrap();
        undo::record(p, "git.branchDelete", &args, b).await;
        undo::undo(p).await.unwrap();
        assert!(refs::refs(p).await.unwrap().branches.iter().any(|b| b.name == "otra"));
        // Descartar (incluido un archivo nuevo) y recuperar.
        std::fs::write(d.join("a.txt"), "perdido\n").unwrap();
        std::fs::write(d.join("nuevo.txt"), "nuevo\n").unwrap();
        // Otro cambio que NO se descarta: deshacer no debe chocar con él.
        std::fs::write(d.join("queda.txt"), "queda\n").unwrap();
        let dargs = serde_json::json!({ "files": ["a.txt", "nuevo.txt"] });
        let b = undo::before(p, "git.discard", &dargs).await;
        discard(p, &["a.txt".into(), "nuevo.txt".into()]).await.unwrap();
        undo::record(p, "git.discard", &dargs, b).await;
        assert!(!d.join("nuevo.txt").exists());
        undo::undo(p).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "perdido\n");
        assert!(d.join("nuevo.txt").exists());
        assert_eq!(std::fs::read_to_string(d.join("queda.txt")).unwrap(), "queda\n");
        assert!(undo::info(p).await.redo.is_none(), "rehacer un descarte no se ofrece");
        // Reset --mixed y --hard (con cambios sin commitear) se deshacen sin perder nada.
        sh(&d, &["checkout", "-q", "--", "a.txt"]);
        std::fs::remove_file(d.join("nuevo.txt")).unwrap();
        std::fs::remove_file(d.join("queda.txt")).unwrap();
        let tip = head();
        let margs = serde_json::json!({ "mode": "mixed" });
        let b = undo::before(p, "git.reset", &margs).await;
        history::reset(p, "HEAD~1", "mixed").await.unwrap();
        undo::record(p, "git.reset", &margs, b).await;
        undo::undo(p).await.unwrap();
        assert_eq!(head(), tip);
        assert!(status(p).await.unwrap().files.is_empty());
        std::fs::write(d.join("a.txt"), "sin commitear\n").unwrap();
        let hargs = serde_json::json!({ "mode": "hard" });
        let b = undo::before(p, "git.reset", &hargs).await;
        history::reset(p, "HEAD~1", "hard").await.unwrap();
        undo::record(p, "git.reset", &hargs, b).await;
        undo::undo(p).await.unwrap();
        assert_eq!(head(), tip);
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "sin commitear\n");
        sh(&d, &["checkout", "-q", "--", "a.txt"]);
        // Commit con push: no se ofrece deshacer.
        let pargs = serde_json::json!({ "push": true });
        let b = undo::before(p, "git.commitIndex", &pargs).await;
        std::fs::write(d.join("a.txt"), "y\n").unwrap();
        work::commit(p, "y", &work::CommitOpts { all: true, ..Default::default() }).await.unwrap();
        undo::record(p, "git.commitIndex", &pargs, b).await;
        assert!(undo::info(p).await.undo.is_none());
        // Si el repo cambió después, no se deshace.
        let b = undo::before(p, "git.commitIndex", &none).await;
        std::fs::write(d.join("a.txt"), "x\n").unwrap();
        work::commit(p, "x", &work::CommitOpts { all: true, ..Default::default() }).await.unwrap();
        undo::record(p, "git.commitIndex", &none, b).await;
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "por fuera"]);
        assert!(undo::info(p).await.undo.is_none(), "obsoleto: ya no se ofrece");
        assert!(undo::undo(p).await.is_err());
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

    #[tokio::test]
    async fn commit_composer_splits_hunks_without_touching_worktree() {
        let d = repo("compose");
        let p = d.to_str().unwrap();
        let body: String = (1..=30).map(|i| format!("l{i}\n")).collect();
        std::fs::write(d.join("a.txt"), &body).unwrap();
        std::fs::write(d.join("d.txt"), "borrar\n").unwrap();
        std::fs::write(d.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "datos"]);
        let base = read(p, &["rev-parse", "HEAD"]).await.unwrap().trim().to_string();
        // Dos hunks en a.txt, un borrado, un binario y un archivo nuevo sin seguimiento.
        let edited = body.replace("l1\n", "L1\n").replace("l30\n", "L30\nl31\n");
        std::fs::write(d.join("a.txt"), &edited).unwrap();
        std::fs::remove_file(d.join("d.txt")).unwrap();
        std::fs::write(d.join("bin.dat"), [9u8, 0, 9]).unwrap();
        std::fs::write(d.join("nuevo.txt"), "hola\n").unwrap();
        // Además algo preparado: el Composer trabaja sobre todo (preparado o no).
        sh(&d, &["add", "bin.dat"]);
        let u = compose::units(p).await.unwrap();
        let ids = |f: &str| u.units.iter().filter(|x| x.file == f).map(|x| x.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids("a.txt").len(), 2, "{:?}", u.units);
        assert_eq!(u.units.iter().find(|x| x.file == "bin.dat").unwrap().label, "binario");
        let a = ids("a.txt");
        let snapshot = |f: &str| std::fs::read(d.join(f)).ok();
        let before: Vec<_> = ["a.txt", "bin.dat", "nuevo.txt", "d.txt"].iter().map(|f| snapshot(f)).collect();
        let groups = vec![
            compose::Group { message: "feat: primero".into(), units: vec![a[0].clone(), ids("nuevo.txt")[0].clone()] },
            compose::Group { message: "chore: borrar d".into(), units: ids("d.txt") },
        ];
        // Unidad repetida o desconocida: no se toca nada.
        let bad = vec![compose::Group { message: "x".into(), units: vec![a[0].clone(), a[0].clone()] }];
        assert!(compose::apply(p, &u.fingerprint, &bad).await.is_err());
        assert!(compose::apply(p, "otro", &groups).await.is_err(), "huella vieja");
        assert_eq!(read(p, &["rev-parse", "HEAD"]).await.unwrap().trim(), base);
        // Deshacer vuelve a la base dejando lo commiteado preparado.
        let none = serde_json::json!({});
        let b = crate::undo::before(p, "git.composeApply", &none).await;
        let r = compose::apply(p, &u.fingerprint, &groups).await.unwrap();
        crate::undo::record(p, "git.composeApply", &none, b).await;
        assert_eq!((r.commits, r.left), (2, 2));
        let after: Vec<_> = ["a.txt", "bin.dat", "nuevo.txt", "d.txt"].iter().map(|f| snapshot(f)).collect();
        assert_eq!(before, after, "el árbol de trabajo no cambia");
        let first = read(p, &["show", "HEAD~1:a.txt"]).await.unwrap();
        assert!(first.starts_with("L1\n") && first.ends_with("l30\n"), "solo el primer hunk: {first}");
        assert_eq!(read(p, &["show", "HEAD~1:nuevo.txt"]).await.unwrap(), "hola\n");
        assert!(read(p, &["cat-file", "-e", "HEAD:d.txt"]).await.is_err());
        assert_eq!(read(p, &["log", "-1", "--format=%s"]).await.unwrap().trim(), "chore: borrar d");
        // Queda pendiente el segundo hunk y el binario, sin preparar.
        let st = status(p).await.unwrap();
        let mut left: Vec<_> = st.files.iter().map(|f| f.path.clone()).collect();
        left.sort();
        assert_eq!(left, ["a.txt", "bin.dat"]);
        assert!(read(p, &["show-ref", "--verify", &r.backup]).await.is_ok());
        crate::undo::undo(p).await.unwrap();
        assert_eq!(read(p, &["rev-parse", "HEAD"]).await.unwrap().trim(), base);
        let after: Vec<_> = ["a.txt", "bin.dat", "nuevo.txt", "d.txt"].iter().map(|f| snapshot(f)).collect();
        assert_eq!(before, after);
        // El índice vuelve a como estaba: solo bin.dat preparado.
        let staged = read(p, &["diff", "--cached", "--name-only"]).await.unwrap();
        assert_eq!(staged.trim(), "bin.dat");
        // Rehacer: vuelven los commits y el índice queda igual a ellos (nada preparado al revés).
        crate::undo::redo(p).await.unwrap();
        assert_eq!(read(p, &["rev-parse", "HEAD"]).await.unwrap().trim(), r.tip);
        assert!(read(p, &["diff", "--cached", "--quiet"]).await.is_ok(), "índice = commits compuestos");
        // Y deshacer otra vez restaura de nuevo el índice de antes.
        crate::undo::undo(p).await.unwrap();
        assert_eq!(read(p, &["diff", "--cached", "--name-only"]).await.unwrap().trim(), "bin.dat");
        crate::undo::redo(p).await.unwrap();
        let after: Vec<_> = ["a.txt", "bin.dat", "nuevo.txt", "d.txt"].iter().map(|f| snapshot(f)).collect();
        assert_eq!(before, after);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn ai_range_and_review_input() {
        let d = repo("airange");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-qc", "tema"]);
        std::fs::write(d.join("a.txt"), "base\nnueva\n").unwrap();
        sh(&d, &["commit", "-qam", "agrega línea"]);
        let r = aictx::range(p, None, None).await.unwrap();
        assert_eq!((r.base.as_str(), r.commits), ("main", 1));
        let ri = aictx::review_input(p, &r, 100_000).await.unwrap();
        assert!(ri.text.contains("[2]+nueva"), "{}", ri.text);
        assert_eq!(ri.files.get("a.txt"), Some(&vec![(1, 2)]));
        let ci = aictx::commit_input(p, "HEAD", 60_000).await.unwrap();
        assert!(ci.contains("agrega línea") && ci.contains("+nueva"));
        assert!(aictx::commit_input(p, "--output=/tmp/x", 100).await.is_err());
        let ctx = aictx::agent_context(p, 5_000).await;
        assert!(ctx.contains("Rama: tema") && ctx.contains("agrega línea"));
        // Rama publicada: su rama remota no tiene diferencias; con «rama principal primero»
        // la base es main.
        let remote = d.with_extension("remote.git");
        let _ = std::fs::remove_dir_all(&remote);
        sh(&d, &["init", "-q", "--bare", remote.to_str().unwrap()]);
        sh(&d, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&d, &["push", "-q", "-u", "origin", "tema"]);
        let up = aictx::range(p, None, None).await.unwrap();
        assert_eq!((up.base.as_str(), up.commits), ("origin/tema", 0));
        let main = aictx::range_with(p, None, None, true).await.unwrap();
        assert_eq!((main.base.as_str(), main.commits), ("main", 1));
        let _ = std::fs::remove_dir_all(&remote);
        // Base sin historia común.
        sh(&d, &["switch", "-q", "--orphan", "solo"]);
        std::fs::write(d.join("z.txt"), "z\n").unwrap();
        sh(&d, &["add", "z.txt"]);
        sh(&d, &["commit", "-qm", "z"]);
        assert!(aictx::range(p, Some("main"), None).await.is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn phase6_edge_cases() {
        use merge::*;
        // ff + «no crear el commit»: queda un merge preparado (no un avance silencioso).
        let d = repo("p6ff");
        let p = d.to_str().unwrap();
        sh(&d, &["switch", "-qc", "ade"]);
        std::fs::write(d.join("b.txt"), "b\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "b"]);
        sh(&d, &["switch", "-q", "main"]);
        let head0 = read(p, &["rev-parse", "HEAD"]).await.unwrap();
        merge(p, "ade", &MergeOpts { mode: "ff".into(), no_commit: true, ..Default::default() }).await.unwrap();
        assert_eq!(status(p).await.unwrap().op_state.as_deref(), Some("merge"));
        assert_eq!(read(p, &["rev-parse", "HEAD"]).await.unwrap(), head0, "HEAD no avanzó");
        op_action(p, "abort").await.unwrap();
        assert!(merge(p, "ade", &MergeOpts { mode: "ff-only".into(), no_commit: true, ..Default::default() }).await.is_err());

        // Reword de un commit vacío.
        sh(&d, &["commit", "-q", "--allow-empty", "-m", "vacío"]);
        let plan = rebase_plan(p, "HEAD~1").await.unwrap();
        let todo = vec![TodoItem { action: "reword".into(), hash: plan[0].hash.clone(), message: Some("vacío renombrado".into()) }];
        rebase_interactive(p, "HEAD~1", &todo).await.unwrap();
        assert_eq!(read(p, &["log", "-1", "--format=%s"]).await.unwrap().trim(), "vacío renombrado");

        // Bisect que termina con solo commits omitidos.
        for n in 0..3 {
            std::fs::write(d.join("c.txt"), format!("{n}\n")).unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", &format!("c{n}")]);
        }
        bisect_start(p, "HEAD", "HEAD~3").await.unwrap();
        assert!(bisect_state(p).await.unwrap().active);
        let mut last = String::new();
        for _ in 0..4 {
            match bisect_mark(p, "skip").await {
                Ok(o) => {
                    last = o;
                    if last.contains("Solo quedan commits omitidos") {
                        break;
                    }
                }
                Err(e) => panic!("skip: {e:#}"),
            }
        }
        assert!(last.contains("Solo quedan commits omitidos"), "{last}");
        op_action(p, "abort").await.ok();
        sh(&d, &["bisect", "reset"]);
        let _ = std::fs::remove_dir_all(&d);

        // Conflicto de enlace simbólico: «mark» se acepta (no se buscan marcadores en enlaces)
        // y el contenido de texto se rechaza.
        let d = repo("p6link");
        let p = d.to_str().unwrap();
        std::os::unix::fs::symlink("t1", d.join("l")).unwrap();
        sh(&d, &["add", "l"]);
        sh(&d, &["commit", "-qm", "link"]);
        sh(&d, &["switch", "-qc", "otra"]);
        std::fs::remove_file(d.join("l")).unwrap();
        std::os::unix::fs::symlink("t3", d.join("l")).unwrap();
        sh(&d, &["commit", "-qam", "t3"]);
        sh(&d, &["switch", "-q", "main"]);
        std::fs::remove_file(d.join("l")).unwrap();
        std::os::unix::fs::symlink("t2", d.join("l")).unwrap();
        sh(&d, &["commit", "-qam", "t2"]);
        assert!(merge(p, "otra", &MergeOpts::default()).await.is_err());
        assert!(status(p).await.unwrap().files.iter().any(|f| f.path == "l" && f.kind == "U"));
        assert!(resolve_conflict(p, "l", "content", Some("t9")).await.is_err());
        resolve_conflict(p, "l", "mark", None).await.unwrap();
        op_action(p, "continue").await.unwrap();
        assert!(status(p).await.unwrap().op_state.is_none());
        let _ = std::fs::remove_dir_all(&d);

        // Conflicto de submódulo (gitlink): elegir un lado actualiza el puntero.
        let d = repo("p6sub");
        let p = d.to_str().unwrap();
        let c = |n: &str| {
            sh(&d, &["commit", "-q", "--allow-empty", "-m", n]);
            String::from_utf8(StdCommand::new("git").arg("-C").arg(&d).args(["rev-parse", "HEAD"]).output().unwrap().stdout).unwrap().trim().to_string()
        };
        let (s1, s2, s3) = (c("s1"), c("s2"), c("s3"));
        sh(&d, &["update-index", "--add", "--cacheinfo", &format!("160000,{s1},sub")]);
        sh(&d, &["commit", "-qm", "sub s1"]);
        sh(&d, &["switch", "-qc", "otra"]);
        sh(&d, &["update-index", "--cacheinfo", &format!("160000,{s3},sub")]);
        sh(&d, &["commit", "-qm", "sub s3"]);
        sh(&d, &["switch", "-q", "main"]);
        sh(&d, &["update-index", "--cacheinfo", &format!("160000,{s2},sub")]);
        sh(&d, &["commit", "-qm", "sub s2"]);
        assert!(merge(p, "otra", &MergeOpts::default()).await.is_err());
        let cf = conflict_file(p, "sub").await.unwrap();
        assert!(cf.submodule);
        resolve_conflict(p, "sub", "theirs", None).await.unwrap();
        op_action(p, "continue").await.unwrap();
        let tree = read(p, &["ls-tree", "HEAD", "sub"]).await.unwrap();
        assert!(tree.contains(&s3), "{tree}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn composer_keeps_unassigned_untrack() {
        let d = repo("composeuntrack");
        let p = d.to_str().unwrap();
        std::fs::write(d.join("keep.txt"), "k\n").unwrap();
        sh(&d, &["add", "keep.txt"]);
        sh(&d, &["commit", "-qm", "keep"]);
        sh(&d, &["rm", "-q", "--cached", "keep.txt"]);
        std::fs::write(d.join("a.txt"), "otro\n").unwrap();
        let u = compose::units(p).await.unwrap();
        let keep = u.units.iter().find(|x| x.file == "keep.txt").unwrap();
        assert_eq!(keep.label, "dejar de seguir (sigue en disco)");
        assert_eq!(u.units.iter().filter(|x| x.file == "keep.txt").count(), 1);
        let a = u.units.iter().find(|x| x.file == "a.txt").unwrap().id.clone();
        compose::apply(p, &u.fingerprint, &[compose::Group { message: "a".into(), units: vec![a] }]).await.unwrap();
        // keep.txt sigue fuera del índice (no se pierde el «dejar de seguir»).
        let st = read(p, &["status", "--porcelain"]).await.unwrap();
        assert!(st.contains("D  keep.txt"), "{st}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn phase9_repo_features() {
        use extras::*;
        // Submódulo con un commit que no está en ningún remoto.
        let sub = repo("p9sub");
        let d = repo("p9main");
        let p = d.to_str().unwrap();
        sh(&d, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.to_str().unwrap(), "libs/sub"]);
        sh(&d, &["commit", "-qm", "agrega submódulo"]);
        let st = status(p).await.unwrap();
        assert!(st.has_submodules);
        let list = submodules(p).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].path.as_str(), list[0].state.as_str()), ("libs/sub", "ok"));
        let inner = d.join("libs/sub");
        std::fs::write(inner.join("n.txt"), "n\n").unwrap();
        sh(&inner, &["add", "."]);
        sh(&inner, &["commit", "-qm", "local"]);
        let list = submodules(p).await.unwrap();
        assert_eq!(list[0].state, "modified");
        assert!(list[0].unpushed, "commit del submódulo sin publicar");
        sh(&d, &["add", "libs/sub"]);
        assert!(submodule_log(p, "libs/sub", true).await.unwrap().contains("> local"));
        assert!(submodule_log(p, "../fuera", true).await.is_err());

        // Imágenes: HEAD contra árbol de trabajo y contra lo preparado.
        std::fs::write(d.join("logo.png"), [137u8, 80, 78, 71, 1]).unwrap();
        sh(&d, &["add", "logo.png"]);
        sh(&d, &["commit", "-qm", "logo"]);
        std::fs::write(d.join("logo.png"), [137u8, 80, 78, 71, 2, 2]).unwrap();
        let ip = image_pair(p, "logo.png", None, None, None, false).await.unwrap();
        assert_eq!((ip.old.as_ref().unwrap().bytes, ip.new.as_ref().unwrap().bytes), (5, 6));
        assert!(ip.old.unwrap().data_url.starts_with("data:image/png;base64,"));
        let ip = image_pair(p, "logo.png", None, None, None, true).await.unwrap();
        assert_eq!(ip.new.unwrap().bytes, 5, "lo preparado todavía es el de HEAD");
        let head = read(p, &["rev-parse", "HEAD"]).await.unwrap();
        let ip = image_pair(p, "logo.png", None, None, Some(head.trim()), false).await.unwrap();
        assert!(ip.old.is_none() && ip.new.is_some(), "commit que lo agregó");
        assert!(image_pair(p, "a.txt", None, None, None, false).await.is_err());
        sh(&d, &["checkout", "-q", "--", "logo.png"]);

        // Patches: exportar dos commits, deshacerlos y volver a aplicarlos con am.
        sh(&d, &["reset", "-q", "HEAD"]);
        for n in ["uno", "dos"] {
            std::fs::write(d.join(format!("{n}.txt")), format!("{n}\n")).unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", n]);
        }
        let revs = vec!["HEAD".to_string(), "HEAD~1".to_string()];
        let patch = format_patch(p, &revs).await.unwrap();
        assert!(is_mail_patch(&patch));
        assert!(patch.find("Subject: [PATCH] uno").unwrap() < patch.find("Subject: [PATCH] dos").unwrap(), "en orden de historia");
        sh(&d, &["reset", "-q", "--hard", "HEAD~2"]);
        apply_patch_text(p, &patch, true, false, false, true).await.unwrap();
        apply_patch_text(p, &patch, true, false, true, false).await.unwrap();
        assert_eq!(read(p, &["log", "-2", "--format=%s"]).await.unwrap().lines().collect::<Vec<_>>(), ["dos", "uno"]);
        // Diff simple: se aplica al árbol (y con check no toca nada).
        std::fs::write(d.join("uno.txt"), "uno cambiado\n").unwrap();
        let dp = diff_patch(p, false, &[]).await.unwrap();
        sh(&d, &["checkout", "-q", "--", "uno.txt"]);
        assert!(apply_patch_text(p, &dp, true, false, false, false).await.is_err(), "no es de commits");
        apply_patch_text(p, &dp, false, false, false, true).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("uno.txt")).unwrap(), "uno\n");
        apply_patch_text(p, &dp, false, true, false, false).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("uno.txt")).unwrap(), "uno cambiado\n");
        assert!(read(p, &["diff", "--cached", "--quiet"]).await.is_err(), "con index queda preparado");
        assert!(apply_patch_text(p, "basura", false, false, false, false).await.is_err());

        // Clon superficial (file:// para que respete --depth) y traer la historia completa.
        let dest = d.with_extension("clon");
        let _ = std::fs::remove_dir_all(&dest);
        let url = format!("file://{}", d.display());
        clone_with(&url, dest.to_str().unwrap(), &CloneOpts { depth: Some(1), ..Default::default() }).await.unwrap();
        let c = dest.to_str().unwrap();
        assert!(is_shallow(c).await);
        assert!(status(c).await.unwrap().shallow);
        unshallow(c).await.unwrap();
        assert!(!is_shallow(c).await);
        assert!(unshallow(c).await.is_err());
        assert!(clone_with(&url, "/tmp/x", &CloneOpts { branch: Some("--upload-pack=x".into()), ..Default::default() }).await.is_err());

        // init con rama elegida y primer commit.
        let n = d.with_extension("nuevo");
        let _ = std::fs::remove_dir_all(&n);
        std::fs::create_dir_all(&n).unwrap();
        let np = n.to_str().unwrap();
        init_with(np, Some("trunk")).await.unwrap();
        sh(&n, &["config", "user.name", "t"]);
        sh(&n, &["config", "user.email", "t@t"]);
        first_commit(np, "Mi app", "Una app").await.unwrap();
        assert_eq!(read(np, &["branch", "--show-current"]).await.unwrap().trim(), "trunk");
        assert_eq!(std::fs::read_to_string(n.join("README.md")).unwrap(), "# Mi app\n\nUna app\n");
        assert!(init_with(np, Some("mala rama")).await.is_err());
        for x in [&d, &sub, &dest, &n] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn phase9_review_fixes() {
        use extras::*;
        let d = repo("p9fix");
        let p = d.to_str().unwrap();
        // Merge: no se exporta como patch; el orden sigue la historia aunque se pida al revés.
        sh(&d, &["switch", "-qc", "lado"]);
        std::fs::write(d.join("l.txt"), "l\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "lado"]);
        sh(&d, &["switch", "-q", "main"]);
        for n in ["primero", "segundo"] {
            std::fs::write(d.join(format!("{n}.txt")), "x\n").unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", n]);
        }
        let primero = read(p, &["rev-parse", "HEAD~1"]).await.unwrap().trim().to_string();
        let segundo = read(p, &["rev-parse", "HEAD"]).await.unwrap().trim().to_string();
        let pt = format_patch(p, &[segundo.clone(), primero.clone()]).await.unwrap();
        assert!(pt.find("] primero").unwrap() < pt.find("] segundo").unwrap());
        sh(&d, &["merge", "-q", "--no-ff", "-m", "une", "lado"]);
        assert!(format_patch(p, &["HEAD".into()]).await.is_err(), "merge rechazado");
        // Sin preparar incluye los archivos nuevos; un patch con BOM se acepta.
        std::fs::write(d.join("nuevo.txt"), "nuevo\n").unwrap();
        let dp = diff_patch(p, false, &[]).await.unwrap();
        assert!(dp.contains("nuevo.txt") && dp.contains("+nuevo"));
        std::fs::remove_file(d.join("nuevo.txt")).unwrap();
        apply_patch_text(p, &format!("\u{feff}{dp}"), false, false, true, false).await.unwrap();
        assert_eq!(std::fs::read_to_string(d.join("nuevo.txt")).unwrap(), "nuevo\n");
        assert!(read(p, &["diff", "--cached", "--quiet"]).await.is_ok(), "--3way sin índice no prepara");
        std::fs::remove_file(d.join("nuevo.txt")).unwrap();
        // am con check exige árbol limpio.
        std::fs::write(d.join("primero.txt"), "sucio\n").unwrap();
        assert!(apply_patch_text(p, &pt, true, false, false, true).await.is_err());
        sh(&d, &["checkout", "-q", "--", "primero.txt"]);
        // Imagen: un enlace simbólico no se sigue; un puntero LFS no es la imagen.
        std::os::unix::fs::symlink("/etc/hosts", d.join("x.png")).unwrap();
        let ip = image_pair(p, "x.png", None, None, None, false).await.unwrap();
        assert!(ip.new.is_none());
        std::fs::remove_file(d.join("x.png")).unwrap();
        std::fs::write(d.join("big.png"), "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 9\n").unwrap();
        sh(&d, &["add", "big.png"]);
        sh(&d, &["commit", "-qm", "lfs"]);
        let ip = image_pair(p, "big.png", None, None, Some("HEAD"), false).await.unwrap();
        assert!(ip.lfs && ip.new.is_none());
        // Submódulo con espacios en la ruta: url conocida; sin inicializar con paréntesis en la ruta.
        let sub = repo("p9fixsub");
        sh(&d, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.to_str().unwrap(), "libs/mi lib (v2)"]);
        sh(&d, &["commit", "-qm", "sub"]);
        let l = submodules(p).await.unwrap();
        assert_eq!(l[0].path, "libs/mi lib (v2)");
        assert!(l[0].url.as_deref().is_some_and(|u| u.contains("p9fixsub")));
        sh(&d, &["submodule", "deinit", "-q", "-f", "--", "libs/mi lib (v2)"]);
        let l = submodules(p).await.unwrap();
        assert_eq!((l[0].path.as_str(), l[0].state.as_str()), ("libs/mi lib (v2)", "uninit"));
        // Clon superficial desde una ruta local (sin file://).
        let dest = d.with_extension("clonlocal");
        let _ = std::fs::remove_dir_all(&dest);
        clone_with(p, dest.to_str().unwrap(), &CloneOpts { depth: Some(1), ..Default::default() }).await.unwrap();
        assert!(is_shallow(dest.to_str().unwrap()).await);
        for x in [&d, &sub, &dest] {
            let _ = std::fs::remove_dir_all(x);
        }
    }

    #[tokio::test]
    async fn lfs_track_pull_and_prune() {
        if lfs::installed().await.is_none() {
            eprintln!("git-lfs no instalado: se omite");
            return;
        }
        let d = repo("lfs");
        let p = d.to_str().unwrap();
        let i = lfs::info(p).await.unwrap();
        assert!(i.installed && !i.used);
        lfs::install_local(p).await.unwrap();
        assert!(lfs::info(p).await.unwrap().configured);
        lfs::track(p, "*.psd", false).await.unwrap();
        assert!(lfs::track(p, "--global", false).await.is_err());
        std::fs::write(d.join("diseño.psd"), vec![7u8; 3000]).unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-qm", "lfs"]);
        let i = lfs::info(p).await.unwrap();
        assert!(i.used);
        assert_eq!(i.patterns[0].pattern, "*.psd");
        assert_eq!((i.files.len(), i.files[0].name.as_str(), i.files[0].size, i.pending), (1, "diseño.psd", 3000, 0));
        // Remoto local y clon sin descargar: quedan punteros hasta el pull.
        let remote = d.with_extension("lfsremote.git");
        let clone = d.with_extension("lfsclone");
        for x in [&remote, &clone] {
            let _ = std::fs::remove_dir_all(x);
        }
        sh(&d, &["init", "-q", "--bare", remote.to_str().unwrap()]);
        sh(&d, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&d, &["push", "-q", "origin", "main"]);
        let o = StdCommand::new("git")
            .args(["clone", "-q", &format!("file://{}", remote.display()), clone.to_str().unwrap()])
            .env("GIT_LFS_SKIP_SMUDGE", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let c = clone.to_str().unwrap();
        lfs::install_local(c).await.unwrap();
        let i = lfs::info(c).await.unwrap();
        assert_eq!(i.pending, 1, "solo el puntero");
        assert!(std::fs::read_to_string(clone.join("diseño.psd")).unwrap().starts_with("version https://git-lfs"));
        lfs::pull(c).await.unwrap();
        assert_eq!(lfs::info(c).await.unwrap().pending, 0);
        assert_eq!(std::fs::read(clone.join("diseño.psd")).unwrap(), vec![7u8; 3000]);
        lfs::prune(c).await.unwrap();
        lfs::track(p, "*.psd", true).await.unwrap();
        assert!(lfs::info(p).await.unwrap().patterns.is_empty());
        for x in [&d, &remote, &clone] {
            let _ = std::fs::remove_dir_all(x);
        }
    }
}
