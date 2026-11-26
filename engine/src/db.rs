use crate::{git::Summary, now, scanner::Found};
use anyhow::{anyhow, Result};
use serde::Serialize;
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::{FromRow, SqlitePool};
use std::path::Path;

const PALETTE: &[&str] = &[
    "#2563eb", "#16a34a", "#db2777", "#e08a1e", "#0d9488", "#e11d48", "#7c3aed", "#0891b2",
    "#ca8a04", "#4f46e5", "#be185d", "#65a30d",
];

#[derive(Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub group_name: String,
    pub tech: String,
    pub description: Option<String>,
    pub has_git: bool,
    pub branch: Option<String>,
    pub dirty_count: i64,
    pub last_commit_at: Option<i64>,
    pub last_commit_msg: Option<String>,
    pub modified_at: Option<i64>,
    pub status: String,
    pub pinned: bool,
    pub notes: String,
    pub missing: bool,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub last_fetch_at: Option<i64>,
    pub op_state: Option<String>,
    pub stash_count: i64,
    pub setup_commands: String,
    pub common_dir: Option<String>,
    pub is_worktree: bool,
}

const COLS: &str = "id, path, name, rel_path, group_name, tech, description, has_git, branch, \
    dirty_count, last_commit_at, last_commit_msg, modified_at, status, pinned, notes, missing, \
    upstream, ahead, behind, last_fetch_at, op_state, stash_count, setup_commands, common_dir, is_worktree";

#[derive(Serialize, FromRow)]
pub struct Root {
    pub id: i64,
    pub path: String,
}

#[derive(Serialize, FromRow)]
pub struct Group {
    pub name: String,
    pub color: String,
}

pub async fn open(path: &Path) -> Result<SqlitePool> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new().max_connections(4).connect_with(opts).await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    Ok(pool)
}

pub async fn roots(pool: &SqlitePool) -> Result<Vec<Root>> {
    Ok(sqlx::query_as("SELECT id, path FROM roots ORDER BY path").fetch_all(pool).await?)
}

pub async fn add_root(pool: &SqlitePool, path: &str) -> Result<()> {
    sqlx::query("INSERT OR IGNORE INTO roots (path, created_at) VALUES (?, ?)")
        .bind(path)
        .bind(now())
        .execute(pool)
        .await?;
    Ok(())
}

/// Quita la raíz y sus proyectos del catálogo (no toca archivos en disco).
pub async fn remove_root(pool: &SqlitePool, id: i64) -> Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM projects_fts WHERE rowid IN (SELECT id FROM projects WHERE root_id = ?)")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    // Los comandos de esos proyectos se van con ellos: su id podría reutilizarse.
    sqlx::query("DELETE FROM custom_commands WHERE scope = 'project' AND target IN (SELECT CAST(id AS TEXT) FROM projects WHERE root_id = ?)")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM projects WHERE root_id = ?").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM roots WHERE id = ?").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM groups WHERE name NOT IN (SELECT DISTINCT group_name FROM projects)")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn groups(pool: &SqlitePool) -> Result<Vec<Group>> {
    Ok(sqlx::query_as("SELECT name, color FROM groups ORDER BY name").fetch_all(pool).await?)
}

pub async fn ensure_group(pool: &SqlitePool, name: &str) -> Result<()> {
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM groups").fetch_one(pool).await?;
    sqlx::query("INSERT OR IGNORE INTO groups (name, color, sort) VALUES (?, ?, ?)")
        .bind(name)
        .bind(PALETTE[(n as usize) % PALETTE.len()])
        .bind(n)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn projects(pool: &SqlitePool) -> Result<Vec<Project>> {
    let sql = format!("SELECT {COLS} FROM projects WHERE hidden = 0 ORDER BY group_name, name COLLATE NOCASE");
    Ok(sqlx::query_as(&sql).fetch_all(pool).await?)
}

pub async fn get_project(pool: &SqlitePool, id: i64) -> Result<Project> {
    let sql = format!("SELECT {COLS} FROM projects WHERE id = ?");
    sqlx::query_as(&sql)
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| anyhow!("proyecto {id} no existe"))
}

pub async fn project_path(pool: &SqlitePool, id: i64) -> Result<String> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT path FROM projects WHERE id = ?").bind(id).fetch_optional(pool).await?;
    row.map(|r| r.0).ok_or_else(|| anyhow!("proyecto {id} no existe"))
}

pub async fn paths_for_root(pool: &SqlitePool, root_id: i64) -> Result<Vec<(i64, String)>> {
    Ok(sqlx::query_as("SELECT id, path FROM projects WHERE root_id = ?")
        .bind(root_id)
        .fetch_all(pool)
        .await?)
}

/// Proyectos cuya carpeta es `path` (comparando rutas reales: /var vs /private/var, symlinks).
pub async fn ids_for_path(pool: &SqlitePool, path: &str) -> Result<Vec<i64>> {
    let canon = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| std::path::PathBuf::from(p));
    let want = canon(path);
    let rows: Vec<(i64, String)> = sqlx::query_as("SELECT id, path FROM projects").fetch_all(pool).await?;
    Ok(rows.into_iter().filter(|(_, p)| p == path || canon(p) == want).map(|(id, _)| id).collect())
}

pub async fn set_missing(pool: &SqlitePool, id: i64, missing: bool) -> Result<()> {
    sqlx::query("UPDATE projects SET missing = ? WHERE id = ?").bind(missing).bind(id).execute(pool).await?;
    Ok(())
}

/// Inserta o actualiza un proyecto detectado, respetando lo editado por el usuario.
pub async fn upsert(
    pool: &SqlitePool,
    root_id: Option<i64>,
    f: &Found,
    s: &Summary,
    group_custom: bool,
) -> Result<i64> {
    let t = now();
    let modified = f.modified_at.max(s.last_commit_at.unwrap_or(0));
    // Sin RETURNING: una sentencia que no se recorre hasta el final deja la conexión
    // con una instantánea vieja de la base (lecturas desfasadas en modo WAL).
    sqlx::query(
        "INSERT INTO projects (root_id, path, name, rel_path, group_name, group_custom, tech, description,
            has_git, branch, dirty_count, last_commit_at, last_commit_msg, modified_at, created_at, updated_at,
            upstream, ahead, behind, last_fetch_at, op_state, stash_count, common_dir, is_worktree)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
            root_id = COALESCE(excluded.root_id, root_id),
            name = excluded.name,
            rel_path = excluded.rel_path,
            group_name = CASE WHEN group_custom = 1 THEN group_name ELSE excluded.group_name END,
            tech = excluded.tech,
            description = CASE WHEN description_custom = 1 THEN description ELSE excluded.description END,
            has_git = excluded.has_git,
            branch = excluded.branch,
            dirty_count = excluded.dirty_count,
            last_commit_at = excluded.last_commit_at,
            last_commit_msg = excluded.last_commit_msg,
            modified_at = excluded.modified_at,
            upstream = excluded.upstream,
            ahead = excluded.ahead,
            behind = excluded.behind,
            last_fetch_at = excluded.last_fetch_at,
            op_state = excluded.op_state,
            stash_count = excluded.stash_count,
            common_dir = excluded.common_dir,
            is_worktree = excluded.is_worktree,
            missing = 0,
            updated_at = excluded.updated_at",
    )
    .bind(root_id)
    .bind(&f.path)
    .bind(&f.name)
    .bind(&f.rel_path)
    .bind(&f.group)
    .bind(group_custom)
    .bind(&f.tech)
    .bind(&f.description)
    .bind(f.has_git)
    .bind(&s.branch)
    .bind(s.dirty_count)
    .bind(s.last_commit_at)
    .bind(&s.last_commit_msg)
    .bind(modified)
    .bind(t)
    .bind(t)
    .bind(&s.upstream)
    .bind(s.ahead)
    .bind(s.behind)
    .bind(s.last_fetch_at)
    .bind(&s.op_state)
    .bind(s.stash_count)
    .bind(&s.common_dir)
    .bind(s.is_worktree)
    .execute(pool)
    .await?;
    let (id,): (i64,) = sqlx::query_as("SELECT id FROM projects WHERE path = ?").bind(&f.path).fetch_one(pool).await?;
    reindex(pool, id).await?;
    Ok(id)
}

pub async fn save_git_summary(pool: &SqlitePool, id: i64, s: &Summary) -> Result<()> {
    sqlx::query(
        "UPDATE projects SET has_git = ?, branch = ?, dirty_count = ?, last_commit_at = ?,
            last_commit_msg = ?, modified_at = MAX(COALESCE(modified_at, 0), COALESCE(?, 0)), updated_at = ?,
            upstream = ?, ahead = ?, behind = ?, last_fetch_at = ?, op_state = ?, stash_count = ?,
            common_dir = ?, is_worktree = ?
         WHERE id = ?",
    )
    .bind(s.has_git)
    .bind(&s.branch)
    .bind(s.dirty_count)
    .bind(s.last_commit_at)
    .bind(&s.last_commit_msg)
    .bind(s.last_commit_at)
    .bind(now())
    .bind(&s.upstream)
    .bind(s.ahead)
    .bind(s.behind)
    .bind(s.last_fetch_at)
    .bind(&s.op_state)
    .bind(s.stash_count)
    .bind(&s.common_dir)
    .bind(s.is_worktree)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn update_project(pool: &SqlitePool, id: i64, p: &Value) -> Result<()> {
    if let Some(v) = p.get("status").and_then(Value::as_str) {
        if !["activo", "pausado", "archivado"].contains(&v) {
            return Err(anyhow!("estado inválido: {v}"));
        }
        sqlx::query("UPDATE projects SET status = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("pinned").and_then(Value::as_bool) {
        sqlx::query("UPDATE projects SET pinned = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("hidden").and_then(Value::as_bool) {
        sqlx::query("UPDATE projects SET hidden = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("setupCommands").and_then(Value::as_str) {
        let v: String = v.chars().take(4000).collect();
        sqlx::query("UPDATE projects SET setup_commands = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("notes").and_then(Value::as_str) {
        sqlx::query("UPDATE projects SET notes = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("description").and_then(Value::as_str) {
        let v = v.trim();
        // Vacío = volver a la descripción detectada en el próximo escaneo.
        sqlx::query("UPDATE projects SET description = ?, description_custom = ? WHERE id = ?")
            .bind(if v.is_empty() { None } else { Some(v) })
            .bind(!v.is_empty())
            .bind(id)
            .execute(pool)
            .await?;
    }
    if let Some(v) = p.get("groupName").and_then(Value::as_str) {
        let v = v.trim();
        if v.is_empty() {
            return Err(anyhow!("el grupo no puede estar vacío"));
        }
        ensure_group(pool, v).await?;
        sqlx::query("UPDATE projects SET group_name = ?, group_custom = 1 WHERE id = ?")
            .bind(v)
            .bind(id)
            .execute(pool)
            .await?;
    }
    sqlx::query("UPDATE projects SET updated_at = ? WHERE id = ?").bind(now()).bind(id).execute(pool).await?;
    reindex(pool, id).await
}

async fn reindex(pool: &SqlitePool, id: i64) -> Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM projects_fts WHERE rowid = ?").bind(id).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO projects_fts (rowid, name, description, tech, group_name, notes, rel_path)
         SELECT id, name, COALESCE(description, ''), tech, group_name, notes, rel_path FROM projects WHERE id = ?",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Búsqueda FTS5 por prefijo; devuelve ids ordenados por relevancia.
pub async fn search(pool: &SqlitePool, q: &str) -> Result<Vec<i64>> {
    let terms: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    if terms.is_empty() {
        return Ok(vec![]);
    }
    let rows: Vec<(i64,)> =
        sqlx::query_as("SELECT rowid FROM projects_fts WHERE projects_fts MATCH ? ORDER BY bm25(projects_fts, 10.0, 2.0, 4.0, 4.0, 1.0, 6.0) LIMIT 500")
            .bind(terms.join(" "))
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub async fn get_setting(pool: &SqlitePool, key: &str) -> Result<Option<Value>> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT value FROM settings WHERE key = ?").bind(key).fetch_optional(pool).await?;
    Ok(row.and_then(|r| serde_json::from_str(&r.0).ok()))
}

pub async fn set_setting(pool: &SqlitePool, key: &str, value: &Value) -> Result<()> {
    sqlx::query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(value.to_string())
        .execute(pool)
        .await?;
    Ok(())
}

/// Proyectos con git que se pueden operar en segundo plano o en lote.
pub async fn git_projects(pool: &SqlitePool) -> Result<Vec<Project>> {
    let sql = format!("SELECT {COLS} FROM projects WHERE has_git = 1 AND missing = 0 AND hidden = 0");
    Ok(sqlx::query_as(&sql).fetch_all(pool).await?)
}
