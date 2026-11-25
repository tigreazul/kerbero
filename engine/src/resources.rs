//! Recursos de agente por proyecto: servidores MCP y skills, y cuáles están activados.
//! Todo empieza desactivado; el agente solo recibe lo que el usuario activa en cada proyecto.

use crate::Ctx;
use anyhow::{bail, Result};
use serde_json::{json, Map, Value};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::Path;

const SKILLS_KEY: &str = "claude.skills";

pub struct McpServer {
    pub name: String,
    pub kind: String,
    pub scope: &'static str,
    pub config: Value,
}

fn home() -> String {
    std::env::var("HOME").unwrap_or_default()
}

fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(file).ok()?).ok()
}

/// Nombres que pueden viajar como argumento de la CLI sin ambigüedad.
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_-:.".contains(c))
}

pub fn config_hash(config: &Value) -> String {
    let mut h = DefaultHasher::new();
    config.to_string().hash(&mut h);
    format!("{:016x}", h.finish())
}

/// Servidores MCP visibles para un proyecto. Precedencia: proyecto (.mcp.json) > local > usuario.
pub fn mcp_servers(project: &str) -> Vec<McpServer> {
    let claude_json = read_json(&Path::new(&home()).join(".claude.json")).unwrap_or(Value::Null);
    let sources: [(&'static str, Option<Value>); 3] = [
        ("proyecto", read_json(&Path::new(project).join(".mcp.json")).map(|v| v["mcpServers"].clone())),
        ("local", Some(claude_json["projects"][project]["mcpServers"].clone())),
        ("usuario", Some(claude_json["mcpServers"].clone())),
    ];
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (scope, servers) in sources {
        let Some(Value::Object(map)) = servers else { continue };
        for (name, config) in map {
            if !config.is_object() || !seen.insert(name.clone()) {
                continue;
            }
            let kind = config
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or(if config.get("url").is_some() { "http" } else { "stdio" })
                .to_string();
            out.push(McpServer { name, kind, scope, config });
        }
    }
    out
}

fn frontmatter(text: &str, key: &str) -> Option<String> {
    let body = text.strip_prefix("---")?;
    let end = body.find("\n---")?;
    body[..end].lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        (k.trim() == key).then(|| v.trim().trim_matches('"').to_string())
    })
}

fn skills_in(dir: &Path, scope: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(text) = fs::read_to_string(e.path().join("SKILL.md")) else { continue };
        let fallback = e.file_name().to_string_lossy().into_owned();
        out.push(json!({
            "name": frontmatter(&text, "name").unwrap_or(fallback),
            "description": frontmatter(&text, "description").unwrap_or_default(),
            "scope": scope,
        }));
    }
    out.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    out
}

fn disk_skills(project: &str) -> Vec<Value> {
    let mut skills = skills_in(&Path::new(project).join(".claude/skills"), "proyecto");
    skills.extend(skills_in(&Path::new(&home()).join(".claude/skills"), "usuario"));
    skills
}

/// Skills que la CLI reportó en su último arranque (incluye plugins e integradas).
async fn cli_skills(ctx: &Ctx) -> Vec<String> {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = ?")
        .bind(SKILLS_KEY)
        .fetch_optional(&ctx.pool)
        .await
        .ok()
        .flatten();
    row.and_then(|r| serde_json::from_str(&r.0).ok()).unwrap_or_default()
}

pub async fn remember_cli_skills(ctx: &Ctx, skills: &Value) {
    if skills.as_array().map(|a| !a.is_empty()).unwrap_or(false) {
        let _ = sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(SKILLS_KEY)
            .bind(skills.to_string())
            .execute(&ctx.pool)
            .await;
    }
}

async fn enabled(ctx: &Ctx, project_id: i64) -> Result<Vec<(String, String, String)>> {
    Ok(sqlx::query_as("SELECT kind, name, hash FROM project_resources WHERE project_id = ?")
        .bind(project_id)
        .fetch_all(&ctx.pool)
        .await?)
}

async fn disable(ctx: &Ctx, project_id: i64, kind: &str, name: &str) {
    let _ = sqlx::query("DELETE FROM project_resources WHERE project_id = ? AND kind = ? AND name = ?")
        .bind(project_id)
        .bind(kind)
        .bind(name)
        .execute(&ctx.pool)
        .await;
}

/// Servidores MCP activados cuya configuración no cambió desde que se activaron.
/// Si cambió (p. ej. un `git pull` modificó `.mcp.json`), se desactiva: hay que volver a aprobarlo.
async fn active_mcp(ctx: &Ctx, project_id: i64, servers: &[McpServer]) -> Result<HashSet<String>> {
    let mut on = HashSet::new();
    for (kind, name, hash) in enabled(ctx, project_id).await? {
        if kind != "mcp" {
            continue;
        }
        match servers.iter().find(|s| s.name == name) {
            Some(s) if config_hash(&s.config) == hash => {
                on.insert(name);
            }
            _ => disable(ctx, project_id, "mcp", &name).await,
        }
    }
    Ok(on)
}

async fn active_skills(ctx: &Ctx, project_id: i64) -> Result<HashSet<String>> {
    Ok(enabled(ctx, project_id).await?.into_iter().filter(|e| e.0 == "skill").map(|e| e.1).collect())
}

fn instructions(project: &str) -> Vec<&'static str> {
    ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules"]
        .into_iter()
        .filter(|f| Path::new(project).join(f).is_file())
        .collect()
}

/// Vista para la UI. Nunca incluye la configuración de los servidores: puede tener credenciales.
pub async fn view(ctx: &Ctx, project_id: i64, project: &str) -> Result<Value> {
    let p = project.to_string();
    let (servers, disk) = tokio::task::spawn_blocking(move || (mcp_servers(&p), disk_skills(&p))).await?;
    let mcp_on = active_mcp(ctx, project_id, &servers).await?;
    let skills_on = active_skills(ctx, project_id).await?;

    let mcp: Vec<Value> = servers
        .iter()
        .map(|s| json!({ "name": s.name, "kind": s.kind, "scope": s.scope, "enabled": mcp_on.contains(&s.name), "usable": valid_name(&s.name) }))
        .collect();

    let mut skills = disk;
    let known: HashSet<String> = skills.iter().filter_map(|s| s["name"].as_str().map(str::to_string)).collect();
    for name in cli_skills(ctx).await {
        if !known.contains(&name) {
            let scope = if name.contains(':') { "plugin" } else { "integrada" };
            skills.push(json!({ "name": name, "description": "", "scope": scope }));
        }
    }
    for s in &mut skills {
        let name = s["name"].as_str().unwrap_or("").to_string();
        s["enabled"] = json!(skills_on.contains(&name));
    }
    Ok(json!({ "skills": skills, "mcp": mcp, "instructions": instructions(project) }))
}

pub async fn set(ctx: &Ctx, project_id: i64, project: &str, kind: &str, name: &str, on: bool) -> Result<()> {
    if !on {
        disable(ctx, project_id, kind, name).await;
        return Ok(());
    }
    if !valid_name(name) {
        bail!("el nombre '{name}' tiene caracteres no admitidos");
    }
    let hash = match kind {
        "mcp" => {
            let p = project.to_string();
            let servers = tokio::task::spawn_blocking(move || mcp_servers(&p)).await?;
            match servers.iter().find(|s| s.name == name) {
                Some(s) => config_hash(&s.config),
                None => bail!("el servidor MCP '{name}' ya no existe"),
            }
        }
        "skill" => String::new(),
        _ => bail!("tipo de recurso inválido"),
    };
    sqlx::query("INSERT OR REPLACE INTO project_resources (project_id, kind, name, hash) VALUES (?, ?, ?, ?)")
        .bind(project_id)
        .bind(kind)
        .bind(name)
        .bind(hash)
        .execute(&ctx.pool)
        .await?;
    Ok(())
}

/// Lo que un turno del agente recibe, ya filtrado por lo activado en el proyecto.
pub struct TurnResources {
    /// Contenido para `--mcp-config` (solo servidores activados).
    pub mcp_config: Option<Value>,
    pub mcp_names: Vec<String>,
    /// Skills activadas; vacío = sin herramienta Skill.
    pub skills: Vec<String>,
    /// Skills conocidas que deben bloquearse explícitamente.
    pub skills_deny: Vec<String>,
    pub note: Option<String>,
}

pub async fn for_turn(ctx: &Ctx, project_id: i64, project: &str) -> Result<TurnResources> {
    let p = project.to_string();
    let servers = tokio::task::spawn_blocking(move || mcp_servers(&p)).await?;
    let mcp_on = active_mcp(ctx, project_id, &servers).await?;
    let mut map = Map::new();
    let mut mcp_names = Vec::new();
    for s in servers.into_iter().filter(|s| mcp_on.contains(&s.name) && valid_name(&s.name)) {
        mcp_names.push(s.name.clone());
        map.insert(s.name, s.config);
    }

    let wanted = active_skills(ctx, project_id).await?;
    let known = cli_skills(ctx).await;
    let mut note = None;
    // La herramienta Skill ejecuta cualquier skill sin pedir permiso: solo se entrega
    // cuando se conoce la lista completa para bloquear las no activadas.
    let (skills, skills_deny) = if wanted.is_empty() {
        (vec![], vec![])
    } else if known.is_empty() {
        note = Some("[Las skills activadas estarán disponibles desde el siguiente mensaje]".to_string());
        (vec![], vec![])
    } else {
        let on: Vec<String> = known.iter().filter(|k| wanted.contains(*k) && valid_name(k)).cloned().collect();
        let deny: Vec<String> = known.iter().filter(|k| !wanted.contains(*k) && valid_name(k)).cloned().collect();
        if on.is_empty() { (vec![], vec![]) } else { (on, deny) }
    };

    Ok(TurnResources {
        mcp_config: (!map.is_empty()).then(|| json!({ "mcpServers": map })),
        mcp_names,
        skills,
        skills_deny,
        note,
    })
}
