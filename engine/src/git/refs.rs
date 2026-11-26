//! Ramas, tags, stash y worktrees.

use super::history::resolve;
use super::runner::{self, lock, Kind, Opts};
use super::{read, status, with_literal, write};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ── Validación ─────────────────────────────────────────────────────────

async fn check_branch(path: &str, name: &str) -> Result<()> {
    if name.is_empty() || name.starts_with('-') || read(path, &["check-ref-format", "--branch", name]).await.is_err() {
        bail!("nombre de rama inválido: {name}");
    }
    Ok(())
}

async fn check_tag(path: &str, name: &str) -> Result<()> {
    if name.is_empty() || name.starts_with('-') || read(path, &["check-ref-format", &format!("refs/tags/{name}")]).await.is_err() {
        bail!("nombre de tag inválido: {name}");
    }
    Ok(())
}

async fn check_remote(path: &str, name: &str) -> Result<()> {
    if !super::remote::remotes(path).await?.iter().any(|r| r.name == name) {
        bail!("no existe el remoto '{name}'");
    }
    Ok(())
}

async fn local_exists(path: &str, name: &str) -> bool {
    read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")]).await.is_ok()
}

// ── Ramas y tags ───────────────────────────────────────────────────────

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// Nombre corto (`main`, `origin/main`).
    pub name: String,
    pub remote: bool,
    /// Rama en la que estás (HEAD).
    pub current: bool,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    /// Su upstream ya no existe en el remoto (borrada tras un merge, normalmente).
    pub gone: bool,
    pub hash: String,
    pub at: i64,
    pub author: String,
    pub subject: String,
    /// Ruta del worktree que la tiene abierta, si es otra carpeta.
    pub worktree: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    /// Commit al que apunta (desreferenciado si es anotado).
    pub hash: String,
    pub annotated: bool,
    pub message: String,
    pub at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refs {
    pub branches: Vec<Branch>,
    pub tags: Vec<Tag>,
    /// Rama principal (la de `origin/HEAD`, o main/master).
    pub default_branch: Option<String>,
}

/// "[ahead 2, behind 1]" | "[gone]" | "" → (ahead, behind, gone)
fn parse_track(t: &str) -> (i64, i64, bool) {
    if t.contains("gone") {
        return (0, 0, true);
    }
    let num = |k: &str| {
        t.split(k).nth(1).and_then(|r| r.trim().split(|c: char| !c.is_ascii_digit()).next()).and_then(|n| n.parse().ok()).unwrap_or(0)
    };
    (num("ahead"), num("behind"), false)
}

pub async fn default_branch(path: &str) -> Option<String> {
    if let Ok(h) = read(path, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]).await {
        if let Some(b) = h.trim().strip_prefix("origin/") {
            return Some(b.to_string());
        }
    }
    for b in ["main", "master", "develop"] {
        if local_exists(path, b).await {
            return Some(b.into());
        }
    }
    None
}

pub async fn refs(path: &str) -> Result<Refs> {
    let fmt = "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(objectname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(authorname)%1f%(worktreepath)%1f%(contents:subject)";
    let out = read(path, &["for-each-ref", "--sort=-committerdate", fmt, "refs/heads", "refs/remotes"]).await?;
    let here = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let mut branches = Vec::new();
    for line in out.lines() {
        let f: Vec<&str> = line.splitn(10, '\x1f').collect();
        // refs/remotes/<r>/HEAD es un alias, no una rama (una local puede llamarse x/HEAD).
        if f.len() < 10 || (f[1].starts_with("refs/remotes/") && f[1].ends_with("/HEAD")) {
            continue;
        }
        let (ahead, behind, gone) = parse_track(f[5]);
        let wt = Some(f[8].to_string())
            .filter(|w| !w.is_empty())
            .filter(|w| std::fs::canonicalize(w).unwrap_or_else(|_| PathBuf::from(w)) != here);
        branches.push(Branch {
            current: f[0] == "*",
            remote: f[1].starts_with("refs/remotes/"),
            name: f[2].into(),
            hash: f[3].into(),
            upstream: Some(f[4].to_string()).filter(|u| !u.is_empty()),
            ahead,
            behind,
            gone,
            at: f[6].parse().unwrap_or(0),
            author: f[7].into(),
            worktree: wt,
            subject: f[9].into(),
        });
    }
    let tfmt = "--format=%(refname:short)%1f%(objecttype)%1f%(objectname)%1f%(*objectname)%1f%(creatordate:unix)%1f%(contents:subject)";
    let tout = read(path, &["for-each-ref", "--sort=-creatordate", tfmt, "refs/tags"]).await?;
    let tags = tout
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.splitn(6, '\x1f').collect();
            (f.len() == 6).then(|| Tag {
                name: f[0].into(),
                annotated: f[1] == "tag",
                hash: if f[3].is_empty() { f[2].into() } else { f[3].into() },
                at: f[4].parse().unwrap_or(0),
                message: f[5].into(),
            })
        })
        .collect();
    Ok(Refs { branches, tags, default_branch: default_branch(path).await })
}

pub async fn create_branch(path: &str, name: &str, from: Option<&str>, checkout: bool) -> Result<String> {
    check_branch(path, name).await?;
    let start = match from.map(str::trim).filter(|s| !s.is_empty()) {
        Some(f) => resolve(path, f).await?,
        None => "HEAD".into(),
    };
    let _g = lock(path).await;
    if checkout {
        write(path, &["switch", "-c", name, &start]).await
    } else {
        write(path, &["branch", "--", name, &start]).await
    }
}

pub async fn rename_branch(path: &str, old: &str, new: &str) -> Result<String> {
    if !local_exists(path, old).await {
        bail!("no existe la rama {old}");
    }
    check_branch(path, new).await?;
    let _g = lock(path).await;
    write(path, &["branch", "-m", "--", old, new]).await
}

/// Borra una rama local. Sin `force` git se niega si no está fusionada.
pub async fn delete_branch(path: &str, name: &str, force: bool) -> Result<String> {
    if !local_exists(path, name).await {
        bail!("no existe la rama {name}");
    }
    let _g = lock(path).await;
    write(path, &["branch", if force { "-D" } else { "-d" }, "--", name]).await
}

/// Borra una rama del remoto (`push --delete`).
pub async fn delete_remote_branch(path: &str, remote: &str, name: &str) -> Result<String> {
    check_remote(path, remote).await?;
    check_branch(path, name).await?;
    let _g = lock(path).await;
    Ok(runner::exec(Some(path), &["push", "--progress", "--delete", "--", remote, &format!("refs/heads/{name}")], Kind::Net).await?.stdout)
}

/// Crea (si hace falta) la rama local que sigue a `remote/branch` y cambia a ella.
pub async fn checkout_remote(path: &str, remote_branch: &str) -> Result<String> {
    // El remoto puede tener '/' en su nombre (up/fork): se elige el prefijo más largo que exista.
    let names: Vec<String> = super::remote::remotes(path).await?.into_iter().map(|r| r.name).collect();
    let remote = names
        .iter()
        .filter(|n| remote_branch.starts_with(&format!("{n}/")))
        .max_by_key(|n| n.len())
        .ok_or_else(|| anyhow!("rama remota inválida: {remote_branch}"))?
        .clone();
    let branch = &remote_branch[remote.len() + 1..];
    let remote = remote.as_str();
    check_branch(path, branch).await?;
    let _g = lock(path).await;
    if local_exists(path, branch).await {
        write(path, &["switch", "--", branch]).await
    } else {
        write(path, &["switch", "-c", branch, "--track", &format!("refs/remotes/{remote}/{branch}")]).await
    }
}

/// Fija (o quita, con `None`) el upstream de una rama local.
pub async fn set_upstream(path: &str, branch: &str, upstream: Option<&str>) -> Result<String> {
    if !local_exists(path, branch).await {
        bail!("no existe la rama {branch}");
    }
    let _g = lock(path).await;
    match upstream.map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => {
            if u.starts_with('-') || read(path, &["rev-parse", "-q", "--verify", &format!("refs/remotes/{u}")]).await.is_err() {
                bail!("no existe la rama remota {u}");
            }
            write(path, &["branch", &format!("--set-upstream-to={u}"), "--", branch]).await
        }
        None => write(path, &["branch", "--unset-upstream", "--", branch]).await,
    }
}

/// Adelanta una rama local (que no es la actual) a su upstream sin cambiarte de rama.
/// Falla si no es un avance limpio (fast-forward).
pub async fn fast_forward(path: &str, branch: &str) -> Result<String> {
    if !local_exists(path, branch).await {
        bail!("no existe la rama {branch}");
    }
    let current = read(path, &["symbolic-ref", "-q", "--short", "HEAD"]).await.unwrap_or_default();
    if current.trim() == branch {
        bail!("es la rama actual: usa Pull");
    }
    let remote = read(path, &["config", "--get", &format!("branch.{branch}.remote")]).await.map(|s| s.trim().to_string());
    let merge = read(path, &["config", "--get", &format!("branch.{branch}.merge")]).await.map(|s| s.trim().to_string());
    let (Ok(remote), Ok(merge)) = (remote, merge) else {
        bail!("{branch} no tiene upstream");
    };
    if remote == "." {
        bail!("{branch} sigue a una rama local");
    }
    let _g = lock(path).await;
    // fetch <remoto> <ref-remota>:<ref-local> solo acepta avances (sin '+').
    let spec = format!("{merge}:refs/heads/{branch}");
    Ok(runner::exec(Some(path), &["fetch", "--progress", "--", &remote, &spec], Kind::Net).await?.stdout)
}

pub async fn create_tag(path: &str, name: &str, rev: &str, message: Option<&str>) -> Result<String> {
    check_tag(path, name).await?;
    let sha = resolve(path, rev).await?;
    let _g = lock(path).await;
    match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => write(path, &["tag", "-a", "-m", m, "--", name, &sha]).await,
        None => write(path, &["tag", "--", name, &sha]).await,
    }
}

pub async fn delete_tag(path: &str, name: &str) -> Result<String> {
    check_tag(path, name).await?;
    let _g = lock(path).await;
    write(path, &["tag", "-d", "--", name]).await
}

/// Publica un tag (`delete` = lo borra del remoto).
pub async fn push_tag(path: &str, remote: &str, name: &str, delete: bool) -> Result<String> {
    check_remote(path, remote).await?;
    check_tag(path, name).await?;
    let _g = lock(path).await;
    let spec = format!("refs/tags/{name}");
    let args: Vec<&str> = if delete { vec!["push", "--progress", "--delete", "--", remote, &spec] } else { vec!["push", "--progress", "--", remote, &spec] };
    Ok(runner::exec(Some(path), &args, Kind::Net).await?.stdout)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stale {
    pub name: String,
    /// `gone`: su rama remota ya no existe. `merged`: ya está fusionada en la principal.
    pub reason: String,
    pub worktree: Option<String>,
}

/// Ramas locales que sobran: upstream borrado o ya fusionadas en la rama principal.
/// Nunca incluye la actual ni la principal.
pub async fn stale_branches(path: &str) -> Result<Vec<Stale>> {
    let r = refs(path).await?;
    let def = r.default_branch.clone();
    let def_tip = r.branches.iter().find(|b| !b.remote && Some(&b.name) == def.as_ref()).map(|b| b.hash.clone());
    let merged: Vec<String> = match &def {
        Some(d) => read(path, &["branch", "--format=%(refname:short)", "--merged", &format!("refs/heads/{d}")])
            .await
            .unwrap_or_default()
            .lines()
            .map(|l| l.trim().to_string())
            .collect(),
        None => vec![],
    };
    Ok(r
        .branches
        .iter()
        .filter(|b| !b.remote && !b.current && Some(&b.name) != def.as_ref())
        .filter_map(|b| {
            let reason = if b.gone {
                "gone"
            } else if merged.contains(&b.name) && Some(&b.hash) != def_tip.as_ref() {
                // Una rama en el mismo commit que la principal suele ser recién creada (aún sin
                // trabajo propio), no una ya fusionada: no se sugiere borrarla.
                "merged"
            } else {
                return None;
            };
            Some(Stale { name: b.name.clone(), reason: reason.into(), worktree: b.worktree.clone() })
        })
        .collect())
}

// ── Stash ──────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    /// `stash@{n}`
    pub selector: String,
    pub hash: String,
    pub message: String,
    /// Rama en la que se creó (del mensaje "WIP on <rama>:" / "On <rama>:").
    pub branch: Option<String>,
    pub at: i64,
    pub files: usize,
}

fn stash_ref(index: usize) -> String {
    format!("stash@{{{index}}}")
}

pub async fn stash_list(path: &str) -> Result<Vec<StashEntry>> {
    let out = read(path, &["stash", "list", "-z", "--format=%gd%x1f%H%x1f%ct%x1f%gs"]).await.unwrap_or_default();
    let mut list = Vec::new();
    for (i, rec) in out.split('\0').filter(|r| !r.is_empty()).enumerate() {
        let f: Vec<&str> = rec.splitn(4, '\x1f').collect();
        if f.len() < 4 {
            continue;
        }
        let msg = f[3].to_string();
        let branch = msg
            .strip_prefix("WIP on ")
            .or_else(|| msg.strip_prefix("On "))
            .and_then(|r| r.split_once(':'))
            .map(|(b, _)| b.to_string());
        let files = read(path, &["stash", "show", "--name-only", "--include-untracked", &stash_ref(i)])
            .await
            .map(|o| o.lines().filter(|l| !l.is_empty()).count())
            .unwrap_or(0);
        list.push(StashEntry { index: i, selector: f[0].into(), hash: f[1].into(), at: f[2].parse().unwrap_or(0), message: msg, branch, files });
    }
    Ok(list)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StashPush {
    pub message: Option<String>,
    /// Solo estos archivos (vacío = todo).
    pub files: Vec<String>,
    pub include_untracked: bool,
    /// Deja lo preparado también en el árbol de trabajo.
    pub keep_index: bool,
}

pub async fn stash_push(path: &str, o: &StashPush) -> Result<String> {
    let _g = lock(path).await;
    if status(path).await?.files.is_empty() {
        bail!("no hay cambios que guardar");
    }
    let mut head: Vec<String> = vec!["stash".into(), "push".into()];
    if o.include_untracked {
        head.push("--include-untracked".into());
    }
    if o.keep_index {
        head.push("--keep-index".into());
    }
    if let Some(m) = o.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        if m.contains('\n') {
            bail!("el mensaje del stash debe ser de una línea");
        }
        head.extend(["-m".into(), m.into()]);
    }
    head.push("--".into());
    let refs: Vec<&str> = head.iter().map(String::as_str).collect();
    write(path, &with_literal(&refs, &o.files)).await
}

/// Referencia del stash a operar. La posición sola no basta: una copia automática (antes del
/// agente) o un `git stash` desde la terminal desplazan la lista. Con `hash`, se busca ese stash
/// donde esté ahora; si ya no existe, falla.
async fn check_index(path: &str, index: usize, hash: Option<&str>) -> Result<String> {
    let r = stash_ref(index);
    let at = read(path, &["rev-parse", "-q", "--verify", &r]).await.ok().map(|s| s.trim().to_string());
    let Some(want) = hash.map(str::trim).filter(|h| !h.is_empty()) else {
        return at.map(|_| r.clone()).ok_or_else(|| anyhow!("no existe {r}"));
    };
    if at.as_deref() == Some(want) {
        return Ok(r);
    }
    let list = read(path, &["stash", "list", "-z", "--format=%H"]).await.unwrap_or_default();
    match list.split('\0').position(|h| h.trim() == want) {
        Some(i) => Ok(stash_ref(i)),
        None => bail!("ese stash ya no está en la lista (¿se aplicó o borró desde otro lado?); recárgala"),
    }
}

/// Aplica un stash; con `pop` lo borra si se aplicó sin conflictos.
pub async fn stash_apply(path: &str, index: usize, hash: Option<&str>, pop: bool, restore_index: bool) -> Result<String> {
    let _g = lock(path).await;
    let r = check_index(path, index, hash).await?;
    let mut args = vec!["stash", if pop { "pop" } else { "apply" }];
    if restore_index {
        args.push("--index");
    }
    args.push(&r);
    write(path, &args).await
}

pub async fn stash_drop(path: &str, index: usize, hash: Option<&str>) -> Result<String> {
    let _g = lock(path).await;
    let r = check_index(path, index, hash).await?;
    write(path, &["stash", "drop", &r]).await
}

/// Cambia el mensaje de un stash. Queda arriba de la lista (stash@{0}) con el mensaje nuevo.
pub async fn stash_rename(path: &str, index: usize, hash: Option<&str>, message: &str) -> Result<String> {
    let m = message.trim();
    if m.is_empty() || m.contains('\n') {
        bail!("mensaje inválido");
    }
    let _g = lock(path).await;
    let r = check_index(path, index, hash).await?;
    let sha = read(path, &["rev-parse", &r]).await?.trim().to_string();
    // `stash store` con el mismo commit que ya está arriba no agrega entrada: primero se quita
    // y luego se vuelve a guardar. Si guardar fallara, el sha queda en el error para rescatarlo.
    write(path, &["stash", "drop", &r]).await?;
    write(path, &["stash", "store", "-m", m, &sha])
        .await
        .map_err(|e| anyhow!("no se pudo volver a guardar el stash {sha}: {e:#}"))
}

/// Diff completo de un stash (incluye archivos sin seguimiento si los guardó).
pub async fn stash_show(path: &str, index: usize, hash: Option<&str>) -> Result<String> {
    let r = check_index(path, index, hash).await?;
    let mut out = runner::exec(
        Some(path),
        &["stash", "show", "-p", "--include-untracked", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", &r],
        Kind::Read,
    )
    .await?
    .stdout;
    if out.len() > 400_000 {
        let mut cut = 400_000;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("\n\\ (diff truncado)\n");
    }
    Ok(out)
}

/// Trae un archivo del stash al árbol de trabajo (lo sobrescribe). Destructivo: el host confirma.
pub async fn stash_apply_file(path: &str, index: usize, hash: Option<&str>, file: &str) -> Result<String> {
    if file.is_empty() || file.starts_with('/') || file.split('/').any(|s| s == "..") {
        bail!("ruta inválida");
    }
    let _g = lock(path).await;
    let r = check_index(path, index, hash).await?;
    // Archivo con seguimiento: está en el commit del stash; si no, en su tercer padre (^3).
    let has = |rev: String| async move { read(path, &["cat-file", "-e", &rev]).await.is_ok() };
    let src = if has(format!("{r}:{file}")).await {
        r.clone()
    } else if has(format!("{r}^3:{file}")).await {
        format!("{r}^3")
    } else if has(format!("{r}^1:{file}")).await {
        bail!("en ese stash {file} estaba borrado: no hay contenido que traer");
    } else {
        bail!("{file} no está en ese stash");
    };
    write(path, &with_literal(&["restore", &format!("--source={src}"), "--worktree", "--"], &[file.to_string()])).await
}

/// Guarda una copia de los cambios actuales en la lista de stash SIN tocar el árbol de trabajo
/// (punto de restauración, p. ej. antes de que edite el agente). Devuelve false si no había cambios.
/// Incluye los archivos nuevos (sin seguimiento): la copia se arma como la de `stash push -u`
/// (padres HEAD, índice y archivos sin seguimiento) pero sin limpiar nada.
/// `wait`: false = si Kerbero ya está escribiendo en el repo (fetch, push…) no espera y falla.
pub async fn stash_snapshot(path: &str, message: &str, wait: bool) -> Result<bool> {
    let _g = if wait {
        lock(path).await
    } else {
        runner::try_lock(path).ok_or_else(|| anyhow!("hay otra operación git en curso en el proyecto"))?
    };
    match snapshot_commit(path, message).await? {
        Some(sha) => {
            write(path, &["stash", "store", "-m", message, &sha]).await?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// Commit con forma de stash (padres HEAD, índice y archivos sin seguimiento) con los cambios
/// actuales, sin guardarlo en la lista ni tocar el árbol. None si no hay cambios o commits.
pub async fn snapshot_commit(path: &str, message: &str) -> Result<Option<String>> {
    let Ok(head) = read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.map(|s| s.trim().to_string()) else {
        return Ok(None);
    };
    let created = read(path, &["stash", "create", message]).await?.trim().to_string();
    let untracked: Vec<String> = read(path, &["ls-files", "-z", "--others", "--exclude-standard"])
        .await?
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if created.is_empty() && untracked.is_empty() {
        return Ok(None);
    }
    if untracked.is_empty() {
        return Ok(Some(created));
    }
    let (index_commit, wtree) = if created.is_empty() {
        let itree = read(path, &["write-tree"]).await?.trim().to_string();
        let i = read(path, &["commit-tree", &itree, "-p", &head, "-m", &format!("index on {message}")]).await?.trim().to_string();
        (i, itree)
    } else {
        let i = read(path, &["rev-parse", &format!("{created}^2")]).await?.trim().to_string();
        let t = read(path, &["rev-parse", &format!("{created}^{{tree}}")]).await?.trim().to_string();
        (i, t)
    };
    let tmp = std::env::temp_dir().join(format!("kerbero-index-{}-{}", std::process::id(), crate::now_nanos()));
    let utree = untracked_tree(path, &tmp, &untracked).await;
    let _ = std::fs::remove_file(&tmp);
    let utree = utree?;
    let u = read(path, &["commit-tree", &utree, "-m", &format!("untracked files on {message}")]).await?.trim().to_string();
    Ok(Some(read(path, &["commit-tree", &wtree, "-p", &head, "-p", &index_commit, "-p", &u, "-m", message]).await?.trim().to_string()))
}

async fn untracked_tree(path: &str, index_file: &Path, files: &[String]) -> Result<String> {
    let run = |args: Vec<String>| async move {
        let out = tokio::process::Command::new(runner::git_program())
            .arg("-C")
            .arg(path)
            .args(&args)
            .env("GIT_INDEX_FILE", index_file)
            .stdin(std::process::Stdio::null())
            .output()
            .await?;
        if !out.status.success() {
            bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok::<_, anyhow::Error>(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    run(vec!["read-tree".into(), "--empty".into()]).await?;
    for chunk in files.chunks(500) {
        let mut args: Vec<String> = vec!["add".into(), "-f".into(), "--".into()];
        args.extend(chunk.iter().map(|f| format!(":(literal){f}")));
        run(args).await?;
    }
    run(vec!["write-tree".into()]).await
}

// ── Worktrees ──────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    /// El repo principal (el primero de la lista).
    pub main: bool,
    pub locked: Option<String>,
    /// Su carpeta ya no existe (se puede limpiar con prune).
    pub prunable: bool,
    /// Es la carpeta del proyecto abierto.
    pub current: bool,
    /// Archivos con cambios (solo si la carpeta existe).
    pub dirty: Option<usize>,
}

pub async fn worktrees(path: &str) -> Result<Vec<Worktree>> {
    let out = read(path, &["worktree", "list", "--porcelain", "-z"]).await?;
    let here = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let mut list: Vec<Worktree> = Vec::new();
    for rec in out.split("\0\0").filter(|r| !r.trim_matches('\0').is_empty()) {
        let mut w = Worktree {
            path: String::new(),
            head: None,
            branch: None,
            detached: false,
            bare: false,
            main: list.is_empty(),
            locked: None,
            prunable: false,
            current: false,
            dirty: None,
        };
        for f in rec.split('\0') {
            if let Some(v) = f.strip_prefix("worktree ") {
                w.path = v.into();
            } else if let Some(v) = f.strip_prefix("HEAD ") {
                w.head = Some(v.into());
            } else if let Some(v) = f.strip_prefix("branch ") {
                w.branch = Some(v.trim_start_matches("refs/heads/").into());
            } else if f == "detached" {
                w.detached = true;
            } else if f == "bare" {
                w.bare = true;
            } else if f == "locked" || f.starts_with("locked ") {
                w.locked = Some(f.trim_start_matches("locked").trim().to_string());
            } else if f == "prunable" || f.starts_with("prunable ") {
                w.prunable = true;
            }
        }
        if w.path.is_empty() {
            continue;
        }
        w.current = std::fs::canonicalize(&w.path).map(|p| p == here).unwrap_or(false);
        if !w.prunable && !w.bare && Path::new(&w.path).is_dir() {
            w.dirty = status(&w.path).await.ok().map(|s| s.files.len());
        }
        list.push(w);
    }
    Ok(list)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeAdd {
    /// Rama a abrir (existente) o a crear (con `new_branch`).
    pub branch: String,
    pub new_branch: bool,
    /// Punto de partida de la rama nueva (por defecto HEAD).
    pub from: Option<String>,
    /// Carpeta destino; por defecto `<repo>.worktrees/<rama>` junto al repo.
    pub dest: Option<String>,
}

/// Carpeta por defecto: hermana del repo, `<nombre>.worktrees/<rama con / → ->`.
pub fn default_worktree_dir(path: &str, branch: &str) -> PathBuf {
    let repo = Path::new(path);
    let name = repo.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "repo".into());
    let parent = repo.parent().unwrap_or(repo);
    parent.join(format!("{name}.worktrees")).join(branch.replace('/', "-"))
}

pub async fn worktree_add(path: &str, o: &WorktreeAdd) -> Result<String> {
    check_branch(path, &o.branch).await?;
    let dest = match o.dest.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => default_worktree_dir(path, &o.branch),
    };
    if !dest.is_absolute() {
        bail!("la carpeta del worktree debe ser una ruta absoluta");
    }
    if dest.exists() {
        bail!("ya existe: {}", dest.display());
    }
    let d = dest.to_string_lossy().into_owned();
    let _g = lock(path).await;
    if o.new_branch {
        if local_exists(path, &o.branch).await {
            bail!("ya existe la rama {}", o.branch);
        }
        let start = match o.from.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(f) => resolve(path, f).await?,
            None => "HEAD".into(),
        };
        write(path, &["worktree", "add", "-b", &o.branch, "--", &d, &start]).await?;
    } else {
        if !local_exists(path, &o.branch).await {
            bail!("no existe la rama {}", o.branch);
        }
        write(path, &["worktree", "add", "--", &d, &o.branch]).await?;
    }
    Ok(d)
}

async fn known_worktree(path: &str, wt: &str) -> Result<Worktree> {
    // git informa rutas reales (/private/var/…): se comparan canonizadas.
    let canon = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
    let want = canon(wt);
    let w = worktrees(path)
        .await?
        .into_iter()
        .find(|w| w.path == wt || canon(&w.path) == want)
        .ok_or_else(|| anyhow!("no es un worktree de este repo: {wt}"))?;
    if w.main {
        bail!("el worktree principal no se puede quitar");
    }
    Ok(w)
}

/// Quita un worktree (su carpeta). Con cambios sin commitear hace falta `force`.
pub async fn worktree_remove(path: &str, wt: &str, force: bool) -> Result<String> {
    known_worktree(path, wt).await?;
    let _g = lock(path).await;
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", wt]);
    let out = write(path, &args).await?;
    // Si era el último de `<repo>.worktrees/`, se borra esa carpeta vacía (si no, el escáner
    // la mostraría como un proyecto más).
    if let Some(parent) = Path::new(wt).parent() {
        let named = parent.file_name().is_some_and(|n| n.to_string_lossy().ends_with(".worktrees"));
        if named && std::fs::read_dir(parent).map(|mut d| d.next().is_none()).unwrap_or(false) {
            let _ = std::fs::remove_dir(parent);
        }
    }
    Ok(out)
}

pub async fn worktree_lock(path: &str, wt: &str, lock_it: bool, reason: Option<&str>) -> Result<String> {
    known_worktree(path, wt).await?;
    let _g = lock(path).await;
    if lock_it {
        match reason.map(str::trim).filter(|r| !r.is_empty() && !r.contains('\n')) {
            Some(r) => write(path, &["worktree", "lock", "--reason", r, "--", wt]).await,
            None => write(path, &["worktree", "lock", "--", wt]).await,
        }
    } else {
        write(path, &["worktree", "unlock", "--", wt]).await
    }
}

pub async fn worktree_prune(path: &str) -> Result<String> {
    let _g = lock(path).await;
    write(path, &["worktree", "prune", "-v"]).await
}

/// Ejecuta los comandos de preparación (uno por línea) en un worktree nuevo, con la salida en
/// la Actividad. Se detiene en el primero que falle.
pub async fn run_setup(dir: &str, commands: &str) -> Result<String> {
    let mut out = String::new();
    for cmd in commands.lines().map(str::trim).filter(|c| !c.is_empty() && !c.starts_with('#')) {
        let opts = Opts { program: Some("/bin/sh"), ..Default::default() };
        let o = runner::exec_opts(Some(dir), &["-c", cmd], Kind::Write, opts).await.map_err(|e| anyhow!("«{cmd}» falló: {e:#}"))?;
        out.push_str(&runner::clean(&o.stdout));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track() {
        assert_eq!(parse_track("[ahead 2, behind 1]"), (2, 1, false));
        assert_eq!(parse_track("[behind 3]"), (0, 3, false));
        assert_eq!(parse_track("[gone]"), (0, 0, true));
        assert_eq!(parse_track(""), (0, 0, false));
    }

    #[test]
    fn worktree_dir() {
        assert_eq!(default_worktree_dir("/p/kerbero", "feat/x"), PathBuf::from("/p/kerbero.worktrees/feat-x"));
    }
}
