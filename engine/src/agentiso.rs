//! Sesiones de agente aisladas: el agente trabaja en una rama `kerbero/…` con su propio
//! worktree (dentro de la carpeta de datos de Kerbero, fuera del escáner). Al terminar cada
//! turno se commitea lo que cambió en esa rama; desde la UI se fusiona, se hace squash o se
//! descarta. El árbol del proyecto no se toca hasta fusionar.

use crate::git::{self, read, runner, write};
use crate::Ctx;
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(sqlx::FromRow, Clone, Debug)]
pub struct Iso {
    pub id: i64,
    pub project_id: i64,
    pub title: String,
    pub worktree: Option<String>,
    pub branch: Option<String>,
    pub base_sha: Option<String>,
    pub base_branch: Option<String>,
    pub iso_state: Option<String>,
}

pub async fn get(ctx: &Ctx, session: i64) -> Result<Iso> {
    sqlx::query_as("SELECT id, project_id, title, worktree, branch, base_sha, base_branch, iso_state FROM agent_sessions WHERE id = ?")
        .bind(session)
        .fetch_optional(&ctx.pool)
        .await?
        .ok_or_else(|| anyhow!("la sesión no existe"))
}

fn root(ctx: &Ctx) -> PathBuf {
    ctx.data_dir.join("agent-worktrees")
}

fn slug(title: &str) -> String {
    let s: String = title
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'ä' => 'a',
            'é' | 'è' | 'ë' => 'e',
            'í' | 'ì' | 'ï' => 'i',
            'ó' | 'ò' | 'ö' => 'o',
            'ú' | 'ù' | 'ü' => 'u',
            'ñ' => 'n',
            c if c.is_ascii_alphanumeric() => c,
            _ => '-',
        })
        .collect();
    let s: Vec<&str> = s.split('-').filter(|p| !p.is_empty()).collect();
    let s = s.join("-");
    let s: String = s.chars().take(32).collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() { "sesion".into() } else { s }
}

/// Crea la rama y el worktree de una sesión nueva. Devuelve la carpeta.
pub async fn create(ctx: &Ctx, session: i64, path: &str, title: &str) -> Result<String> {
    let base = read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.map_err(|_| anyhow!("el repo todavía no tiene commits: la sesión aislada parte de uno"))?;
    let base = base.trim().to_string();
    let base_branch = read(path, &["symbolic-ref", "-q", "--short", "HEAD"]).await.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let branch = format!("kerbero/{}-{session}", slug(title));
    let dir = root(ctx).join(session.to_string());
    if dir.exists() {
        bail!("ya existe la carpeta {}", dir.display());
    }
    std::fs::create_dir_all(root(ctx))?;
    let d = dir.to_string_lossy().into_owned();
    runner::with_lock(path, write(path, &["worktree", "add", "-b", &branch, "--", &d, &base])).await?;
    sqlx::query("UPDATE agent_sessions SET worktree = ?, branch = ?, base_sha = ?, base_branch = ?, iso_state = 'active' WHERE id = ?")
        .bind(&d)
        .bind(&branch)
        .bind(&base)
        .bind(&base_branch)
        .bind(session)
        .execute(&ctx.pool)
        .await?;
    Ok(d)
}

/// Carpeta donde corre el turno: la del worktree si la sesión es aislada y sigue activa.
pub async fn turn_dir(ctx: &Ctx, session: i64) -> Result<Option<String>> {
    let s = get(ctx, session).await?;
    match s.iso_state.as_deref() {
        None => Ok(None),
        Some("active") => {
            let wt = s.worktree.ok_or_else(|| anyhow!("la sesión aislada no tiene worktree"))?;
            if !std::path::Path::new(&wt).is_dir() {
                bail!("el worktree de la sesión ya no existe ({wt}); descártala o empieza otra");
            }
            Ok(Some(wt))
        }
        Some(st) => bail!("esta sesión aislada ya se {}: empieza una nueva", if st == "merged" { "fusionó" } else { "descartó" }),
    }
}

/// ¿Hay identidad de git? Si no, los commits del agente usan una genérica.
async fn ident_args(dir: &str) -> Vec<String> {
    if read(dir, &["var", "GIT_COMMITTER_IDENT"]).await.is_ok() {
        vec![]
    } else {
        vec!["-c".into(), "user.name=Agente Kerbero".into(), "-c".into(), "user.email=agente@kerbero.local".into()]
    }
}

/// Commitea en la rama aislada todo lo que el agente cambió. false si no había cambios.
pub async fn commit_turn(dir: &str, message: &str) -> Result<bool> {
    let _g = runner::lock(dir).await;
    write(dir, &["add", "-A"]).await?;
    if read(dir, &["diff", "--cached", "--quiet"]).await.is_ok() {
        return Ok(false);
    }
    let mut args = ident_args(dir).await;
    // Sin hooks: el worktree no tiene dependencias instaladas (husky, lint-staged…).
    args.extend(["commit".into(), "-q".into(), "--no-verify".into(), "-m".into(), git::work::strip_ai_coauthors(message)]);
    write(dir, &args).await?;
    Ok(true)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub session_id: i64,
    pub state: String,
    pub branch: String,
    pub worktree: String,
    pub exists: bool,
    pub base_sha: String,
    pub base_branch: Option<String>,
    /// Rama actual del repo del proyecto (donde se fusionaría).
    pub target_branch: Option<String>,
    pub commits: usize,
    pub files: Vec<git::history::ChangedFile>,
    /// Cambios del agente que todavía no se commitearon (turno en curso o interrumpido).
    pub pending: usize,
    pub merged: bool,
    /// Hay un merge de esta rama en curso en el proyecto (con conflictos por resolver).
    pub merging: bool,
}

pub async fn info(ctx: &Ctx, session: i64, path: &str) -> Result<Info> {
    let s = get(ctx, session).await?;
    let (Some(state), Some(branch), Some(wt), Some(base)) = (s.iso_state, s.branch, s.worktree, s.base_sha) else {
        bail!("la sesión no es aislada");
    };
    let exists = std::path::Path::new(&wt).is_dir();
    let tip = read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).await.ok().map(|x| x.trim().to_string());
    let (commits, files, merged) = match &tip {
        Some(t) => {
            let n = read(path, &["rev-list", "--count", &format!("{base}..{t}")]).await?.trim().parse().unwrap_or(0);
            let files = git::history::compare(path, &base, Some(t)).await.unwrap_or_default();
            let merged = n > 0 && read(path, &["merge-base", "--is-ancestor", t, "HEAD"]).await.is_ok();
            (n, files, merged)
        }
        None => (0, vec![], false),
    };
    let pending = if exists && state == "active" { git::status(&wt).await.map(|s| s.files.len()).unwrap_or(0) } else { 0 };
    let target = read(path, &["symbolic-ref", "-q", "--short", "HEAD"]).await.ok().map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
    let mh = read(path, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).await.ok().map(|x| x.trim().to_string());
    let merging = mh.is_some() && mh == tip;
    Ok(Info {
        session_id: session,
        state,
        branch,
        worktree: wt,
        exists,
        base_sha: base,
        base_branch: s.base_branch,
        target_branch: target,
        commits,
        files,
        pending,
        merged,
        merging,
    })
}

/// Quita el worktree y borra la rama (con respaldo en refs/kerbero/backup/agente-<id>-<fecha>).
async fn cleanup(ctx: &Ctx, s: &Iso, path: &str, state: &str) -> Result<()> {
    if let Some(wt) = &s.worktree {
        if std::path::Path::new(wt).is_dir() {
            // Lo que el agente dejó sin commitear (turno interrumpido) entra al respaldo.
            let _ = commit_turn(wt, &format!("agente: {} (sin commitear al cerrar)", s.title)).await;
            write(path, &["worktree", "remove", "--force", "--", wt]).await?;
        }
        let _ = write(path, &["worktree", "prune"]).await;
    }
    if let Some(b) = &s.branch {
        if let Ok(tip) = read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{b}")]).await {
            let tip = tip.trim().to_string();
            // Nombre único: SQLite puede reutilizar el id de una sesión borrada.
            write(path, &["update-ref", "-m", "kerbero: respaldo de la rama del agente", &format!("refs/kerbero/backup/agente-{}-{}", s.id, crate::now()), &tip]).await?;
            write(path, &["branch", "-D", "--", b]).await?;
        }
    }
    sqlx::query("UPDATE agent_sessions SET iso_state = ? WHERE id = ?").bind(state).bind(s.id).execute(&ctx.pool).await?;
    Ok(())
}


/// Fusiona la rama del agente en la rama actual del proyecto. `squash`: un solo commit con
/// `message`. Si hay conflictos, la sesión queda activa hasta resolverlos y cerrarla.
pub async fn merge(ctx: &Arc<Ctx>, session: i64, path: &str, squash: bool, message: Option<&str>) -> Result<Value> {
    let _r = ctx.agents.reserve(session)?;
    let s = get(ctx, session).await?;
    if s.iso_state.as_deref() != Some("active") {
        bail!("la sesión aislada no está activa");
    }
    let (Some(branch), Some(wt)) = (s.branch.clone(), s.worktree.clone()) else { bail!("la sesión no es aislada") };
    if std::path::Path::new(&wt).is_dir() {
        commit_turn(&wt, &format!("agente: {}", s.title)).await?;
    }
    let base = s.base_sha.clone().unwrap_or_default();
    let n: usize = read(path, &["rev-list", "--count", &format!("{base}..refs/heads/{branch}")]).await?.trim().parse().unwrap_or(0);
    if n == 0 {
        bail!("el agente no hizo cambios en su rama: no hay nada que fusionar (puedes descartarla)");
    }
    runner::with_lock(path, Box::pin(async {
        let st = git::status(path).await?;
        if st.op_state.is_some() {
            bail!("el proyecto tiene una operación en curso: termínala primero");
        }
        // Con algo preparado, el squash lo mezclaría en el commit del agente (y un merge
        // normal lo dejaría a medias): primero hay que commitearlo o guardarlo.
        if read(path, &["diff", "--cached", "--quiet"]).await.is_err() {
            bail!("tienes cambios preparados en el proyecto: commitéalos o guárdalos en un stash antes de fusionar");
        }
        let msg = message.map(str::trim).filter(|m| !m.is_empty()).map(str::to_string).unwrap_or_else(|| format!("agente: {}", s.title));
        let opts = git::merge::MergeOpts { mode: if squash { "squash".into() } else { "no-ff".into() }, no_commit: false, message: Some(if squash { msg.clone() } else { format!("Merge {branch}: {}", s.title) }) };
        let res = git::merge::merge(path, &branch, &opts).await;
        let st = git::status(path).await?;
        if st.op_state.is_some() || st.files.iter().any(|f| f.kind == "U") {
            if squash {
                // Un squash con conflictos no deja MERGE_HEAD: no se podría continuar ni saber
                // después si se fusionó. Se deshace y se pide un merge normal.
                write(path, &["reset", "--merge"]).await?;
                bail!("el squash tiene conflictos con tu rama: se deshizo sin cambios. Usa «Fusionar» para resolverlos paso a paso");
            }
            return Ok(json!({ "conflict": true, "output": res.err().map(|e| format!("{e:#}")) }));
        }
        res?;
        if squash {
            // --squash deja los cambios preparados: se crea el commit con el mensaje.
            if read(path, &["diff", "--cached", "--quiet"]).await.is_err() {
                git::work::commit(path, &msg, &git::work::CommitOpts::default()).await?;
            }
        }
        cleanup(ctx, &s, path, "merged").await?;
        Ok(json!({ "conflict": false }))
    }))
    .await
}

/// Cierra una sesión aislada después de resolver a mano los conflictos de su merge.
pub async fn close(ctx: &Ctx, session: i64, path: &str, force: bool) -> Result<()> {
    let _r = ctx.agents.reserve(session)?;
    let s = get(ctx, session).await?;
    if s.iso_state.as_deref() != Some("active") {
        bail!("la sesión aislada no está activa");
    }
    runner::with_lock(path, Box::pin(async {
        let st = git::status(path).await?;
        if st.op_state.is_some() || st.files.iter().any(|f| f.kind == "U") {
            bail!("el merge todavía no terminó: resuelve los conflictos y continúa en la pestaña Git");
        }
        let merged = match &s.branch {
            Some(b) => read(path, &["merge-base", "--is-ancestor", &format!("refs/heads/{b}"), "HEAD"]).await.is_ok(),
            None => true,
        };
        if !merged && !force {
            bail!("la rama del agente no está fusionada en la rama actual");
        }
        cleanup(ctx, &s, path, if merged { "merged" } else { "discarded" }).await
    }))
    .await
}

/// Descarta la rama y el worktree del agente (queda un respaldo de la rama).
pub async fn discard(ctx: &Ctx, session: i64, path: &str) -> Result<()> {
    let _r = ctx.agents.reserve(session)?;
    discard_reserved(ctx, session, path).await
}

/// Igual que `discard`, para quien ya tiene la sesión reservada.
pub async fn discard_reserved(ctx: &Ctx, session: i64, path: &str) -> Result<()> {
    let s = get(ctx, session).await?;
    if s.iso_state.as_deref() != Some("active") {
        return Ok(());
    }
    runner::with_lock(path, Box::pin(cleanup(ctx, &s, path, "discarded"))).await
}

/// Worktrees de sesiones que ya no existen (sesión o proyecto borrados): se quitan.
pub async fn sweep(ctx: &Ctx) {
    let Ok(rd) = std::fs::read_dir(root(ctx)) else { return };
    // Si la base no responde no se borra nada: podría ser el worktree de una sesión viva.
    let Ok(active) = sqlx::query_scalar::<_, String>("SELECT worktree FROM agent_sessions WHERE iso_state = 'active' AND worktree IS NOT NULL")
        .fetch_all(&ctx.pool)
        .await
    else {
        return;
    };
    for e in rd.flatten() {
        let dir = e.path();
        let d = dir.to_string_lossy().into_owned();
        if active.contains(&d) {
            continue;
        }
        // .git del worktree: «gitdir: <repo>/.git/worktrees/<nombre>».
        let main = std::fs::read_to_string(dir.join(".git"))
            .ok()
            .and_then(|g| g.trim().strip_prefix("gitdir: ").map(PathBuf::from))
            .and_then(|g| g.parent()?.parent()?.parent().map(|p| p.to_path_buf()));
        match main {
            Some(repo) if repo.is_dir() => {
                let r = repo.to_string_lossy().into_owned();
                // Respaldo de lo que haya (commiteado o no) antes de quitarlo.
                let _ = commit_turn(&d, "agente: sin commitear al limpiar").await;
                if let Ok(tip) = read(&d, &["rev-parse", "-q", "--verify", "HEAD"]).await {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let _ = write(&r, &["update-ref", &format!("refs/kerbero/backup/agente-huerfano-{name}-{}", crate::now()), tip.trim()]).await;
                }
                let _ = write(&r, &["worktree", "remove", "--force", "--", &d]).await;
            }
            _ => {
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(dir: &std::path::Path, args: &[&str]) {
        let o = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    async fn setup(name: &str) -> (Arc<Ctx>, std::path::PathBuf, i64) {
        let base = std::env::temp_dir().join(format!("kerbero-iso-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        sh(&repo, &["init", "-q", "-b", "main"]);
        sh(&repo, &["config", "user.name", "t"]);
        sh(&repo, &["config", "user.email", "t@t"]);
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-qm", "base"]);
        let pool = crate::db::open(&base.join("data/k.sqlite")).await.unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = Arc::new(Ctx { pool, out: tx, ptys: Default::default(), agents: Default::default(), data_dir: base.join("data") });
        let pid = sqlx::query("INSERT INTO projects (path, name, group_name, created_at, updated_at) VALUES (?, 'repo', 'g', 0, 0)")
            .bind(repo.to_string_lossy().to_string())
            .execute(&ctx.pool)
            .await
            .unwrap()
            .last_insert_rowid();
        let sid = sqlx::query("INSERT INTO agent_sessions (project_id, title, can_edit, created_at, updated_at) VALUES (?, 'Arreglar el README', 1, 0, 0)")
            .bind(pid)
            .execute(&ctx.pool)
            .await
            .unwrap()
            .last_insert_rowid();
        (ctx, repo, sid)
    }

    #[tokio::test]
    async fn isolated_session_merge_squash_and_discard() {
        let (ctx, repo, sid) = setup("flow").await;
        let p = repo.to_str().unwrap();
        let wt = create(&ctx, sid, p, "Arreglar el README").await.unwrap();
        assert_eq!(turn_dir(&ctx, sid).await.unwrap().as_deref(), Some(wt.as_str()));
        assert!(wt.starts_with(ctx.data_dir.to_str().unwrap()), "fuera del árbol del proyecto");
        // El agente edita en su worktree; el proyecto no cambia.
        std::fs::write(std::path::Path::new(&wt).join("a.txt"), "a\nagente\n").unwrap();
        std::fs::write(std::path::Path::new(&wt).join("n.txt"), "nuevo\n").unwrap();
        assert!(commit_turn(&wt, "agente: turno").await.unwrap());
        assert!(!commit_turn(&wt, "agente: nada").await.unwrap());
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "a\n");
        let i = info(&ctx, sid, p).await.unwrap();
        assert_eq!((i.commits, i.files.len(), i.pending, i.merged), (1, 2, 0, false));
        assert_eq!(i.branch, format!("kerbero/arreglar-el-readme-{sid}"));
        // Con algo preparado en el proyecto no se fusiona (el squash lo mezclaría).
        std::fs::write(repo.join("u.txt"), "usuario\n").unwrap();
        sh(&repo, &["add", "u.txt"]);
        assert!(merge(&ctx, sid, p, true, None).await.is_err());
        sh(&repo, &["rm", "-q", "--cached", "u.txt"]);
        std::fs::remove_file(repo.join("u.txt")).unwrap();
        // Cambios sin commitear del turno interrumpido: se commitean al fusionar.
        std::fs::write(std::path::Path::new(&wt).join("m.txt"), "más\n").unwrap();
        let r = merge(&ctx, sid, p, true, Some("docs: README")).await.unwrap();
        assert_eq!(r["conflict"], false);
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "a\nagente\n");
        assert!(repo.join("m.txt").exists());
        let log = read(p, &["log", "--format=%s", "-n", "2"]).await.unwrap();
        assert_eq!(log.lines().collect::<Vec<_>>(), ["docs: README", "base"], "squash: un solo commit");
        assert!(!std::path::Path::new(&wt).exists());
        assert!(read(p, &["rev-parse", "-q", "--verify", &format!("refs/heads/{}", i.branch)]).await.is_err());
        let backups = read(p, &["for-each-ref", "--format=%(refname)", &format!("refs/kerbero/backup/agente-{sid}-*")]).await.unwrap();
        assert!(!backups.trim().is_empty(), "respaldo de la rama");
        assert!(turn_dir(&ctx, sid).await.is_err(), "ya fusionada");

        // Otra sesión: descartar no toca el proyecto y deja respaldo.
        let sid2 = sqlx::query("INSERT INTO agent_sessions (project_id, title, can_edit, created_at, updated_at) VALUES (1, 'otra', 1, 0, 0)")
            .execute(&ctx.pool)
            .await
            .unwrap()
            .last_insert_rowid();
        let wt2 = create(&ctx, sid2, p, "otra").await.unwrap();
        std::fs::write(std::path::Path::new(&wt2).join("x.txt"), "x\n").unwrap();
        commit_turn(&wt2, "agente: x").await.unwrap();
        // Sin cambios fusionables no se fusiona nada; con no-ff sí crea merge.
        discard(&ctx, sid2, p).await.unwrap();
        assert!(!std::path::Path::new(&wt2).exists());
        assert!(!repo.join("x.txt").exists());
        assert_eq!(get(&ctx, sid2).await.unwrap().iso_state.as_deref(), Some("discarded"));

        // Worktree huérfano (sesión borrada): el barrido lo quita.
        let sid3 = sqlx::query("INSERT INTO agent_sessions (project_id, title, can_edit, created_at, updated_at) VALUES (1, 'tres', 1, 0, 0)")
            .execute(&ctx.pool)
            .await
            .unwrap()
            .last_insert_rowid();
        let wt3 = create(&ctx, sid3, p, "tres").await.unwrap();
        sqlx::query("DELETE FROM agent_sessions WHERE id = ?").bind(sid3).execute(&ctx.pool).await.unwrap();
        sweep(&ctx).await;
        assert!(!std::path::Path::new(&wt3).exists());
        let _ = std::fs::remove_dir_all(repo.parent().unwrap());
    }

    #[tokio::test]
    async fn isolated_merge_with_conflict_waits_for_close() {
        let (ctx, repo, sid) = setup("conflict").await;
        let p = repo.to_str().unwrap();
        let wt = create(&ctx, sid, p, "conflicto").await.unwrap();
        std::fs::write(std::path::Path::new(&wt).join("a.txt"), "agente\n").unwrap();
        commit_turn(&wt, "agente: a").await.unwrap();
        std::fs::write(repo.join("a.txt"), "usuario\n").unwrap();
        sh(&repo, &["commit", "-qam", "usuario"]);
        // Squash con conflictos: se deshace solo y el proyecto queda como estaba.
        assert!(merge(&ctx, sid, p, true, None).await.is_err());
        assert!(git::status(p).await.unwrap().files.is_empty());
        let r = merge(&ctx, sid, p, false, None).await.unwrap();
        assert_eq!(r["conflict"], true);
        assert!(info(&ctx, sid, p).await.unwrap().merging);
        assert!(std::path::Path::new(&wt).exists(), "sigue activa hasta resolver");
        assert!(close(&ctx, sid, p, false).await.is_err(), "merge sin terminar");
        std::fs::write(repo.join("a.txt"), "ambos\n").unwrap();
        sh(&repo, &["add", "a.txt"]);
        sh(&repo, &["-c", "core.editor=true", "commit", "-q", "--no-edit"]);
        close(&ctx, sid, p, false).await.unwrap();
        assert_eq!(get(&ctx, sid).await.unwrap().iso_state.as_deref(), Some("merged"));
        assert!(!std::path::Path::new(&wt).exists());
        let _ = std::fs::remove_dir_all(repo.parent().unwrap());
    }
}
