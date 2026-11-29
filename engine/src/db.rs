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
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub name: String,
    pub color: String,
    /// Obsoleto (subentornos retirados): siempre None tras `flatten_subgroups`.
    pub parent: Option<String>,
    /// Creado a mano por el usuario: se conserva aunque no tenga proyectos.
    pub custom: bool,
    /// Carpeta raíz si el entorno se importó desde una carpeta.
    pub path: Option<String>,
}

/// Borra los grupos que se quedaron sin proyectos visibles (los quitados de la lista no cuentan), salvo los creados a mano y los que
/// aún contienen subentornos. Los subentornos huérfanos vuelven al primer nivel.
const PRUNE_GROUPS: &str = "DELETE FROM groups WHERE custom = 0 \
    AND name NOT IN (SELECT DISTINCT group_name FROM projects WHERE hidden = 0) \
    AND name NOT IN (SELECT parent FROM groups WHERE parent IS NOT NULL)";
const ORPHANS: &str = "UPDATE groups SET parent = NULL WHERE parent IS NOT NULL AND parent NOT IN (SELECT name FROM groups)";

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
    flatten_subgroups(&pool).await?;
    Ok(pool)
}

/// Los subentornos se retiraron: sus proyectos y comandos de grupo pasan a su entorno y el
/// subentorno desaparece. Idempotente (sin subentornos no hace nada).
async fn flatten_subgroups(pool: &SqlitePool) -> Result<()> {
    let subs: Vec<(String, String)> =
        sqlx::query_as("SELECT name, parent FROM groups WHERE parent IS NOT NULL").fetch_all(pool).await?;
    if subs.is_empty() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    for (sub, parent) in &subs {
        sqlx::query("UPDATE projects SET group_name = ?, group_custom = 1 WHERE group_name = ?")
            .bind(parent)
            .bind(sub)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE custom_commands SET target = ? WHERE scope = 'group' AND target = ?")
            .bind(parent)
            .bind(sub)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM groups WHERE name = ?").bind(sub).execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE groups SET parent = NULL").execute(&mut *tx).await?;
    // Identidad git esperada por grupo (settings 'git.prefs'): la del subentorno pasa a su
    // entorno si este no tiene una propia.
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = 'git.prefs'").fetch_optional(&mut *tx).await?;
    if let Some(mut prefs) = row.and_then(|r| serde_json::from_str::<Value>(&r.0).ok()) {
        if let Some(ids) = prefs.get_mut("identities").and_then(Value::as_object_mut) {
            let mut changed = false;
            for (sub, parent) in &subs {
                if let Some(id) = ids.remove(sub) {
                    changed = true;
                    ids.entry(parent.clone()).or_insert(id);
                }
            }
            if changed {
                sqlx::query("UPDATE settings SET value = ? WHERE key = 'git.prefs'").bind(prefs.to_string()).execute(&mut *tx).await?;
            }
        }
    }
    // group_name forma parte del índice de búsqueda: se reconstruye entero.
    sqlx::query("DELETE FROM projects_fts").execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO projects_fts (rowid, name, description, tech, group_name, notes, rel_path)
         SELECT id, name, COALESCE(description, ''), tech, group_name, notes, rel_path FROM projects",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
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
    // Los proyectos que el usuario puso en un entorno (o dejó sueltos a mano) se quedan: solo
    // dejan de depender de la raíz. Se van los que únicamente venían del escaneo.
    sqlx::query("UPDATE projects SET root_id = NULL WHERE root_id = ? AND hidden = 0 AND group_custom = 1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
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
    // Dos pasadas: la segunda quita los entornos que solo seguían vivos por un subentorno recién podado.
    sqlx::query(PRUNE_GROUPS).execute(&mut *tx).await?;
    sqlx::query(PRUNE_GROUPS).execute(&mut *tx).await?;
    sqlx::query(ORPHANS).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Quita los grupos automáticos que se quedaron vacíos (tras mover proyectos o re-escanear).
pub async fn prune_groups(pool: &SqlitePool) -> Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query(PRUNE_GROUPS).execute(&mut *tx).await?;
    sqlx::query(PRUNE_GROUPS).execute(&mut *tx).await?;
    sqlx::query(ORPHANS).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// El grupo y sus subentornos: lo que abarca un ámbito «grupo» (búsqueda, actividad).
pub async fn group_and_children(pool: &SqlitePool, name: &str) -> Result<std::collections::HashSet<String>> {
    let kids: Vec<(String,)> = sqlx::query_as("SELECT name FROM groups WHERE parent = ?").bind(name).fetch_all(pool).await?;
    let mut set: std::collections::HashSet<String> = kids.into_iter().map(|k| k.0).collect();
    set.insert(name.to_string());
    Ok(set)
}

/// Entorno que contiene a un grupo (None si es de primer nivel).
pub async fn group_parent(pool: &SqlitePool, name: &str) -> Result<Option<String>> {
    let row: Option<(Option<String>,)> =
        sqlx::query_as("SELECT parent FROM groups WHERE name = ?").bind(name).fetch_optional(pool).await?;
    Ok(row.and_then(|r| r.0))
}

pub async fn groups(pool: &SqlitePool) -> Result<Vec<Group>> {
    Ok(sqlx::query_as("SELECT name, color, parent, custom, path FROM groups ORDER BY name").fetch_all(pool).await?)
}

pub async fn group_row(pool: &SqlitePool, name: &str) -> Result<Option<Group>> {
    Ok(sqlx::query_as("SELECT name, color, parent, custom, path FROM groups WHERE name = ?")
        .bind(name)
        .fetch_optional(pool)
        .await?)
}

pub fn valid_group_name(name: &str) -> Result<&str> {
    let n = name.trim();
    if n.is_empty() {
        return Err(anyhow!("el nombre no puede estar vacío"));
    }
    if n.chars().count() > 60 || n.chars().any(char::is_control) {
        return Err(anyhow!("nombre de entorno inválido"));
    }
    Ok(n)
}

fn valid_color(c: &str) -> Result<()> {
    let ok = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit());
    if ok { Ok(()) } else { Err(anyhow!("color inválido: {c}")) }
}

/// Crea un entorno vacío. `path`: carpeta raíz si se importó desde una carpeta.
pub async fn create_group(pool: &SqlitePool, name: &str, color: Option<&str>, path: Option<&str>) -> Result<()> {
    let name = valid_group_name(name)?;
    if group_row(pool, name).await?.is_some() {
        return Err(anyhow!("ya existe un entorno llamado «{name}»"));
    }
    if let Some(c) = color {
        valid_color(c)?;
    }
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM groups").fetch_one(pool).await?;
    let color = color.unwrap_or(PALETTE[(n as usize) % PALETTE.len()]);
    sqlx::query("INSERT INTO groups (name, color, sort, custom, path) VALUES (?, ?, ?, 1, ?)")
        .bind(name)
        .bind(color)
        .bind(n)
        .bind(path)
        .execute(pool)
        .await?;
    Ok(())
}

/// Cambia la carpeta raíz de un entorno (None = sin carpeta). La ruta ya viene validada; una
/// carpeta es raíz de un solo entorno.
pub async fn set_group_path(pool: &SqlitePool, name: &str, path: Option<&str>) -> Result<()> {
    if group_row(pool, name).await?.is_none() {
        return Err(anyhow!("el entorno «{name}» no existe"));
    }
    if let Some(p) = path {
        if let Some(g) = group_by_path(pool, p).await?.filter(|g| g != name) {
            return Err(anyhow!("esa carpeta ya está enlazada al entorno «{g}»"));
        }
    }
    sqlx::query("UPDATE groups SET path = ?, custom = 1 WHERE name = ?").bind(path).bind(name).execute(pool).await?;
    Ok(())
}

/// Entorno ya importado desde esta carpeta, si lo hay.
pub async fn group_by_path(pool: &SqlitePool, path: &str) -> Result<Option<String>> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT name FROM groups WHERE path = ?").bind(path).fetch_optional(pool).await?;
    Ok(row.map(|r| r.0))
}

/// Nombre del grupo automático de un escaneo: no se mezcla con un entorno importado desde
/// otra carpeta (con `path`). Estable entre escaneos: «base», «base 2»…
pub async fn auto_group_name(pool: &SqlitePool, base: &str) -> Result<String> {
    let mut name = base.to_string();
    let mut i = 2;
    while let Some(g) = group_row(pool, &name).await? {
        if g.path.is_none() {
            break;
        }
        name = format!("{base} {i}");
        i += 1;
    }
    Ok(name)
}

/// Nombre libre a partir de `base`: «base», «base 2», «base 3»…
pub async fn free_group_name(pool: &SqlitePool, base: &str) -> Result<String> {
    // Nombre de carpeta: se recorta para que «nombre N» siga cabiendo en el límite.
    let base: String = base.trim().chars().filter(|c| !c.is_control()).take(54).collect();
    let base = valid_group_name(&base)?.to_string();
    let mut name = base.clone();
    let mut i = 2;
    while group_row(pool, &name).await?.is_some() {
        name = format!("{base} {i}");
        i += 1;
    }
    Ok(name)
}

/// Cambia el color de un entorno.
pub async fn update_group(pool: &SqlitePool, name: &str, p: &Value) -> Result<()> {
    let Some(g) = group_row(pool, name).await? else {
        return Err(anyhow!("el entorno «{name}» no existe"));
    };
    if let Some(c) = p.get("color").and_then(Value::as_str) {
        valid_color(c)?;
        // Tocado por el usuario: ya no es un grupo automático que la limpieza pueda borrar.
        sqlx::query("UPDATE groups SET color = ?, custom = 1 WHERE name = ?").bind(c).bind(&g.name).execute(pool).await?;
    }
    Ok(())
}

/// Quita de la lista un entorno o subentorno junto con sus subentornos: oculta sus proyectos
/// (igual que «Quitar de la lista») y borra los grupos. No mueve nada ni toca el disco.
/// Devuelve cuántos proyectos se ocultaron.
pub async fn remove_group(pool: &SqlitePool, name: &str) -> Result<i64> {
    if group_row(pool, name).await?.is_none() {
        return Err(anyhow!("el entorno «{name}» no existe"));
    }
    let mut tx = pool.begin().await?;
    let names = "SELECT name FROM groups WHERE name = ?1 OR parent = ?1";
    let hidden = sqlx::query(&format!("UPDATE projects SET hidden = 1 WHERE hidden = 0 AND group_name IN ({names})"))
        .bind(name)
        .execute(&mut *tx)
        .await?
        .rows_affected() as i64;
    // Los proyectos ocultos dejan de apuntar a un entorno que desaparece (si no, reaparecerían
    // en otro homónimo), y los comandos del entorno se van con él.
    sqlx::query(&format!("UPDATE projects SET group_name = '', group_custom = 0 WHERE group_name IN ({names})"))
        .bind(name)
        .execute(&mut *tx)
        .await?;
    sqlx::query(&format!("DELETE FROM custom_commands WHERE scope = 'group' AND target IN ({names})"))
        .bind(name)
        .execute(&mut *tx)
        .await?;
    sqlx::query(&format!("DELETE FROM groups WHERE name IN ({names})")).bind(name).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(hidden)
}

pub async fn ensure_group(pool: &SqlitePool, name: &str) -> Result<()> {
    // Nombre vacío = proyecto suelto, sin entorno.
    if name.is_empty() {
        return Ok(());
    }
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
            name = CASE WHEN name_custom = 1 THEN name ELSE excluded.name END,
            rel_path = excluded.rel_path,
            group_name = CASE WHEN group_custom = 1 THEN group_name ELSE excluded.group_name END,
            group_custom = MAX(group_custom, excluded.group_custom),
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
        // Un entorno automático que se queda sin proyectos visibles desaparece.
        if v {
            prune_groups(pool).await?;
        }
    }
    if let Some(v) = p.get("setupCommands").and_then(Value::as_str) {
        let v: String = v.chars().take(4000).collect();
        sqlx::query("UPDATE projects SET setup_commands = ? WHERE id = ?").bind(v).bind(id).execute(pool).await?;
    }
    if let Some(v) = p.get("name").and_then(Value::as_str) {
        let v = v.trim();
        if v.chars().count() > 120 || v.chars().any(char::is_control) {
            return Err(anyhow!("nombre de proyecto inválido"));
        }
        // Vacío = volver al nombre de la carpeta.
        let (path,): (String,) = sqlx::query_as("SELECT path FROM projects WHERE id = ?").bind(id).fetch_one(pool).await?;
        let folder = Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (name, custom) = if v.is_empty() || v == folder { (folder, false) } else { (v.to_string(), true) };
        sqlx::query("UPDATE projects SET name = ?, name_custom = ? WHERE id = ?").bind(name).bind(custom).bind(id).execute(pool).await?;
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
        // Vacío = proyecto suelto (sin entorno).
        let v = v.trim();
        ensure_group(pool, v).await?;
        sqlx::query("UPDATE projects SET group_name = ?, group_custom = 1 WHERE id = ?")
            .bind(v)
            .bind(id)
            .execute(pool)
            .await?;
        prune_groups(pool).await?;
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
