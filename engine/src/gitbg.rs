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

/// Ejecuta fetch, pull o push en varios proyectos a la vez. Emite `git.bulkItem` por proyecto
/// (running → ok | error | skipped) y devuelve el resumen al terminar.
pub async fn bulk(ctx: &Arc<Ctx>, op: &str, ids: &[i64], bulk_id: &str) -> Result<Value> {
    if !["fetch", "pull", "push"].contains(&op) {
        anyhow::bail!("operación en lote desconocida: {op}");
    }
    let p = prefs(ctx).await;
    let sem = Arc::new(Semaphore::new(PARALLEL));
    let mut set = tokio::task::JoinSet::new();
    for &id in ids {
        let (ctx, sem, op, bulk_id) = (ctx.clone(), sem.clone(), op.to_string(), bulk_id.to_string());
        let autostash = p.autostash;
        set.spawn(async move {
            let emit = |status: &str, message: String, project: Option<&db::Project>| {
                ctx.emit(
                    "git.bulkItem",
                    json!({ "bulkId": bulk_id, "projectId": id, "status": status, "message": message, "project": project }),
                );
            };
            let Ok(x) = db::get_project(&ctx.pool, id).await else {
                emit("skipped", "no existe".into(), None);
                return "skipped";
            };
            let skip = if !x.has_git || x.missing {
                Some("sin repositorio disponible")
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
