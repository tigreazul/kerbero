//! Kerbero Core Engine: JSON-RPC 2.0 (una línea por mensaje) sobre stdio.

mod agent;
mod agentiso;
mod commands;
mod search;
mod stats;
mod ai;
mod db;
mod git;
mod gitbg;
mod pty;
mod resources;
mod scanner;
mod undo;

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

pub struct Ctx {
    pub pool: SqlitePool,
    pub out: mpsc::UnboundedSender<String>,
    pub ptys: pty::PtyManager,
    pub agents: agent::AgentManager,
    /// Carpeta de datos de la app (junto a la base de datos).
    pub data_dir: PathBuf,
}

impl Ctx {
    /// Notificación JSON-RPC (sin id) hacia el host.
    pub fn emit(&self, method: &str, params: Value) {
        let _ = self
            .out
            .send(json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string());
    }
}

/// Fecha y hora local legible (para mensajes como los de los stash de respaldo).
pub fn fmt_local_time() -> String {
    std::process::Command::new("date")
        .arg("+%Y-%m-%d %H:%M")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| now().to_string())
}

/// Nanosegundos actuales (para nombres temporales únicos).
pub fn now_nanos() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn p_str(p: &Value, k: &str) -> Result<String> {
    p.get(k)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| anyhow!("falta el parámetro '{k}'"))
}

fn p_i64(p: &Value, k: &str) -> Result<i64> {
    p.get(k)
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("falta el parámetro '{k}'"))
}

fn p_strs(p: &Value, k: &str) -> Vec<String> {
    p.get(k)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

fn main() -> Result<()> {
    // Pila amplia en los hilos del runtime: el future de `dispatch` (muchos métodos) es grande,
    // sobre todo en builds de depuración, y la pila por defecto (2 MB) se desborda.
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(16 * 1024 * 1024)
        .build()?
        .block_on(Box::pin(run()))
}

async fn run() -> Result<()> {
    let mut db_path: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--db" {
            db_path = args.next().map(PathBuf::from);
        }
    }
    let db_path = db_path.ok_or_else(|| anyhow!("uso: kerbero-engine --db <ruta.sqlite>"))?;
    let pool = db::open(&db_path).await?;
    let data_dir = db_path.parent().map(PathBuf::from).unwrap_or_default();

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        let mut so = tokio::io::stdout();
        while let Some(line) = rx.recv().await {
            if so.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            let _ = so.write_all(b"\n").await;
            let _ = so.flush().await;
        }
    });

    git::runner::init(tx.clone());
    let ctx = Arc::new(Ctx { pool, out: tx, ptys: pty::PtyManager::default(), agents: agent::AgentManager::default(), data_dir });
    agent::recover(&ctx).await?;
    ctx.emit("engine.ready", json!({ "version": env!("CARGO_PKG_VERSION") }));
    // Si la ruta guardada ya no sirve (brew desinstalado, etc.) se usa el git del PATH.
    let saved = gitbg::prefs(&ctx).await.git_path;
    if !saved.is_empty() && git::runner::probe_git(&saved).await.is_ok() {
        git::runner::set_git_bin(&saved);
    }
    gitbg::spawn_auto_fetch(ctx.clone());

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let req: Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(e) => {
                    let _ = ctx.out.send(
                        json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":e.to_string()}})
                            .to_string(),
                    );
                    return;
                }
            };
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            let method = req.get("method").and_then(Value::as_str).unwrap_or("").to_string();
            let params = req.get("params").cloned().unwrap_or(Value::Null);
            // En el heap: el future de dispatch es grande (muchos métodos) y desborda la pila del hilo.
            let res = Box::pin(dispatch(&ctx, &method, params)).await;
            if id.is_null() {
                return;
            }
            let msg = match res {
                Ok(v) => json!({"jsonrpc":"2.0","id":id,"result":v}),
                Err(e) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":format!("{e:#}")}}),
            };
            let _ = ctx.out.send(msg.to_string());
        });
    }

    // stdin cerrado: el host terminó.
    ctx.ptys.kill_all();
    ctx.agents.kill_all();
    agent::sweep_run_dir(&ctx);
    drop(ctx);
    let _ = tokio::time::timeout(std::time::Duration::from_millis(300), writer).await;
    Ok(())
}

async fn project_path(ctx: &Ctx, p: &Value) -> Result<(i64, String)> {
    let id = p_i64(p, "projectId")?;
    let path = db::project_path(&ctx.pool, id).await?;
    if !std::path::Path::new(&path).is_dir() {
        bail!("la carpeta no está disponible: {path}");
    }
    Ok((id, path))
}

/// Tras una operación git, refresca el resumen guardado del proyecto.
async fn refresh(ctx: &Ctx, id: i64, path: &str) -> Result<Value> {
    let s = git::summary(path).await;
    db::save_git_summary(&ctx.pool, id, &s).await?;
    Ok(serde_json::to_value(db::get_project(&ctx.pool, id).await?)?)
}

/// Envuelve los métodos deshacibles: guarda el estado de antes y, si salen bien, la acción.
async fn dispatch(ctx: &Arc<Ctx>, method: &str, p: Value) -> Result<Value> {
    // Continuar u omitir una operación mueve HEAD sin registrarse: lo guardado queda obsoleto.
    if matches!(method, "git.opAction" | "git.fetch" | "git.stashApply" | "git.applyPatch" | "git.submoduleUpdate" | "git.unshallow") {
        if let Ok((_, path)) = project_path(ctx, &p).await {
            undo::invalidate(&path);
        }
    }
    // Comprobar un patch o aplicarlo sin commits no mueve HEAD: no debe tocar el deshacer.
    let plain_patch = method == "git.applyPatchText" && (p.get("check").and_then(Value::as_bool) == Some(true) || p.get("am").and_then(Value::as_bool) != Some(true));
    if undo::label(method).is_none() || plain_patch {
        return dispatch_inner(ctx, method, p).await;
    }
    let Ok((_, path)) = project_path(ctx, &p).await else {
        return dispatch_inner(ctx, method, p).await;
    };
    // Estado previo, operación y registro con el lock del repo tomado todo el tramo: otra
    // operación no puede colarse entre medio y quedar incluida en el «deshacer».
    git::runner::with_lock(&path, async {
        let before = undo::before(&path, method, &p).await;
        let res = dispatch_inner(ctx, method, p.clone()).await;
        if res.is_ok() {
            undo::record(&path, method, &p, before).await;
        }
        res
    })
    .await
}

async fn dispatch_inner(ctx: &Arc<Ctx>, method: &str, p: Value) -> Result<Value> {
    match method {
        "app.info" => {
            let saved = gitbg::prefs(ctx).await.git_path;
            let git_path_error = if saved.is_empty() {
                None
            } else {
                git::runner::probe_git(&saved).await.err().map(|e| format!("{e:#}: se usa el git del PATH"))
            };
            Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "git": git::version().await,
            "gitPathError": git_path_error,
            "providers": ai::providers().await,
        }))
        }

        // ── Carpetas raíz ───────────────────────────────────────────
        "roots.list" => Ok(serde_json::to_value(db::roots(&ctx.pool).await?)?),
        "roots.add" => {
            let path = p_str(&p, "path")?;
            if !std::path::Path::new(&path).is_dir() {
                bail!("no es una carpeta: {path}");
            }
            db::add_root(&ctx.pool, path.trim_end_matches('/')).await?;
            scanner::scan_all(ctx).await
        }
        "roots.remove" => {
            db::remove_root(&ctx.pool, p_i64(&p, "id")?).await?;
            Ok(json!(true))
        }

        // ── Proyectos ───────────────────────────────────────────────
        "projects.list" => Ok(json!({
            "projects": db::projects(&ctx.pool).await?,
            "groups": db::groups(&ctx.pool).await?,
        })),
        "projects.scan" => scanner::scan_all(ctx).await,
        "projects.search" => Ok(json!(db::search(&ctx.pool, &p_str(&p, "q")?).await?)),
        "projects.add" => {
            let path = p_str(&p, "path")?;
            let group = p_str(&p, "group")?;
            let id = scanner::add_single(ctx, path.trim_end_matches('/'), group.trim()).await?;
            // Nombre opcional elegido en el formulario (vacío = el de la carpeta).
            if let Some(name) = p.get("name").and_then(Value::as_str) {
                db::update_project(&ctx.pool, id, &json!({ "name": name })).await?;
            }
            Ok(serde_json::to_value(db::get_project(&ctx.pool, id).await?)?)
        }
        "projects.suggestDir" => Ok(json!(scanner::suggest_dir(ctx, p_str(&p, "group")?.trim()).await?)),
        "projects.clone" => {
            let group = p_str(&p, "group")?;
            let dest = scanner::new_dest(&p_str(&p, "parent")?, &p_str(&p, "name")?)?;
            let dest = dest.to_string_lossy().into_owned();
            let o: git::CloneOpts = serde_json::from_value(p.get("options").cloned().unwrap_or(json!({})))?;
            git::clone_with(p_str(&p, "url")?.trim(), &dest, &o).await?;
            let id = scanner::add_single(ctx, &dest, group.trim()).await?;
            Ok(serde_json::to_value(db::get_project(&ctx.pool, id).await?)?)
        }
        "projects.create" => {
            let group = p_str(&p, "group")?;
            let dest = scanner::new_dest(&p_str(&p, "parent")?, &p_str(&p, "name")?)?;
            // Se valida antes de crear la carpeta: un error no debe dejarla a medias.
            if p.get("gitInit").and_then(Value::as_bool).unwrap_or(false) {
                git::valid_branch(p.get("initialBranch").and_then(Value::as_str).map(str::trim).filter(|b| !b.is_empty()).unwrap_or("main")).await?;
            }
            std::fs::create_dir_all(&dest)?;
            git::templates::write(&dest, &p_strs(&p, "gitignore"))?;
            let dest = dest.to_string_lossy().into_owned();
            let mut warning = None;
            if p.get("gitInit").and_then(Value::as_bool).unwrap_or(false) {
                git::init_with(&dest, p.get("initialBranch").and_then(Value::as_str)).await?;
                if p.get("firstCommit").and_then(Value::as_bool).unwrap_or(false) {
                    let desc = p.get("description").and_then(Value::as_str).unwrap_or("");
                    // Sin identidad de git el proyecto se crea igual; se avisa.
                    if let Err(e) = git::first_commit(&dest, &p_str(&p, "name")?, desc).await {
                        warning = Some(format!("No se pudo crear el primer commit: {e:#}"));
                    }
                }
            }
            let id = scanner::add_single(ctx, &dest, group.trim()).await?;
            if let Some(w) = warning {
                ctx.emit("app.warning", json!({ "message": w }));
            }
            Ok(serde_json::to_value(db::get_project(&ctx.pool, id).await?)?)
        }
        "projects.update" => {
            let id = p_i64(&p, "id")?;
            db::update_project(&ctx.pool, id, &p).await?;
            Ok(serde_json::to_value(db::get_project(&ctx.pool, id).await?)?)
        }
        // ── Entornos y subentornos ──────────────────────────────────
        "groups.create" => {
            let color = p.get("color").and_then(Value::as_str);
            let folders = p_strs(&p, "folders");
            let root = p.get("root").and_then(Value::as_str);
            let take_root = p.get("takeRoot").and_then(Value::as_bool).unwrap_or(false);
            let r = scanner::create_env(ctx, &p_str(&p, "name")?, color, root, &folders, take_root).await?;
            Ok(json!({ "groups": db::groups(&ctx.pool).await?, "group": r["group"], "ids": r["ids"] }))
        }
        "groups.update" => {
            let name = p_str(&p, "name")?;
            // "path": carpeta nueva; null o "" = quitarle la carpeta. Ausente = no se toca.
            if let Some(v) = p.get("path") {
                scanner::set_env_root(ctx, &name, v.as_str()).await?;
            }
            db::update_group(&ctx.pool, &name, &p).await?;
            Ok(json!(db::groups(&ctx.pool).await?))
        }
        "fs.listDirs" => scanner::list_dirs(ctx, &p_str(&p, "path")?).await,
        "projects.import" => {
            // group ausente/null: la carpeta es un entorno nuevo; "" = proyecto suelto.
            let group = p.get("group").and_then(Value::as_str);
            scanner::import_folder(ctx, &p_str(&p, "path")?, group).await
        }
        "groups.remove" => {
            // Varios a la vez (p. ej. subentornos elegidos); solo se ocultan, nada se mueve.
            let names: Vec<String> = serde_json::from_value(p.get("names").cloned().unwrap_or(json!([])))?;
            if names.is_empty() {
                bail!("indica qué quitar");
            }
            let mut hidden = 0;
            for n in &names {
                hidden += db::remove_group(&ctx.pool, n).await?;
            }
            Ok(json!({ "groups": db::groups(&ctx.pool).await?, "hidden": hidden }))
        }
        "projects.refresh" => {
            let (id, path) = project_path(ctx, &p).await?;
            refresh(ctx, id, &path).await
        }
        "projects.resources" => {
            let (id, path) = project_path(ctx, &p).await?;
            resources::view(ctx, id, &path).await
        }
        "projects.setResource" => {
            let (id, path) = project_path(ctx, &p).await?;
            let on = p.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            resources::set(ctx, id, &path, &p_str(&p, "kind")?, &p_str(&p, "name")?, on).await?;
            resources::view(ctx, id, &path).await
        }
        "projects.readme" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(scanner::find_readme(std::path::Path::new(&path))))
        }

        // ── Git ─────────────────────────────────────────────────────
        "git.status" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::status(&path).await?)?)
        }
        "git.log" => {
            let (_, path) = project_path(ctx, &p).await?;
            let limit = p.get("limit").and_then(Value::as_i64).unwrap_or(30);
            Ok(serde_json::to_value(git::log(&path, limit).await?)?)
        }
        "git.diff" => {
            let (_, path) = project_path(ctx, &p).await?;
            let mode = git::DiffMode::parse(p.get("mode").and_then(Value::as_str))?;
            Ok(json!(git::diff(&path, &p_strs(&p, "files"), 200_000, mode).await?))
        }
        "git.commit" => {
            let (id, path) = project_path(ctx, &p).await?;
            let files = p_strs(&p, "files");
            let message = p_str(&p, "message")?;
            let push = p.get("push").and_then(Value::as_bool).unwrap_or(false);
            let out = git::commit(&path, &files, &message, push).await;
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.push" | "git.pull" | "git.init" | "git.fetch" => {
            let (id, path) = project_path(ctx, &p).await?;
            let flag = |k: &str| p.get(k).and_then(Value::as_bool);
            let out = match method {
                "git.push" => {
                    let o = git::PushOpts {
                        remote: p.get("remote").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
                        branch: p.get("branch").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
                        set_upstream: flag("setUpstream").unwrap_or(false),
                        force_with_lease: flag("forceWithLease").unwrap_or(false),
                        tags: flag("tags").unwrap_or(false),
                    };
                    git::push_with(&path, &o).await
                }
                "git.pull" => {
                    let prefs = gitbg::prefs(ctx).await;
                    let mode = p.get("mode").and_then(Value::as_str).unwrap_or(&prefs.pull_mode).to_string();
                    git::pull(&path, &mode, flag("autostash").unwrap_or(prefs.autostash)).await
                }
                "git.fetch" => git::fetch(&path, false).await,
                _ => git::init_with(&path, p.get("initialBranch").and_then(Value::as_str)).await,
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.bulk" => {
            let ids: Vec<i64> = p
                .get("projectIds")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_i64).collect())
                .unwrap_or_default();
            for id in &ids {
                if let Ok(path) = db::project_path(&ctx.pool, *id).await {
                    undo::invalidate(&path);
                }
            }
            gitbg::bulk(ctx, &p_str(&p, "op")?, &ids, &p_str(&p, "bulkId")?, &p).await
        }
        "git.remotes" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::remote::remotes(&path).await?)?)
        }
        "git.remoteAdd" | "git.remoteRemove" | "git.remoteRename" | "git.remoteSetUrl" => {
            let (id, path) = project_path(ctx, &p).await?;
            let name = p_str(&p, "name")?;
            let out = match method {
                "git.remoteAdd" => git::remote::remote_add(&path, &name, p_str(&p, "url")?.trim()).await,
                "git.remoteRemove" => git::remote::remote_remove(&path, &name).await,
                "git.remoteRename" => git::remote::remote_rename(&path, &name, p_str(&p, "newName")?.trim()).await,
                _ => git::remote::remote_set_url(&path, &name, p_str(&p, "url")?.trim()).await,
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.remoteTest" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::remote::remote_test(&path, &p_str(&p, "name")?).await?))
        }
        "git.webUrl" => {
            let (_, path) = project_path(ctx, &p).await?;
            let target = p.get("target").and_then(Value::as_str);
            Ok(json!(git::remote::web_url(&path, &p_str(&p, "kind")?, target).await?))
        }
        "git.hosting" => Ok(serde_json::to_value(git::remote::hosting_status().await)?),
        "git.publish" => {
            let (id, path) = project_path(ctx, &p).await?;
            let private = p.get("private").and_then(Value::as_bool).unwrap_or(true);
            let out = git::remote::publish(&path, &p_str(&p, "provider")?, p_str(&p, "name")?.trim(), private).await;
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.identity" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::remote::identity(&path).await?)?)
        }
        "git.setIdentity" => {
            let (id, path) = project_path(ctx, &p).await?;
            git::remote::set_identity(&path, &p_str(&p, "name")?, &p_str(&p, "email")?).await?;
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": "", "project": project }))
        }
        "git.prefs" => Ok(serde_json::to_value(gitbg::prefs(ctx).await)?),
        "git.setPrefs" => Ok(serde_json::to_value(gitbg::set_prefs(ctx, &p).await?)?),
        "git.branches" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::branches(&path).await?))
        }
        "git.switch" => {
            let (id, path) = project_path(ctx, &p).await?;
            let autostash = p.get("autostash").and_then(Value::as_bool).unwrap_or(false);
            let out = git::switch(&path, &p_str(&p, "branch")?, autostash).await;
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.opAction" => {
            let (id, path) = project_path(ctx, &p).await?;
            let out = git::op_action(&path, &p_str(&p, "action")?).await;
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.removeIndexLock" => {
            let (id, path) = project_path(ctx, &p).await?;
            let out = git::remove_index_lock(&path).await;
            let project = refresh(ctx, id, &path).await?;
            out?;
            Ok(json!({ "project": project }))
        }
        "git.activity" => {
            let repo = match p.get("projectId").and_then(Value::as_i64) {
                Some(id) => Some(db::project_path(&ctx.pool, id).await?),
                None => None,
            };
            Ok(serde_json::to_value(git::activity(repo.as_deref()))?)
        }
        "git.clearActivity" => {
            let repo = match p.get("projectId").and_then(Value::as_i64) {
                Some(id) => Some(db::project_path(&ctx.pool, id).await?),
                None => None,
            };
            git::clear_activity(repo.as_deref());
            Ok(Value::Null)
        }
        "git.cancel" => {
            let id = p.get("id").and_then(Value::as_u64).ok_or_else(|| anyhow!("falta el parámetro 'id'"))?;
            Ok(json!(git::cancel(id)))
        }
        "git.discard" => {
            let (id, path) = project_path(ctx, &p).await?;
            let files = p_strs(&p, "files");
            let out = match p.get("side").and_then(Value::as_str) {
                Some("unstaged") => git::work::discard_worktree(&path, &files).await,
                _ => git::discard(&path, &files).await,
            };
            let project = refresh(ctx, id, &path).await?;
            out?;
            Ok(json!({ "project": project }))
        }

        // ── IA ──────────────────────────────────────────────────────
        "ai.providers" => Ok(json!(ai::providers().await)),
        "ai.commitMessage" => {
            let (_, path) = project_path(ctx, &p).await?;
            let provider = p_str(&p, "provider")?;
            let model = p.get("model").and_then(Value::as_str).map(str::to_string);
            let files = p_strs(&p, "files");
            let diff = match p.get("mode").and_then(Value::as_str) {
                // Amend: el commit resultante es lo preparado contra el padre del último commit.
                Some("amend") => git::read_diff_amend(&path).await?,
                m => git::diff(&path, &files, 60_000, git::DiffMode::parse(m)?).await?,
            };
            if diff.trim().is_empty() {
                bail!("no hay cambios para describir");
            }
            let prompt = gitbg::prefs(ctx).await.commit_prompt;
            Ok(json!(ai::commit_message(&provider, model.as_deref(), &diff, Some(&prompt)).await?))
        }
        "ai.defaultCommitPrompt" => Ok(json!(ai::COMMIT_PROMPT)),
        "ai.cancel" => Ok(json!(ai::cancel(&p_str(&p, "jobId")?))),
        "git.aiRange" => {
            let (_, path) = project_path(ctx, &p).await?;
            let s = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_string);
            let main_first = p.get("prefer").and_then(Value::as_str) == Some("main");
            Ok(serde_json::to_value(git::aictx::range_with(&path, s("base").as_deref(), s("head").as_deref(), main_first).await?)?)
        }
        "ai.explain" | "ai.review" | "ai.prText" | "ai.composeCommits" => {
            let (_, path) = project_path(ctx, &p).await?;
            let provider = p_str(&p, "provider")?;
            let model = p.get("model").and_then(Value::as_str).map(str::to_string);
            let job = p.get("jobId").and_then(Value::as_str).map(str::to_string);
            let (model, job) = (model.as_deref(), job.as_deref());
            let s = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_string).filter(|x| !x.trim().is_empty());
            match method {
                "ai.explain" => match s("rev") {
                    Some(rev) => {
                        let input = git::aictx::commit_input(&path, &rev, 60_000).await?;
                        Ok(json!({ "text": ai::explain(&provider, model, &input, job).await? }))
                    }
                    None => {
                        let r = git::aictx::range_with(&path, s("base").as_deref(), s("head").as_deref(), true).await?;
                        if r.commits == 0 {
                            bail!("no hay commits en {}..{}", r.base, r.head);
                        }
                        let input = git::aictx::range_input(&path, &r, 60_000).await?;
                        Ok(json!({ "text": ai::explain(&provider, model, &input, job).await?, "range": r }))
                    }
                },
                "ai.review" => {
                    let r = git::aictx::range(&path, s("base").as_deref(), s("head").as_deref()).await?;
                    let input = git::aictx::review_input(&path, &r, 100_000).await?;
                    let v = ai::review(&provider, model, &input.text, job).await?;
                    let (summary, findings) = ai::parse_review(&v, &input.files);
                    Ok(json!({ "range": r, "summary": summary, "findings": findings, "dropped": input.dropped }))
                }
                "ai.prText" => {
                    let r = git::aictx::range_with(&path, s("base").as_deref(), s("head").as_deref(), true).await?;
                    if r.commits == 0 {
                        bail!("la rama no tiene commits respecto a {}", r.base);
                    }
                    let input = git::aictx::range_input(&path, &r, 60_000).await?;
                    let (title, body) = ai::pr_text(&provider, model, &input, job).await?;
                    // Página para abrir el PR en la web (si el remoto es de un hosting conocido).
                    // Rama destino sin el prefijo del remoto (origin/release/1.0 → release/1.0).
                    let remote_ref = git::read(&path, &["rev-parse", "-q", "--verify", &format!("refs/remotes/{}", r.base)]).await.is_ok();
                    let into = match r.base.split_once('/') {
                        Some((_, b)) if remote_ref => b.to_string(),
                        _ => r.base.clone(),
                    };
                    let url = git::remote::web_url(&path, "compare", Some(&into)).await.ok();
                    Ok(json!({ "title": title, "body": body, "range": r, "url": url }))
                }
                _ => {
                    let u = git::compose::units(&path).await?;
                    let input = git::compose::plan_input(&u, 90_000);
                    let v = ai::compose(&provider, model, &input, job).await?;
                    let commits = git::compose::parse_plan(&v, &u);
                    if commits.is_empty() {
                        bail!("la IA no devolvió un plan de commits utilizable");
                    }
                    Ok(json!({ "fingerprint": u.fingerprint, "units": u.units, "excluded": u.excluded, "commits": commits }))
                }
            }
        }
        "git.composeUnits" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::compose::units(&path).await?)?)
        }
        "git.composeApply" => {
            let (id, path) = project_path(ctx, &p).await?;
            let groups: Vec<git::compose::Group> = serde_json::from_value(p.get("commits").cloned().unwrap_or(json!([])))?;
            let out = git::compose::apply(&path, &p_str(&p, "fingerprint")?, &groups).await;
            let project = refresh(ctx, id, &path).await?;
            let a = out?;
            let left = if a.left > 0 { format!("; {} cambio(s) quedan sin commitear", a.left) } else { String::new() };
            Ok(json!({ "output": format!("{} commit(s) creados{left}", a.commits), "project": project, "backup": a.backup }))
        }
        "git.stage" | "git.unstage" | "git.ignore" | "git.commitIndex" => {
            let (id, path) = project_path(ctx, &p).await?;
            let out = match method {
                "git.stage" => git::work::stage(&path, &p_strs(&p, "files")).await,
                "git.unstage" => git::work::unstage(&path, &p_strs(&p, "files")).await,
                "git.ignore" => {
                    let untrack = p.get("untrack").and_then(Value::as_bool).unwrap_or(false);
                    git::work::ignore(&path, &p_str(&p, "pattern")?, untrack).await
                }
                _ => {
                    let opts: git::work::CommitOpts = serde_json::from_value(p.get("opts").cloned().unwrap_or(json!({})))?;
                    let push = p.get("push").and_then(Value::as_bool).unwrap_or(false);
                    let out = git::work::commit(&path, &p_str(&p, "message")?, &opts).await;
                    // El commit ya entró: un push rechazado se informa aparte, no como fallo del commit.
                    let push_error = match (&out, push) {
                        (Ok(_), true) => git::push(&path).await.err().map(|e| format!("{e:#}")),
                        _ => None,
                    };
                    let project = refresh(ctx, id, &path).await?;
                    return Ok(json!({ "output": out?, "project": project, "pushError": push_error }));
                }
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.commitInfo" => {
            let (_, path) = project_path(ctx, &p).await?;
            let (last, recent, template, hooks) = tokio::join!(
                git::work::last_message(&path),
                git::work::recent_messages(&path),
                git::work::commit_template(&path),
                git::work::hooks(&path)
            );
            Ok(json!({ "lastMessage": last.unwrap_or_default(), "recent": recent, "template": template, "hooks": hooks }))
        }
        "git.ignored" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::work::ignored(&path).await?)?)
        }
        "git.history" => {
            let (_, path) = project_path(ctx, &p).await?;
            let q: git::history::LogQuery = serde_json::from_value(p.clone())?;
            Ok(serde_json::to_value(git::history::log(&path, &q).await?)?)
        }
        "git.show" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::history::show(&path, &p_str(&p, "rev")?).await?)?)
        }
        "git.diffText" => {
            let (_, path) = project_path(ctx, &p).await?;
            let q: git::history::DiffQuery = serde_json::from_value(p.clone())?;
            Ok(json!(git::history::diff_text(&path, &q, 400_000).await?))
        }
        "git.compare" => {
            let (_, path) = project_path(ctx, &p).await?;
            let b = p.get("b").and_then(Value::as_str);
            Ok(serde_json::to_value(git::history::compare(&path, &p_str(&p, "a")?, b).await?)?)
        }
        "git.tree" => {
            let (_, path) = project_path(ctx, &p).await?;
            let dir = p.get("dir").and_then(Value::as_str).unwrap_or("");
            Ok(serde_json::to_value(git::history::tree(&path, &p_str(&p, "rev")?, dir).await?)?)
        }
        "git.blobText" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::history::blob_text(&path, &p_str(&p, "rev")?, &p_str(&p, "file")?).await?))
        }
        "git.saveBlob" => {
            let (_, path) = project_path(ctx, &p).await?;
            git::history::save_blob(&path, &p_str(&p, "rev")?, &p_str(&p, "file")?, &p_str(&p, "dest")?).await?;
            Ok(Value::Null)
        }
        "git.blame" => {
            let (_, path) = project_path(ctx, &p).await?;
            let rev = p.get("rev").and_then(Value::as_str);
            Ok(serde_json::to_value(git::history::blame(&path, rev, &p_str(&p, "file")?).await?)?)
        }
        "git.lineHistory" => {
            let (_, path) = project_path(ctx, &p).await?;
            let (start, end) = (p_i64(&p, "start")? as u32, p_i64(&p, "end")? as u32);
            Ok(serde_json::to_value(git::history::line_history(&path, &p_str(&p, "file")?, start, end).await?)?)
        }
        "git.reflog" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::history::reflog(&path, p.get("limit").and_then(Value::as_i64).unwrap_or(100)).await?)?)
        }
        "git.backups" => {
            let (_, path) = project_path(ctx, &p).await?;
            let list: Vec<Value> = git::history::backups(&path).await.into_iter().map(|(r, s)| json!({ "ref": r, "short": s })).collect();
            Ok(json!(list))
        }
        "git.revert" | "git.reset" | "git.restoreFiles" | "git.branchAt" | "git.applyPatch" => {
            let (id, path) = project_path(ctx, &p).await?;
            let out = match method {
                "git.revert" => git::history::revert(&path, &p_str(&p, "rev")?).await,
                "git.reset" => git::history::reset(&path, &p_str(&p, "rev")?, &p_str(&p, "mode")?).await,
                "git.restoreFiles" => git::history::restore_files(&path, &p_str(&p, "rev")?, &p_strs(&p, "files")).await,
                "git.branchAt" => git::history::branch_at(&path, p_str(&p, "name")?.trim(), &p_str(&p, "rev")?).await,
                _ => {
                    let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
                    git::history::apply_patch(&path, &p_str(&p, "patch")?, flag("cached"), flag("reverse")).await
                }
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.undoInfo" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(undo::info(&path).await)?)
        }
        "git.undo" | "git.redo" => {
            let (id, path) = project_path(ctx, &p).await?;
            let out = if method == "git.undo" { undo::undo(&path).await } else { undo::redo(&path).await };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.predict" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::merge::predict(&path, &p_str(&p, "rev")?).await?)?)
        }
        "git.conflictFile" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::merge::conflict_file(&path, &p_str(&p, "file")?).await?)?)
        }
        "git.origFiles" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::merge::orig_files(&path).await?))
        }
        "git.rebasePlan" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::merge::rebase_plan(&path, &p_str(&p, "base")?).await?)?)
        }
        "git.bisectState" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::merge::bisect_state(&path).await?)?)
        }
        "ai.resolveConflict" => {
            let (_, path) = project_path(ctx, &p).await?;
            let c = git::merge::conflict_file(&path, &p_str(&p, "file")?).await?;
            if c.binary {
                bail!("archivo binario: elige una de las dos versiones");
            }
            let model = p.get("model").and_then(Value::as_str).map(str::to_string);
            Ok(json!(
                ai::resolve_conflict(
                    &p_str(&p, "provider")?,
                    model.as_deref(),
                    &c.path,
                    c.base.as_deref().unwrap_or(""),
                    (&c.ours_label, c.ours.as_deref().unwrap_or("")),
                    (&c.theirs_label, c.theirs.as_deref().unwrap_or("")),
                )
                .await?
            ))
        }
        "git.merge" | "git.rebase" | "git.rebaseOnto" | "git.rebaseInteractive" | "git.resolveConflict" | "git.cleanOrig"
        | "git.bisectStart" | "git.bisectMark" => {
            use git::merge as m;
            let (id, path) = project_path(ctx, &p).await?;
            let s = |k: &str| p_str(&p, k);
            let out = match method {
                "git.merge" => m::merge(&path, &s("rev")?, &serde_json::from_value(p.clone())?).await,
                "git.rebase" => m::rebase(&path, &s("onto")?, &serde_json::from_value(p.clone())?).await,
                "git.rebaseOnto" => m::rebase_onto(&path, &s("newBase")?, &s("upstream")?).await,
                "git.rebaseInteractive" => {
                    let todo: Vec<m::TodoItem> = serde_json::from_value(p.get("todo").cloned().unwrap_or(json!([])))?;
                    m::rebase_interactive(&path, &s("base")?, &todo).await
                }
                "git.resolveConflict" => {
                    m::resolve_conflict(&path, &s("file")?, &s("how")?, p.get("content").and_then(Value::as_str)).await
                }
                "git.cleanOrig" => m::clean_orig(&path).await.map(|n| format!("{n} archivo(s) .orig borrados")),
                "git.bisectStart" => m::bisect_start(&path, &s("bad")?, &s("good")?).await,
                _ => m::bisect_mark(&path, &s("mark")?).await,
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.graph" => {
            let (_, path) = project_path(ctx, &p).await?;
            let q: git::graph::GraphQuery = serde_json::from_value(p.clone())?;
            Ok(serde_json::to_value(git::graph::graph(&path, &q).await?)?)
        }
        "git.published" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::graph::published(&path, &p_strs(&p, "revs")).await?))
        }
        "git.cherryPick" | "git.squash" => {
            let (id, path) = project_path(ctx, &p).await?;
            let revs = p_strs(&p, "revs");
            let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
            let out = if method == "git.cherryPick" {
                git::graph::cherry_pick(&path, &revs, flag("recordOrigin"), flag("noCommit")).await
            } else {
                git::graph::squash(&path, &revs, &p_str(&p, "message")?, flag("allowPublished")).await
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.refs" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::refs::refs(&path).await?)?)
        }
        "git.staleBranches" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::refs::stale_branches(&path).await?)?)
        }
        "git.stashList" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::refs::stash_list(&path).await?)?)
        }
        "git.stashShow" => {
            let (_, path) = project_path(ctx, &p).await?;
            let hash = p.get("hash").and_then(Value::as_str);
            Ok(json!(git::refs::stash_show(&path, p_i64(&p, "index")? as usize, hash).await?))
        }
        "git.worktrees" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::refs::worktrees(&path).await?)?)
        }
        "git.worktreeDefaultDir" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::refs::default_worktree_dir(&path, &p_str(&p, "branch")?).to_string_lossy()))
        }
        "git.worktreeAdd" => {
            let (id, path) = project_path(ctx, &p).await?;
            let o: git::refs::WorktreeAdd = serde_json::from_value(p.clone())?;
            let dir = git::refs::worktree_add(&path, &o).await?;
            // El worktree entra al catálogo en el mismo grupo que su repo.
            let parent = db::get_project(&ctx.pool, id).await?;
            let new_id = scanner::add_single(ctx, &dir, &parent.group_name).await?;
            let setup = if parent.setup_commands.trim().is_empty() {
                None
            } else {
                Some(git::refs::run_setup(&dir, &parent.setup_commands).await.map_err(|e| format!("{e:#}")))
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({
                "output": dir,
                "project": project,
                "worktreeProject": db::get_project(&ctx.pool, new_id).await?,
                "setupError": setup.and_then(|r| r.err()),
            }))
        }
        "git.branchCreate" | "git.branchRename" | "git.branchDelete" | "git.branchDeleteRemote" | "git.checkoutRemote"
        | "git.setUpstream" | "git.fastForward" | "git.tagCreate" | "git.tagDelete" | "git.tagPush" | "git.stashPush"
        | "git.stashApply" | "git.stashDrop" | "git.stashRename" | "git.stashApplyFile" | "git.worktreeRemove"
        | "git.worktreeLock" | "git.worktreePrune" | "git.stashSnapshot" => {
            use git::refs as r;
            let (id, path) = project_path(ctx, &p).await?;
            let s = |k: &str| p_str(&p, k);
            let opt = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_string);
            let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
            let idx = || p_i64(&p, "index").map(|i| i.max(0) as usize);
            // Proyectos del catálogo en la carpeta del worktree (antes de borrarla: después ya no
            // se puede resolver su ruta real).
            let hidden_ids = if method == "git.worktreeRemove" { db::ids_for_path(&ctx.pool, &s("worktree")?).await? } else { vec![] };
            let out = match method {
                "git.branchCreate" => r::create_branch(&path, s("name")?.trim(), opt("from").as_deref(), flag("checkout")).await,
                "git.branchRename" => r::rename_branch(&path, &s("name")?, s("newName")?.trim()).await,
                "git.branchDelete" => r::delete_branch(&path, &s("name")?, flag("force")).await,
                "git.branchDeleteRemote" => r::delete_remote_branch(&path, &s("remote")?, &s("name")?).await,
                "git.checkoutRemote" => r::checkout_remote(&path, &s("name")?).await,
                "git.setUpstream" => r::set_upstream(&path, &s("name")?, opt("upstream").as_deref()).await,
                "git.fastForward" => r::fast_forward(&path, &s("name")?).await,
                "git.tagCreate" => r::create_tag(&path, s("name")?.trim(), &s("rev")?, opt("message").as_deref()).await,
                "git.tagDelete" => r::delete_tag(&path, &s("name")?).await,
                "git.tagPush" => r::push_tag(&path, &s("remote")?, &s("name")?, flag("delete")).await,
                "git.stashPush" => r::stash_push(&path, &serde_json::from_value(p.clone())?).await,
                "git.stashApply" => r::stash_apply(&path, idx()?, opt("hash").as_deref(), flag("pop"), flag("restoreIndex")).await,
                "git.stashDrop" => r::stash_drop(&path, idx()?, opt("hash").as_deref()).await,
                "git.stashRename" => r::stash_rename(&path, idx()?, opt("hash").as_deref(), &s("message")?).await,
                "git.stashApplyFile" => r::stash_apply_file(&path, idx()?, opt("hash").as_deref(), &s("file")?).await,
                "git.stashSnapshot" => match r::stash_snapshot(&path, s("message")?.trim(), true).await {
                    Ok(true) => Ok("snapshot".into()),
                    Ok(false) => Err(anyhow!("no había cambios que copiar")),
                    Err(e) => Err(e),
                },
                "git.worktreeRemove" => r::worktree_remove(&path, &s("worktree")?, flag("force")).await,
                "git.worktreeLock" => r::worktree_lock(&path, &s("worktree")?, flag("lock"), opt("reason").as_deref()).await,
                _ => r::worktree_prune(&path).await,
            };
            if method == "git.worktreeRemove" && out.is_ok() {
                for pid in &hidden_ids {
                    db::update_project(&ctx.pool, *pid, &json!({ "hidden": true })).await?;
                }
            }
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        // ── Comandos personalizados ─────────────────────────────────
        "commands.list" => Ok(serde_json::to_value(commands::list(ctx, p.get("projectId").and_then(Value::as_i64)).await?)?),
        "commands.templates" => Ok(commands::templates()),
        "commands.save" => {
            let id = commands::save(
                ctx,
                p.get("id").and_then(Value::as_i64),
                &p_str(&p, "scope")?,
                p.get("target").and_then(Value::as_str).unwrap_or(""),
                &p_str(&p, "name")?,
                &p_str(&p, "command")?,
            )
            .await?;
            Ok(json!({ "id": id }))
        }
        "commands.delete" => {
            commands::delete(ctx, p_i64(&p, "id")?).await?;
            Ok(Value::Null)
        }
        "commands.trustRepo" => {
            commands::trust(ctx, p_i64(&p, "projectId")?, &p_str(&p, "hash")?).await?;
            Ok(Value::Null)
        }
        "commands.resolve" => {
            let inputs: std::collections::HashMap<String, String> = serde_json::from_value(p.get("inputs").cloned().unwrap_or(json!({})))?;
            commands::resolve(
                ctx,
                p.get("projectId").and_then(Value::as_i64),
                &p_str(&p, "source")?,
                p.get("id").and_then(Value::as_i64),
                p.get("index").and_then(Value::as_u64).map(|i| i as usize),
                &inputs,
            )
            .await
        }

        // ── Estadísticas, SSH, editor ───────────────────────────────
        "stats.project" => {
            let (_, path) = project_path(ctx, &p).await?;
            let days = p.get("days").and_then(Value::as_u64).unwrap_or(365) as u32;
            Ok(serde_json::to_value(stats::project(&path, days).await?)?)
        }
        "stats.group" => {
            let days = p.get("days").and_then(Value::as_u64).unwrap_or(365) as u32;
            Ok(serde_json::to_value(stats::group(ctx, p.get("group").and_then(Value::as_str), days).await?)?)
        }
        "ssh.info" => Ok(serde_json::to_value(stats::ssh_info(&stats::ssh_dir()).await?)?),
        "ssh.commands" => {
            // Comandos para la terminal (generar y probar son interactivos: passphrase, host key).
            let name = p.get("name").and_then(Value::as_str).unwrap_or("id_ed25519");
            if !stats::valid_key_name(name) {
                bail!("nombre de clave inválido: usa letras, números, '.', '-' o '_'");
            }
            let email = p.get("email").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if email.chars().any(|c| c.is_control()) || email.len() > 200 {
                bail!("comentario inválido");
            }
            let host = p.get("host").and_then(Value::as_str).unwrap_or("github.com").trim().to_string();
            if host.is_empty() || host.starts_with('-') || !host.chars().all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)) {
                bail!("host inválido");
            }
            let file = stats::ssh_dir().join(name);
            Ok(json!({
                "generate": format!("ssh-keygen -t ed25519 -C {} -f {}", commands::quote(&email), commands::quote(&file.to_string_lossy())),
                "test": format!("ssh -T git@{host}"),
                "exists": file.exists() || stats::ssh_dir().join(format!("{name}.pub")).exists(),
            }))
        }
        "projects.setEditor" => {
            let id = p_i64(&p, "projectId")?;
            let ed = p.get("editor").and_then(Value::as_str).map(str::trim).filter(|e| !e.is_empty());
            if ed.is_some_and(|e| e.len() > 40 || !e.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
                bail!("editor inválido");
            }
            sqlx::query("UPDATE projects SET editor = ? WHERE id = ?").bind(ed).bind(id).execute(&ctx.pool).await?;
            Ok(Value::Null)
        }
        "projects.editor" => {
            let id = p_i64(&p, "projectId")?;
            let ed: Option<String> = sqlx::query_scalar("SELECT editor FROM projects WHERE id = ?").bind(id).fetch_optional(&ctx.pool).await?.flatten();
            Ok(json!(ed))
        }
        "app.getSetting" | "app.setSetting" => {
            // Solo claves de la interfaz conocidas; los ajustes internos tienen sus propios RPC.
            let key = p_str(&p, "key")?;
            if !matches!(key.as_str(), "editor" | "zoom") {
                bail!("ajuste desconocido: {key}");
            }
            let k = format!("ui.{key}");
            if method == "app.getSetting" {
                Ok(db::get_setting(&ctx.pool, &k).await?.unwrap_or(Value::Null))
            } else {
                db::set_setting(&ctx.pool, &k, p.get("value").unwrap_or(&Value::Null)).await?;
                Ok(Value::Null)
            }
        }

        // ── Búsqueda entre proyectos ────────────────────────────────
        "search.start" => {
            let q = search::Query {
                text: p_str(&p, "text")?,
                regex: p.get("regex").and_then(Value::as_bool).unwrap_or(false),
                ignore_case: p.get("ignoreCase").and_then(Value::as_bool).unwrap_or(true),
                rev: p.get("rev").and_then(Value::as_str).map(str::trim).filter(|r| !r.is_empty()).map(str::to_string),
                mode: p.get("mode").and_then(Value::as_str).unwrap_or("message").to_string(),
            };
            let n = search::start(
                ctx,
                &p_str(&p, "kind")?,
                &p_str(&p, "searchId")?,
                q,
                &p_str(&p, "scope")?,
                p.get("projectId").and_then(Value::as_i64),
                p.get("group").and_then(Value::as_str),
            )
            .await?;
            Ok(json!({ "projects": n }))
        }
        "search.cancel" => {
            search::cancel(&p_str(&p, "searchId")?);
            Ok(Value::Null)
        }
        // ── Submódulos, imágenes, patches, historia superficial ─────
        "git.submodules" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::extras::submodules(&path).await?)?)
        }
        "git.submoduleLog" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::extras::submodule_log(&path, &p_str(&p, "path")?, p.get("staged").and_then(Value::as_bool).unwrap_or(false)).await?))
        }
        "git.imagePair" => {
            let (_, path) = project_path(ctx, &p).await?;
            let s = |k: &str| p.get(k).and_then(Value::as_str).filter(|x| !x.is_empty());
            Ok(serde_json::to_value(
                git::extras::image_pair(&path, &p_str(&p, "file")?, s("oldFile"), s("a"), s("b"), p.get("staged").and_then(Value::as_bool).unwrap_or(false)).await?,
            )?)
        }
        "git.formatPatch" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::extras::format_patch(&path, &p_strs(&p, "revs")).await?))
        }
        "git.diffPatch" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(json!(git::extras::diff_patch(&path, p.get("staged").and_then(Value::as_bool).unwrap_or(false), &p_strs(&p, "files")).await?))
        }
        "git.lfs" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::lfs::info(&path).await?)?)
        }
        "git.lfsLocks" => {
            let (_, path) = project_path(ctx, &p).await?;
            Ok(serde_json::to_value(git::lfs::locks(&path).await?)?)
        }
        "git.lfsInstall" | "git.lfsTrack" | "git.lfsPull" | "git.lfsPrune" | "git.lfsLock" => {
            let (id, path) = project_path(ctx, &p).await?;
            let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
            let out = match method {
                "git.lfsInstall" => git::lfs::install_local(&path).await,
                "git.lfsTrack" => git::lfs::track(&path, &p_str(&p, "pattern")?, flag("untrack")).await,
                "git.lfsPull" => git::lfs::pull(&path).await,
                "git.lfsPrune" => git::lfs::prune(&path).await,
                _ => git::lfs::set_lock(&path, &p_str(&p, "file")?, flag("unlock"), flag("force")).await,
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.readPatchFile" => Ok(json!(git::extras::read_patch_file(&p_str(&p, "file")?).await?)),
        "git.submoduleUpdate" | "git.submoduleSync" | "git.applyPatchText" | "git.unshallow" => {
            let (id, path) = project_path(ctx, &p).await?;
            let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
            let out = match method {
                "git.submoduleUpdate" => git::extras::submodule_update(&path, &p_strs(&p, "paths"), flag("init"), flag("recursive"), flag("remote")).await,
                "git.submoduleSync" => git::extras::submodule_sync(&path).await,
                "git.applyPatchText" => git::extras::apply_patch_text(&path, &p_str(&p, "patch")?, flag("am"), flag("index"), flag("threeWay"), flag("check")).await,
                _ => git::extras::unshallow(&path).await,
            };
            let project = refresh(ctx, id, &path).await?;
            Ok(json!({ "output": out?, "project": project }))
        }
        "git.gitignoreTemplates" => Ok(json!(git::templates::names())),
        "git.probe" => Ok(json!(git::runner::probe_git(&p_str(&p, "path")?).await?)),

        // ── Agente ──────────────────────────────────────────────────
        "agent.sessions" => agent::sessions(ctx).await,
        "agent.messages" => agent::messages(ctx, p_i64(&p, "sessionId")?).await,
        "agent.send" => {
            let (project_id, path) = project_path(ctx, &p).await?;
            agent::send(
                ctx,
                agent::SendArgs {
                    project_id,
                    path,
                    session: p.get("sessionId").and_then(Value::as_i64),
                    text: p_str(&p, "text")?,
                    can_edit: p.get("canEdit").and_then(Value::as_bool).unwrap_or(false),
                    model: p.get("model").and_then(Value::as_str).map(str::to_string),
                    isolated: p.get("isolated").and_then(Value::as_bool).unwrap_or(false),
                    git_context: p.get("gitContext").and_then(Value::as_bool).unwrap_or(false),
                },
            )
            .await
        }
        "agent.isolation" => {
            let s = agentiso::get(ctx, p_i64(&p, "sessionId")?).await?;
            let proj = db::get_project(&ctx.pool, s.project_id).await?;
            Ok(serde_json::to_value(agentiso::info(ctx, s.id, &proj.path).await?)?)
        }
        "agent.isoMerge" | "agent.isoClose" | "agent.isoDiscard" => {
            let sid = p_i64(&p, "sessionId")?;
            let s = agentiso::get(ctx, sid).await?;
            let proj = db::get_project(&ctx.pool, s.project_id).await?;
            let path = proj.path.clone();
            // Fusionar mueve la rama del proyecto sin registrarse en deshacer.
            undo::invalidate(&path);
            let out = match method {
                "agent.isoMerge" => {
                    let squash = p.get("squash").and_then(Value::as_bool).unwrap_or(false);
                    Box::pin(agentiso::merge(ctx, sid, &path, squash, p.get("message").and_then(Value::as_str))).await?
                }
                "agent.isoClose" => {
                    agentiso::close(ctx, sid, &path, p.get("force").and_then(Value::as_bool).unwrap_or(false)).await?;
                    Value::Null
                }
                _ => {
                    agentiso::discard(ctx, sid, &path).await?;
                    Value::Null
                }
            };
            let project = refresh(ctx, s.project_id, &path).await?;
            Ok(json!({ "result": out, "project": project }))
        }
        "agent.stop" => {
            ctx.agents.stop(p_i64(&p, "sessionId")?);
            Ok(Value::Null)
        }
        "agent.deleteSession" => {
            agent::delete_session(ctx, p_i64(&p, "sessionId")?).await?;
            Ok(Value::Null)
        }

        // ── Terminal ────────────────────────────────────────────────
        "pty.spawn" => {
            let cwd = match p.get("projectId").and_then(Value::as_i64) {
                Some(_) => project_path(ctx, &p).await?.1,
                None => std::env::var("HOME").unwrap_or_else(|_| "/".into()),
            };
            let cols = p.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16;
            let rows = p.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16;
            Ok(json!(ctx.ptys.spawn(ctx.clone(), &cwd, cols, rows)?))
        }
        "pty.write" => {
            ctx.ptys.write(&p_str(&p, "id")?, p_str(&p, "data")?.as_bytes())?;
            Ok(Value::Null)
        }
        "pty.resize" => {
            let cols = p_i64(&p, "cols")? as u16;
            let rows = p_i64(&p, "rows")? as u16;
            ctx.ptys.resize(&p_str(&p, "id")?, cols, rows)?;
            Ok(Value::Null)
        }
        "pty.kill" => {
            ctx.ptys.kill(&p_str(&p, "id")?);
            Ok(Value::Null)
        }

        _ => bail!("método desconocido: {method}"),
    }
}
