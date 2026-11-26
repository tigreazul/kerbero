//! Sesiones de agente por proyecto. Cada turno lanza la CLI de Claude en la carpeta del
//! proyecto y retransmite su salida (stream-json) como notificaciones JSON-RPC.

use crate::{db, git, now, resources, Ctx};
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::FromRow;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

/// Solo lectura: el agente no recibe herramientas de escritura ni shell.
const READ_TOOLS: &[&str] = &["Read", "Grep", "Glob"];
const EDIT_TOOLS: &[&str] = &["Read", "Grep", "Glob", "Edit", "Write"];
/// Sin servidores activados en el proyecto, el agente no recibe ninguno.
const NO_MCP: &str = r#"{"mcpServers":{}}"#;

fn run_dir(ctx: &Ctx) -> std::path::PathBuf {
    ctx.data_dir.join("mcp-run")
}

/// Borra configuraciones MCP temporales que hayan quedado de turnos interrumpidos.
pub fn sweep_run_dir(ctx: &Ctx) {
    let _ = std::fs::remove_dir_all(run_dir(ctx));
}

/// Escribe la configuración MCP del turno en un archivo privado (0600).
/// Va en archivo y no como argumento: puede contener credenciales y los argumentos se ven en `ps`.
fn write_mcp_config(ctx: &Ctx, message: i64, config: &Value) -> Result<std::path::PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let dir = run_dir(ctx);
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
    let file = dir.join(format!("turno-{message}.json"));
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&file)?;
    f.write_all(config.to_string().as_bytes())?;
    Ok(file)
}

#[derive(Default)]
pub struct AgentManager {
    /// sesión → (pid del grupo de procesos, detenido por el usuario)
    running: Mutex<HashMap<i64, (u32, bool)>>,
    /// Sesiones con algo en marcha que no es un turno (arrancar un turno, fusionar o descartar
    /// su rama aislada): dos de estas cosas a la vez sobre la misma sesión no se permiten.
    reserved: Mutex<std::collections::HashSet<i64>>,
}

/// Mientras vive, la sesión está reservada (ver `AgentManager::reserve`).
pub struct Reservation<'a>(&'a AgentManager, i64);
impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        self.0.reserved.lock().unwrap().remove(&self.1);
    }
}

fn kill_group(pid: u32) {
    let _ = std::process::Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).status();
}

impl AgentManager {
    pub fn is_running(&self, session: i64) -> bool {
        self.running.lock().unwrap().contains_key(&session)
    }

    /// Reserva la sesión si no hay un turno en curso ni otra acción sobre ella.
    pub fn reserve(&self, session: i64) -> Result<Reservation<'_>> {
        let running = self.running.lock().unwrap();
        if running.contains_key(&session) {
            bail!("el agente todavía está trabajando en esta sesión: detenlo primero");
        }
        if !self.reserved.lock().unwrap().insert(session) {
            bail!("ya hay otra acción en curso sobre esta sesión");
        }
        drop(running);
        Ok(Reservation(self, session))
    }

    pub fn running_ids(&self) -> Vec<i64> {
        self.running.lock().unwrap().keys().copied().collect()
    }

    pub fn stop(&self, session: i64) {
        if let Some(e) = self.running.lock().unwrap().get_mut(&session) {
            e.1 = true;
            kill_group(e.0);
        }
    }

    pub fn kill_all(&self) {
        // Al cerrar la app el turno queda como detenido, no como error.
        for e in self.running.lock().unwrap().values_mut() {
            e.1 = true;
            kill_group(e.0);
        }
    }
}

#[derive(Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: i64,
    pub project_id: i64,
    pub title: String,
    pub can_edit: bool,
    pub updated_at: i64,
    /// Sesión aislada: active | merged | discarded (None: trabaja en el proyecto).
    pub iso_state: Option<String>,
    pub branch: Option<String>,
}

#[derive(FromRow)]
struct MessageRow {
    id: i64,
    role: String,
    content: String,
    tools: String,
    status: String,
    error: Option<String>,
    created_at: i64,
}

/// Un turno que quedó "running" de una ejecución anterior ya no tiene proceso.
pub async fn recover(ctx: &Ctx) -> Result<()> {
    sqlx::query("UPDATE agent_messages SET status = 'stopped' WHERE status = 'running'")
        .execute(&ctx.pool)
        .await?;
    sweep_run_dir(ctx);
    crate::agentiso::sweep(ctx).await;
    Ok(())
}

pub async fn sessions(ctx: &Ctx) -> Result<Value> {
    let rows: Vec<Session> = sqlx::query_as(
        "SELECT s.id, s.project_id, s.title, s.can_edit, s.updated_at, s.iso_state, s.branch FROM agent_sessions s
         JOIN projects p ON p.id = s.project_id WHERE p.hidden = 0 ORDER BY s.updated_at DESC",
    )
    .fetch_all(&ctx.pool)
    .await?;
    Ok(json!({ "sessions": rows, "running": ctx.agents.running_ids() }))
}

pub async fn messages(ctx: &Ctx, session: i64) -> Result<Value> {
    let rows: Vec<MessageRow> = sqlx::query_as(
        "SELECT id, role, content, tools, status, error, created_at FROM agent_messages WHERE session_id = ? ORDER BY id",
    )
    .bind(session)
    .fetch_all(&ctx.pool)
    .await?;
    Ok(Value::Array(
        rows.into_iter()
            .map(|m| {
                json!({
                    "id": m.id, "role": m.role, "content": m.content,
                    "tools": serde_json::from_str::<Value>(&m.tools).unwrap_or_else(|_| json!([])),
                    "status": m.status, "error": m.error, "createdAt": m.created_at,
                })
            })
            .collect(),
    ))
}

pub async fn delete_session(ctx: &Ctx, session: i64) -> Result<()> {
    // Reservada hasta el DELETE: nadie arranca un turno ni fusiona mientras se borra.
    let _r = ctx.agents.reserve(session)?;
    // Sesión aislada activa: se descartan su rama y su worktree (queda un respaldo de la rama).
    let s = crate::agentiso::get(ctx, session).await?;
    if s.iso_state.as_deref() == Some("active") {
        let p = db::get_project(&ctx.pool, s.project_id).await?;
        if std::path::Path::new(&p.path).is_dir() {
            Box::pin(crate::agentiso::discard_reserved(ctx, session, &p.path)).await?;
        }
        // Sin el repo del proyecto, el barrido del arranque quita el worktree que quede.
    }
    sqlx::query("DELETE FROM agent_sessions WHERE id = ?").bind(session).execute(&ctx.pool).await?;
    Ok(())
}

fn title_from(text: &str) -> String {
    let line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("Sesión").trim();
    let mut t: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        t.push('…');
    }
    t
}

/// Resumen corto de una llamada a herramienta, con rutas relativas al proyecto.
fn tool_detail(input: &Value, root: &str) -> String {
    let raw = ["file_path", "path", "pattern", "command", "skill"]
        .iter()
        .find_map(|k| input.get(k).and_then(Value::as_str))
        .unwrap_or("");
    let rel = raw.strip_prefix(root).map(|r| r.trim_start_matches('/')).unwrap_or(raw);
    rel.chars().take(120).collect()
}

pub struct SendArgs {
    pub project_id: i64,
    pub path: String,
    pub session: Option<i64>,
    pub text: String,
    pub can_edit: bool,
    pub model: Option<String>,
    /// Sesión nueva en una rama y un worktree propios.
    pub isolated: bool,
    /// Adjunta al mensaje el contexto git del repo (rama, estado, commits, diff).
    pub git_context: bool,
}

/// Registra el turno y lo ejecuta en segundo plano. Devuelve de inmediato los ids.
pub async fn send(ctx: &Arc<Ctx>, a: SendArgs) -> Result<Value> {
    let text = a.text.trim().to_string();
    if text.is_empty() {
        bail!("escribe una instrucción");
    }
    if a.isolated && a.session.is_some() {
        bail!("el aislamiento se elige al crear la sesión");
    }
    let mut a = a;
    if a.isolated {
        // En su propia rama el agente siempre puede editar: para eso se aísla.
        a.can_edit = true;
    }
    if let Some(m) = &a.model {
        if !m.chars().all(|c| c.is_ascii_alphanumeric() || "-._[]".contains(c)) {
            bail!("modelo inválido");
        }
    }
    let t = now();
    // Entre aquí y el arranque del proceso nadie puede fusionar o descartar la rama aislada.
    let reservation;
    let (session, cli_session): (i64, Option<String>) = match a.session {
        Some(id) => {
            if ctx.agents.is_running(id) {
                bail!("el agente todavía está respondiendo en esta sesión");
            }
            reservation = Some(ctx.agents.reserve(id)?);
            let row: Option<(i64, Option<String>)> =
                sqlx::query_as("SELECT project_id, cli_session_id FROM agent_sessions WHERE id = ?")
                    .bind(id)
                    .fetch_optional(&ctx.pool)
                    .await?;
            let (pid, cli) = row.ok_or_else(|| anyhow!("la sesión no existe"))?;
            if pid != a.project_id {
                bail!("la sesión pertenece a otro proyecto");
            }
            sqlx::query("UPDATE agent_sessions SET can_edit = ?, updated_at = ? WHERE id = ?")
                .bind(a.can_edit)
                .bind(t)
                .bind(id)
                .execute(&ctx.pool)
                .await?;
            (id, cli)
        }
        None => {
            let id = sqlx::query(
                "INSERT INTO agent_sessions (project_id, title, can_edit, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(a.project_id)
            .bind(title_from(&text))
            .bind(a.can_edit)
            .bind(t)
            .bind(t)
            .execute(&ctx.pool)
            .await?
            .last_insert_rowid();
            reservation = Some(ctx.agents.reserve(id)?);
            if a.isolated {
                if let Err(e) = Box::pin(crate::agentiso::create(ctx, id, &a.path, &title_from(&text))).await {
                    let _ = sqlx::query("DELETE FROM agent_sessions WHERE id = ?").bind(id).execute(&ctx.pool).await;
                    bail!("no se pudo crear la rama aislada del agente: {e:#}");
                }
            }
            (id, None)
        }
    };
    // Carpeta del turno: el worktree propio de una sesión aislada, o la del proyecto.
    let iso_dir = Box::pin(crate::agentiso::turn_dir(ctx, session)).await?;
    let cwd = iso_dir.clone().unwrap_or_else(|| a.path.clone());
    // Antes de dejar que el agente edite el proyecto: copia de los cambios sin commitear en la
    // lista de stash (sin tocar el árbol). En una sesión aislada no hace falta: no lo toca.
    if a.can_edit && iso_dir.is_none() && crate::gitbg::prefs(ctx).await.snapshot_before_agent {
        let msg = format!("kerbero: antes del agente {}", crate::fmt_local_time());
        // Sin esperar a un fetch o push en curso; si no se pudo, se avisa y el agente sigue.
        if let Err(e) = Box::pin(crate::git::refs::stash_snapshot(&a.path, &msg, false)).await {
            ctx.emit("app.warning", json!({ "message": format!("No se guardó la copia de tus cambios antes del agente: {e:#}") }));
        }
    }
    // Contexto git opcional: va a la CLI, pero en el historial queda solo lo que escribió el usuario.
    let stdin_text = if a.git_context && git::repo_paths(&cwd).await.is_some() {
        format!("{}{text}", Box::pin(git::aictx::agent_context(&cwd, 20_000)).await)
    } else {
        text.clone()
    };
    sqlx::query("INSERT INTO agent_messages (session_id, role, content, created_at) VALUES (?, 'user', ?, ?)")
        .bind(session)
        .bind(&text)
        .bind(t)
        .execute(&ctx.pool)
        .await?;
    let message = sqlx::query(
        "INSERT INTO agent_messages (session_id, role, status, created_at) VALUES (?, 'assistant', 'running', ?)",
    )
    .bind(session)
    .bind(t)
    .execute(&ctx.pool)
    .await?
    .last_insert_rowid();

    let res = resources::for_turn(ctx, a.project_id, &a.path).await?;
    let mcp_file = match &res.mcp_config {
        Some(cfg) => Some(write_mcp_config(ctx, message, cfg)?),
        None => None,
    };

    let mut cmd = Command::new("claude");
    cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    cmd.arg("--strict-mcp-config").arg("--mcp-config");
    match &mcp_file {
        Some(f) => cmd.arg(f),
        None => cmd.arg(NO_MCP),
    };
    cmd.arg("--tools").args(if a.can_edit { EDIT_TOOLS } else { READ_TOOLS });
    if !res.skills.is_empty() {
        cmd.arg("Skill");
        cmd.arg("--disallowedTools").args(res.skills_deny.iter().map(|s| format!("Skill({s})")));
    }
    if !res.mcp_names.is_empty() {
        // Activar un servidor aprueba todas sus herramientas: no hay quién confirme cada llamada.
        cmd.arg("--allowedTools").args(res.mcp_names.iter().map(|n| format!("mcp__{n}")));
    }
    if a.can_edit {
        cmd.args(["--permission-mode", "acceptEdits"]);
    }
    if let Some(m) = &a.model {
        cmd.args(["--model", m]);
    }
    if let Some(cli) = &cli_session {
        cmd.args(["--resume", cli]);
    }
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);

    let spawned = cmd.spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            // Se marca el turno como fallido y se devuelve el error por RPC (sin evento de fin).
            let msg = format!("no se pudo iniciar claude: {e}");
            if let Some(f) = &mcp_file {
                let _ = std::fs::remove_file(f);
            }
            let _ = sqlx::query("UPDATE agent_messages SET status = 'error', error = ? WHERE id = ?")
                .bind(&msg)
                .bind(message)
                .execute(&ctx.pool)
                .await;
            bail!("{msg}");
        }
    };
    let pid = child.id().unwrap_or(0);
    ctx.agents.running.lock().unwrap().insert(session, (pid, false));
    drop(reservation);

    let ctx2 = ctx.clone();
    tokio::spawn(async move {
        if let Some(mut si) = child.stdin.take() {
            let _ = si.write_all(stdin_text.as_bytes()).await;
            let _ = si.shutdown().await;
        }
        let mut stderr = child.stderr.take();
        let err_task = tokio::spawn(async move {
            let mut s = String::new();
            if let Some(e) = stderr.as_mut() {
                let _ = e.read_to_string(&mut s).await;
            }
            s
        });

        let mut acc = String::new();
        if let Some(n) = &res.note {
            acc.push_str(n);
            acc.push_str("\n\n");
            ctx2.emit("agent.delta", json!({ "sessionId": session, "messageId": message, "text": acc }));
        }
        let mut tools: Vec<Value> = Vec::new();
        let mut failure: Option<String> = None;
        let emit_delta = |t: &str| ctx2.emit("agent.delta", json!({ "sessionId": session, "messageId": message, "text": t }));

        if let Some(out) = child.stdout.take() {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(ev) = serde_json::from_str::<Value>(&line) else { continue };
                match ev["type"].as_str().unwrap_or("") {
                    "system" if ev["subtype"] == "init" => {
                        // Se guarda ya: un turno interrumpido también debe poder retomarse.
                        if let Some(sid) = ev["session_id"].as_str() {
                            let _ = sqlx::query("UPDATE agent_sessions SET cli_session_id = ? WHERE id = ?")
                                .bind(sid)
                                .bind(session)
                                .execute(&ctx2.pool)
                                .await;
                        }
                        resources::remember_cli_skills(&ctx2, &ev["skills"]).await;
                        // Un servidor activado que no conecta debe verse en el chat.
                        for m in ev["mcp_servers"].as_array().into_iter().flatten() {
                            let status = m["status"].as_str().unwrap_or("desconocido");
                            if status != "connected" {
                                let note = format!("[MCP {}: no conectó ({status})]\n\n", m["name"].as_str().unwrap_or("?"));
                                acc.push_str(&note);
                                emit_delta(&note);
                            }
                        }
                    }
                    "stream_event" if ev["parent_tool_use_id"].is_null() => {
                        let e = &ev["event"];
                        match e["type"].as_str().unwrap_or("") {
                            // Un turno puede tener varios mensajes (antes y después de usar herramientas).
                            "message_start" if !acc.is_empty() && !acc.ends_with("\n\n") => {
                                acc.push_str("\n\n");
                                emit_delta("\n\n");
                            }
                            "content_block_delta" if e["delta"]["type"] == "text_delta" => {
                                if let Some(t) = e["delta"]["text"].as_str() {
                                    acc.push_str(t);
                                    emit_delta(t);
                                }
                            }
                            _ => {}
                        }
                    }
                    "assistant" if ev["parent_tool_use_id"].is_null() => {
                        for b in ev["message"]["content"].as_array().into_iter().flatten() {
                            if b["type"] == "tool_use" {
                                let tool = json!({
                                    "id": b["id"].as_str().unwrap_or(""),
                                    "failed": false,
                                    "name": b["name"].as_str().unwrap_or("?"),
                                    "detail": tool_detail(&b["input"], &cwd),
                                });
                                ctx2.emit("agent.tool", json!({ "sessionId": session, "messageId": message, "tool": tool }));
                                tools.push(tool);
                            }
                        }
                        let _ = sqlx::query("UPDATE agent_messages SET content = ?, tools = ? WHERE id = ?")
                            .bind(&acc)
                            .bind(Value::Array(tools.clone()).to_string())
                            .bind(message)
                            .execute(&ctx2.pool)
                            .await;
                    }
                    // Resultado de herramienta con error (p. ej. herramienta no disponible en solo lectura).
                    "user" if ev["parent_tool_use_id"].is_null() => {
                        for b in ev["message"]["content"].as_array().into_iter().flatten() {
                            if b["type"] != "tool_result" || !b["is_error"].as_bool().unwrap_or(false) {
                                continue;
                            }
                            if let Some(t) = tools.iter_mut().find(|t| t["id"] == b["tool_use_id"]) {
                                t["failed"] = json!(true);
                                ctx2.emit("agent.tool", json!({ "sessionId": session, "messageId": message, "tool": t.clone() }));
                            }
                        }
                    }
                    "result" => {
                        if ev["is_error"].as_bool().unwrap_or(false) || ev["subtype"] != "success" {
                            let detail = ev["result"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
                            failure = Some(detail.unwrap_or_else(|| {
                                format!("el agente terminó con error ({})", ev["subtype"].as_str().unwrap_or("desconocido"))
                            }));
                        }
                        let denied: Vec<&str> = ev["permission_denials"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|d| d["tool_name"].as_str())
                            .collect();
                        if !denied.is_empty() {
                            let note = format!("\n\n[Permiso denegado: {}]", denied.join(", "));
                            acc.push_str(&note);
                            emit_delta(&note);
                        }
                    }
                    _ => {}
                }
            }
        }

        let status = child.wait().await;
        if let Some(f) = &mcp_file {
            let _ = std::fs::remove_file(f);
        }
        // Sesión aislada: lo que cambió en el turno queda como commit en la rama del agente.
        if let Some(dir) = &iso_dir {
            let msg = format!("agente: {}", title_from(&text));
            match Box::pin(crate::agentiso::commit_turn(dir, &msg)).await {
                Ok(true) => {
                    let note = "\n\n[Cambios guardados en la rama aislada del agente]";
                    acc.push_str(note);
                    emit_delta(note);
                }
                Ok(false) => {}
                Err(e) => {
                    let note = format!("\n\n[No se pudieron commitear los cambios en la rama aislada: {e:#}]");
                    acc.push_str(&note);
                    emit_delta(&note);
                }
            }
        }
        let stderr = err_task.await.unwrap_or_default();
        let stopped = ctx2.agents.running.lock().unwrap().remove(&session).map(|e| e.1).unwrap_or(false);
        let ok = status.map(|s| s.success()).unwrap_or(false);
        let (state, error) = if stopped {
            ("stopped", None)
        } else if let Some(f) = failure {
            ("error", Some(f))
        } else if !ok {
            let tail: String = stderr.trim().chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
            ("error", Some(if tail.is_empty() { "claude terminó sin respuesta".to_string() } else { tail }))
        } else {
            ("done", None)
        };
        finish(&ctx2, session, message, &acc, &tools, state, error.as_deref(), a.project_id, &a.path).await;
    });

    Ok(json!({ "sessionId": session, "messageId": message }))
}

#[allow(clippy::too_many_arguments)]
async fn finish(
    ctx: &Arc<Ctx>,
    session: i64,
    message: i64,
    content: &str,
    tools: &[Value],
    status: &str,
    error: Option<&str>,
    project_id: i64,
    path: &str,
) {
    let _ = sqlx::query("UPDATE agent_messages SET content = ?, tools = ?, status = ?, error = ? WHERE id = ?")
        .bind(content)
        .bind(Value::Array(tools.to_vec()).to_string())
        .bind(status)
        .bind(error)
        .bind(message)
        .execute(&ctx.pool)
        .await;
    let _ = sqlx::query("UPDATE agent_sessions SET updated_at = ? WHERE id = ?")
        .bind(now())
        .bind(session)
        .execute(&ctx.pool)
        .await;
    // El agente pudo cambiar archivos: se refresca el resumen de Git del proyecto.
    let summary = git::summary(path).await;
    let _ = db::save_git_summary(&ctx.pool, project_id, &summary).await;
    let project = db::get_project(&ctx.pool, project_id).await.ok();
    ctx.emit(
        "agent.done",
        json!({ "sessionId": session, "messageId": message, "status": status, "error": error, "project": project }),
    );
}
