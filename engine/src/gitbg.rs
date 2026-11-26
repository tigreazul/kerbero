//! Git sobre varios proyectos: auto-fetch periódico en segundo plano y acciones en lote.

use crate::{db, git, Ctx};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

pub const PREFS_KEY: &str = "git.prefs";
/// Operaciones de red simultáneas como máximo (auto-fetch y lote).
const PARALLEL: usize = 4;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GroupIdentity {
    pub name: String,
    pub email: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    pub auto_fetch: bool,
    pub auto_fetch_minutes: u64,
    /// `all` (proyectos no archivados) o `pinned` (solo fijados).
    pub auto_fetch_scope: String,
    /// `ff-only`, `merge` o `rebase`.
    pub pull_mode: String,
    pub autostash: bool,
    pub notify: bool,
    /// Identidad esperada por grupo (nombre del grupo → autor).
    pub identities: HashMap<String, GroupIdentity>,
    /// Ruta del ejecutable de git; vacío = el del PATH.
    pub git_path: String,
    /// Instrucciones para generar mensajes de commit con IA; vacío = las de Kerbero.
    pub commit_prompt: String,
    /// Copia de los cambios en el stash antes de cada turno del agente con permiso de edición.
    pub snapshot_before_agent: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs {
            // Apagado hasta que el usuario lo active: algunos remotos necesitan VPN.
            auto_fetch: false,
            auto_fetch_minutes: 15,
            auto_fetch_scope: "all".into(),
            pull_mode: "ff-only".into(),
            autostash: true,
            notify: true,
            identities: HashMap::new(),
            git_path: String::new(),
            commit_prompt: String::new(),
            snapshot_before_agent: true,
        }
    }
}

pub async fn prefs(ctx: &Ctx) -> Prefs {
    db::get_setting(&ctx.pool, PREFS_KEY)
        .await
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

/// Valida y guarda las preferencias (las desconocidas se descartan).
pub async fn set_prefs(ctx: &Ctx, v: &Value) -> Result<Prefs> {
    let mut p: Prefs = serde_json::from_value(v.clone())?;
    p.auto_fetch_minutes = p.auto_fetch_minutes.clamp(5, 240);
    if !["all", "pinned"].contains(&p.auto_fetch_scope.as_str()) {
        p.auto_fetch_scope = "all".into();
    }
    if !["ff-only", "merge", "rebase"].contains(&p.pull_mode.as_str()) {
        p.pull_mode = "ff-only".into();
    }
    p.identities.retain(|_, i| !i.name.trim().is_empty() && i.email.contains('@'));
    p.git_path = p.git_path.trim().to_string();
    if !p.git_path.is_empty() {
        git::runner::probe_git(&p.git_path).await?;
    }
    p.commit_prompt = p.commit_prompt.trim().chars().take(4000).collect();
    git::runner::set_git_bin(&p.git_path);
    db::set_setting(&ctx.pool, PREFS_KEY, &serde_json::to_value(&p)?).await?;
    Ok(p)
}

async fn refresh(ctx: &Ctx, id: i64, path: &str) -> Option<db::Project> {
    let s = git::summary(path).await;
    db::save_git_summary(&ctx.pool, id, &s).await.ok()?;
    db::get_project(&ctx.pool, id).await.ok()
}

// ── Auto-fetch ──────────────────────────────────────────────────────────

/// Revisa cada 30 s si toca hacer fetch según las preferencias (que pueden cambiar en vivo).
pub fn spawn_auto_fetch(ctx: Arc<Ctx>) {
    tokio::spawn(async move {
        let mut last: Option<Instant> = None;
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let p = prefs(&ctx).await;
            if !p.auto_fetch {
                last = None;
                continue;
            }
            let due = last.is_none_or(|t| t.elapsed() >= Duration::from_secs(p.auto_fetch_minutes * 60));
            if due {
                last = Some(Instant::now());
                auto_fetch(&ctx, &p).await;
            }
        }
    });
}

async fn auto_fetch(ctx: &Arc<Ctx>, p: &Prefs) {
    let Ok(all) = db::git_projects(&ctx.pool).await else { return };
    let targets: Vec<_> = all
        .into_iter()
        .filter(|x| x.status != "archivado" && x.upstream.is_some())
        .filter(|x| p.auto_fetch_scope != "pinned" || x.pinned)
        .collect();
    if targets.is_empty() {
        return;
    }
    let sem = Arc::new(Semaphore::new(PARALLEL));
    let mut set = tokio::task::JoinSet::new();
    for x in targets {
        let (ctx, sem) = (ctx.clone(), sem.clone());
        set.spawn(async move {
            let _permit = sem.acquire_owned().await;
            // Base real (no la guardada, que puede ser vieja si se hizo pull o fetch por fuera).
            let before = git::summary(&x.path).await.behind;
            let res = git::fetch(&x.path, true).await;
            let after = refresh(&ctx, x.id, &x.path).await;
            (before, res, after)
        });
    }
    let (mut fetched, mut failed, mut skipped) = (0, 0, 0);
    let mut changed = Vec::new();
    let mut newly_behind = Vec::new();
    while let Some(Ok((before, res, after))) = set.join_next().await {
        match &res {
            Ok(_) => fetched += 1,
            Err(e) if e.to_string() == "ocupado" => skipped += 1,
            Err(_) => failed += 1,
        }
        if let Some(a) = after {
            if a.behind > before {
                newly_behind.push(json!({ "id": a.id, "name": a.name, "behind": a.behind }));
            }
            changed.push(a);
        }
    }
    ctx.emit("projects.changed", json!({ "projects": changed }));
    ctx.emit(
        "git.autoFetch",
        json!({ "fetched": fetched, "failed": failed, "skipped": skipped, "newlyBehind": newly_behind }),
    );
}

// ── Acciones en lote ────────────────────────────────────────────────────

/// Ejecuta fetch, pull, push, rama (crear o cambiar) o commit en varios proyectos a la vez.
/// Emite `git.bulkItem` por proyecto (running → ok | error | skipped) y devuelve el resumen.
/// `params`: `{name, base?}` para rama; `{message}` para commit (nunca hace push).
pub async fn bulk(ctx: &Arc<Ctx>, op: &str, ids: &[i64], bulk_id: &str, params: &Value) -> Result<Value> {
    if !["fetch", "pull", "push", "branch", "commit"].contains(&op) {
        anyhow::bail!("operación en lote desconocida: {op}");
    }
    let branch_name = params.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    let branch_base = params.get("base").and_then(Value::as_str).map(str::trim).filter(|b| !b.is_empty()).map(str::to_string);
    let message = params.get("message").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    if op == "branch" {
        if branch_name.is_empty() || branch_name.starts_with('-') || branch_name.chars().any(|c| c.is_whitespace() || c.is_control()) {
            anyhow::bail!("nombre de rama inválido");
        }
        let ok = tokio::process::Command::new(git::runner::git_program())
            .args(["check-ref-format", "--branch", &branch_name])
            .output()
            .await
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !ok {
            anyhow::bail!("nombre de rama inválido: {branch_name}");
        }
    }
    if op == "commit" && message.is_empty() {
        anyhow::bail!("escribe el mensaje del commit");
    }
    let p = prefs(ctx).await;
    let sem = Arc::new(Semaphore::new(PARALLEL));
    let mut set = tokio::task::JoinSet::new();
    for &id in ids {
        let (ctx, sem, op, bulk_id) = (ctx.clone(), sem.clone(), op.to_string(), bulk_id.to_string());
        let (branch_name, branch_base, message) = (branch_name.clone(), branch_base.clone(), message.clone());
        let autostash = p.autostash;
        set.spawn(async move {
            let emit = |status: &str, message: String, project: Option<&db::Project>| {
                ctx.emit(
                    "git.bulkItem",
                    json!({ "bulkId": bulk_id, "projectId": id, "status": status, "message": message, "project": project }),
                );
            };
            let Ok(mut x) = db::get_project(&ctx.pool, id).await else {
                emit("skipped", "no existe".into(), None);
                return "skipped";
            };
            // El commit decide con el estado real del disco, no con el guardado.
            if op == "commit" && x.has_git && !x.missing {
                if let Some(fresh) = refresh(&ctx, x.id, &x.path).await {
                    x = fresh;
                }
            }
            let local = op == "branch" || op == "commit";
            let skip = if !x.has_git || x.missing {
                Some("sin repositorio disponible")
            } else if local && x.op_state.is_some() {
                Some("tiene una operación en curso")
            } else if op == "commit" && x.dirty_count == 0 {
                Some("no tiene cambios")
            } else if local {
                None
            } else if x.upstream.is_none() {
                Some("la rama no tiene upstream")
            } else if op != "fetch" && x.op_state.is_some() {
                Some("tiene una operación en curso")
            } else if op == "push" && x.ahead == 0 {
                Some("nada por enviar")
            } else {
                None
            };
            if let Some(why) = skip {
                emit("skipped", why.into(), Some(&x));
                return "skipped";
            }
            let _permit = sem.acquire_owned().await;
            emit("running", String::new(), Some(&x));
            let res = match op.as_str() {
                "fetch" => git::fetch(&x.path, false).await,
                // En lote siempre se pide solo avanzar: nunca crea merges ni reescribe.
                "pull" => git::pull(&x.path, "ff-only", autostash).await,
                "branch" => bulk_branch(&x.path, &branch_name, branch_base.as_deref(), autostash).await,
                "commit" => {
                    let o = git::work::CommitOpts { all: true, ..Default::default() };
                    git::work::commit(&x.path, &message, &o).await
                }
                _ => git::push(&x.path).await,
            };
            let after = refresh(&ctx, x.id, &x.path).await;
            match res {
                Ok(_) => {
                    emit("ok", String::new(), after.as_ref());
                    "ok"
                }
                Err(e) => {
                    emit("error", format!("{e:#}"), after.as_ref());
                    "error"
                }
            }
        });
    }
    let mut count: HashMap<&str, usize> = HashMap::new();
    while let Some(r) = set.join_next().await {
        *count.entry(r.unwrap_or("error")).or_default() += 1;
    }
    Ok(json!({
        "ok": count.get("ok").copied().unwrap_or(0),
        "failed": count.get("error").copied().unwrap_or(0),
        "skipped": count.get("skipped").copied().unwrap_or(0),
    }))
}

/// Rama por tarea: si existe se cambia a ella; si no, se crea desde `base` (o HEAD) y se cambia.
async fn bulk_branch(path: &str, name: &str, base: Option<&str>, autostash: bool) -> Result<String> {
    let exists = git::read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")]).await.is_ok();
    let current = git::read(path, &["branch", "--show-current"]).await.map(|s| s.trim().to_string()).unwrap_or_default();
    if current == name {
        return Ok(format!("ya estaba en {name}"));
    }
    if exists {
        return git::switch(path, name, autostash).await;
    }
    // Repo sin commits: la rama nueva es simplemente la rama sin nacer.
    if git::read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.is_err() {
        if base.is_some() {
            anyhow::bail!("el repo no tiene commits: no hay base de la que partir");
        }
        let _g = git::lock(path).await;
        git::write(path, &["symbolic-ref", "HEAD", &format!("refs/heads/{name}")]).await?;
        return Ok(format!("rama {name} (sin commits todavía)"));
    }
    match base {
        None => git::refs::create_branch(path, name, None, true).await,
        Some(b) => {
            if git::read(path, &["rev-parse", "-q", "--verify", &format!("{b}^{{commit}}")]).await.is_err() {
                anyhow::bail!("no existe la base «{b}» en este repo");
            }
            // Se crea sin cambiar y luego se cambia con el autostash de las preferencias.
            git::refs::create_branch(path, name, Some(b), false).await?;
            match git::switch(path, name, autostash).await {
                Ok(o) => Ok(o),
                Err(e) => {
                    let _ = git::write(path, &["branch", "-D", "--", name]).await;
                    Err(e)
                }
            }
        }
    }
}

#[cfg(test)]
mod bulk_tests {
    use super::*;

    fn sh(dir: &std::path::Path, args: &[&str]) {
        let o = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    #[tokio::test]
    async fn bulk_branch_and_commit_across_repos() {
        let base = std::env::temp_dir().join(format!("kerbero-bulk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let pool = db::open(&base.join("k.sqlite")).await.unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let ctx = Arc::new(Ctx { pool, out: tx, ptys: Default::default(), agents: Default::default(), data_dir: base.clone() });
        let mut ids = vec![];
        for (i, name) in ["svc-a", "svc-b", "svc-c"].iter().enumerate() {
            let d = base.join(name);
            std::fs::create_dir_all(&d).unwrap();
            sh(&d, &["init", "-q", "-b", "main"]);
            sh(&d, &["config", "user.name", "t"]);
            sh(&d, &["config", "user.email", "t@t"]);
            std::fs::write(d.join("a.txt"), "a\n").unwrap();
            sh(&d, &["add", "."]);
            sh(&d, &["commit", "-qm", "base"]);
            // svc-b ya tiene la rama; svc-c tiene un merge a medias (se omite).
            if i == 1 {
                sh(&d, &["branch", "tarea-42"]);
            }
            let id = sqlx::query("INSERT INTO projects (path, name, group_name, has_git, created_at, updated_at) VALUES (?, ?, 'g', 1, 0, 0)")
                .bind(d.to_string_lossy().to_string())
                .bind(*name)
                .execute(&ctx.pool)
                .await
                .unwrap()
                .last_insert_rowid();
            refresh(&ctx, id, &d.to_string_lossy()).await;
            ids.push(id);
        }
        let c = base.join("svc-c");
        std::fs::write(c.join(".git/MERGE_HEAD"), "0000000000000000000000000000000000000000\n").unwrap();
        refresh(&ctx, ids[2], &c.to_string_lossy()).await;
        assert!(bulk(&ctx, "branch", &ids, "b1", &json!({ "name": "mala rama" })).await.is_err());
        let r = bulk(&ctx, "branch", &ids, "b1", &json!({ "name": "tarea-42" })).await.unwrap();
        assert_eq!((r["ok"].as_u64(), r["skipped"].as_u64()), (Some(2), Some(1)));
        for n in ["svc-a", "svc-b"] {
            let b = git::read(&base.join(n).to_string_lossy(), &["branch", "--show-current"]).await.unwrap();
            assert_eq!(b.trim(), "tarea-42");
        }
        std::fs::remove_file(c.join(".git/MERGE_HEAD")).unwrap();
        // Commit en lote: solo donde hay cambios; nunca push.
        std::fs::write(base.join("svc-a/a.txt"), "cambio\n").unwrap();
        std::fs::write(base.join("svc-a/nuevo.txt"), "n\n").unwrap();
        for id in &ids {
            let p = db::get_project(&ctx.pool, *id).await.unwrap();
            refresh(&ctx, p.id, &p.path).await;
        }
        assert!(bulk(&ctx, "commit", &ids, "b2", &json!({ "message": "" })).await.is_err());
        let r = bulk(&ctx, "commit", &ids, "b2", &json!({ "message": "chore: tarea 42" })).await.unwrap();
        assert_eq!((r["ok"].as_u64(), r["skipped"].as_u64()), (Some(1), Some(2)));
        let a = base.join("svc-a");
        assert_eq!(git::read(&a.to_string_lossy(), &["log", "-1", "--format=%s"]).await.unwrap().trim(), "chore: tarea 42");
        assert!(git::status(&a.to_string_lossy()).await.unwrap().files.is_empty(), "también los nuevos");
        // Repo sin commits: la rama nueva queda como la rama sin nacer.
        let e = base.join("vacio");
        std::fs::create_dir_all(&e).unwrap();
        sh(&e, &["init", "-q", "-b", "main"]);
        let eid = sqlx::query("INSERT INTO projects (path, name, group_name, has_git, created_at, updated_at) VALUES (?, 'vacio', 'g', 1, 0, 0)")
            .bind(e.to_string_lossy().to_string())
            .execute(&ctx.pool)
            .await
            .unwrap()
            .last_insert_rowid();
        let r = bulk(&ctx, "branch", &[eid], "b3", &json!({ "name": "tarea-7" })).await.unwrap();
        assert_eq!(r["ok"].as_u64(), Some(1));
        assert_eq!(git::read(&e.to_string_lossy(), &["symbolic-ref", "--short", "HEAD"]).await.unwrap().trim(), "tarea-7");
        let _ = std::fs::remove_dir_all(&base);
    }
}
