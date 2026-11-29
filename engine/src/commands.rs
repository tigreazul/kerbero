//! Comandos personalizados: globales, por grupo, por proyecto y los del repo
//! (`.kerbero/commands.json`, código ajeno que se ejecuta solo tras aceptarlo).
//! Se ejecutan en la terminal de Kerbero; aquí solo se arman con las variables ya escapadas.

use crate::{db, git, now, Ctx};
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;

const REPO_FILE: &str = ".kerbero/commands.json";
const MAX_REPO_FILE: u64 = 64 * 1024;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    /// Id en la base (null para los del repo).
    pub id: Option<i64>,
    /// global | group | project | repo
    pub scope: String,
    pub target: String,
    pub name: String,
    pub command: String,
    /// Posición en el archivo del repo.
    pub index: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub commands: Vec<Command>,
    /// Hay `.kerbero/commands.json` en el repo.
    pub repo_file: bool,
    /// Huella actual del archivo del repo y si ya se aceptó esa versión.
    pub repo_hash: Option<String>,
    pub repo_trusted: bool,
    /// Error al leer el archivo del repo (JSON inválido, demasiado grande…).
    pub repo_error: Option<String>,
}

/// Caracteres invisibles o que reordenan el texto (bidi, ancho cero, separadores de línea):
/// harían que lo que se ve en la confirmación no sea lo que se ejecuta.
fn deceptive(c: char) -> bool {
    matches!(c as u32, 0x061C | 0x00AD | 0x180E | 0x200B..=0x200F | 0x2028..=0x202E | 0x2060..=0x2069 | 0xFEFF | 0xFFF9..=0xFFFB)
}

/// Rechaza saltos de línea, tabuladores (la terminal los toma como autocompletado) y
/// caracteres de control o invisibles.
fn check_text(what: &str, s: &str) -> Result<()> {
    if s.chars().any(|c| c.is_control() || deceptive(c)) {
        bail!("{what} no puede tener saltos de línea, tabuladores ni caracteres de control o invisibles");
    }
    Ok(())
}

/// Las variables van solas, fuera de comillas: Kerbero ya las escapa. Dentro de "…" o '…'
/// (o pegadas a una comilla o barra) el escape se invertiría y `$(…)` se ejecutaría.
fn check_placement(template: &str) -> Result<()> {
    let b = template.as_bytes();
    let (mut single, mut double, mut i) = (false, false, 0usize);
    while i < b.len() {
        let c = b[i];
        let var = c == b'$' && b.get(i + 1) == Some(&b'{');
        if var && (single || double) {
            let end = template[i..].find('}').map(|e| i + e + 1).unwrap_or(b.len());
            bail!("pon las variables sin comillas (Kerbero ya las escapa): {}", &template[i..end]);
        }
        if single {
            if c == b'\'' {
                single = false;
            }
        } else if c == b'\\' {
            if b.get(i + 1) == Some(&b'$') && b.get(i + 2) == Some(&b'{') {
                bail!("pon las variables sin barra invertida delante (Kerbero ya las escapa)");
            }
            i += 1;
        } else if c == b'\'' && !double {
            single = true;
        } else if c == b'"' {
            double = !double;
        } else if c == b'$' && b.get(i + 1) == Some(&b'{') {
            let prev = if i > 0 { b[i - 1] } else { b' ' };
            let end = template[i..].find('}').map(|e| i + e).unwrap_or(b.len() - 1);
            let next = b.get(end + 1).copied().unwrap_or(b' ');
            if matches!(prev, b'\'' | b'"' | b'\\') || matches!(next, b'\'' | b'"') {
                bail!("pon las variables sin comillas (Kerbero ya las escapa): {}", &template[i..=end]);
            }
            i = end;
        }
        i += 1;
    }
    if single || double {
        bail!("el comando tiene comillas sin cerrar");
    }
    Ok(())
}

fn validate(name: &str, command: &str) -> Result<()> {
    if name.trim().is_empty() || name.chars().count() > 80 {
        bail!("el nombre debe tener entre 1 y 80 caracteres");
    }
    if command.trim().is_empty() || command.len() > 2000 {
        bail!("el comando debe tener entre 1 y 2000 caracteres");
    }
    check_text("el nombre", name)?;
    check_text("el comando", command)?;
    check_placement(command)?;
    // Las variables desconocidas se detectan al guardar, no al ejecutar.
    for v in variables(command)? {
        if !is_known(&v) {
            bail!("variable desconocida: ${{{v}}} (usa project, path, branch, sha, files o input:Etiqueta)");
        }
    }
    Ok(())
}

fn is_known(v: &str) -> bool {
    matches!(v, "project" | "path" | "branch" | "sha" | "files") || v.strip_prefix("input:").is_some_and(|l| !l.trim().is_empty())
}

/// Variables `${…}` que usa una plantilla, en orden y sin repetir.
pub fn variables(template: &str) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = template;
    while let Some(i) = rest.find("${") {
        let after = &rest[i + 2..];
        let end = after.find('}').ok_or_else(|| anyhow!("falta cerrar «${{» en el comando"))?;
        let v = after[..end].trim().to_string();
        if !out.contains(&v) {
            out.push(v);
        }
        rest = &after[end + 1..];
    }
    Ok(out)
}

/// Comillas simples de shell (POSIX): todo valor sustituido es un solo argumento literal.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Sustituye las variables. Cada valor va entre comillas y se rechaza si tiene control.
pub fn expand(template: &str, vars: &HashMap<String, Vec<String>>) -> Result<String> {
    check_text("el comando", template)?;
    check_placement(template)?;
    let mut out = String::new();
    let mut rest = template;
    while let Some(i) = rest.find("${") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let end = after.find('}').ok_or_else(|| anyhow!("falta cerrar «${{» en el comando"))?;
        let v = after[..end].trim();
        let vals = vars.get(v).ok_or_else(|| anyhow!("falta el valor de ${{{v}}}"))?;
        for (k, val) in vals.iter().enumerate() {
            check_text(&format!("el valor de ${{{v}}}"), val)?;
            if k > 0 {
                out.push(' ');
            }
            out.push_str(&quote(val));
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// Huella del archivo del repo (SHA-1 de git, sin escribir el objeto).
async fn repo_hash(path: &str, bytes: &[u8]) -> Result<String> {
    use tokio::io::AsyncWriteExt;
    let mut c = tokio::process::Command::new(git::runner::git_program());
    c.arg("-C").arg(path).args(["hash-object", "--no-filters", "--stdin"]);
    c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let mut child = c.spawn()?;
    if let Some(mut si) = child.stdin.take() {
        si.write_all(bytes).await?;
        si.shutdown().await?;
    }
    let out = child.wait_with_output().await?;
    let h = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || h.is_empty() {
        bail!("no se pudo calcular la huella del archivo");
    }
    Ok(h)
}

/// Lee `.kerbero/commands.json`: `[{"name": "...", "command": "..."}]`.
async fn repo_commands(path: &str) -> (bool, Option<String>, Result<Vec<(String, String)>>) {
    let file = std::path::Path::new(path).join(REPO_FILE);
    let Ok(meta) = std::fs::symlink_metadata(&file) else { return (false, None, Ok(vec![])) };
    if !meta.is_file() {
        return (true, None, Err(anyhow!("{REPO_FILE} no es un archivo normal")));
    }
    if meta.len() > MAX_REPO_FILE {
        return (true, None, Err(anyhow!("{REPO_FILE} es demasiado grande")));
    }
    let bytes = match std::fs::read(&file) {
        Ok(b) => b,
        Err(e) => return (true, None, Err(anyhow!("no se pudo leer {REPO_FILE}: {e}"))),
    };
    let hash = repo_hash(path, &bytes).await.ok();
    let parsed = (|| -> Result<Vec<(String, String)>> {
        let v: Value = serde_json::from_slice(&bytes).map_err(|e| anyhow!("{REPO_FILE} no es JSON válido: {e}"))?;
        let arr = v.as_array().or_else(|| v["commands"].as_array()).ok_or_else(|| anyhow!("{REPO_FILE} debe ser una lista de comandos"))?;
        let mut out = Vec::new();
        for c in arr.iter().take(100) {
            let name = c["name"].as_str().unwrap_or("").to_string();
            let command = c["command"].as_str().unwrap_or("").to_string();
            validate(&name, &command)?;
            out.push((name, command));
        }
        Ok(out)
    })();
    (true, hash, parsed)
}

pub async fn list(ctx: &Ctx, project_id: Option<i64>) -> Result<List> {
    let project = match project_id {
        Some(id) => Some(db::get_project(&ctx.pool, id).await?),
        None => None,
    };
    let rows: Vec<(i64, String, String, String, String)> =
        sqlx::query_as("SELECT id, scope, target, name, command FROM custom_commands ORDER BY scope, name COLLATE NOCASE")
            .fetch_all(&ctx.pool)
            .await?;
    // Los comandos del entorno valen también en sus subentornos.
    let parent = match &project {
        Some(p) => db::group_parent(&ctx.pool, &p.group_name).await?,
        None => None,
    };
    let applies = |scope: &str, target: &str| match (scope, &project) {
        ("global", _) => true,
        ("group", Some(p)) => p.group_name == target || parent.as_deref() == Some(target),
        ("project", Some(p)) => p.id.to_string() == target,
        // Sin proyecto se listan todos (para administrarlos en Ajustes).
        (_, None) => true,
        _ => false,
    };
    let mut commands: Vec<Command> = rows
        .into_iter()
        .filter(|r| applies(&r.1, &r.2))
        .map(|(id, scope, target, name, command)| Command { id: Some(id), scope, target, name, command, index: None })
        .collect();
    let mut out = List { commands: vec![], repo_file: false, repo_hash: None, repo_trusted: false, repo_error: None };
    if let Some(p) = &project {
        if !p.missing {
            let (exists, hash, parsed) = repo_commands(&p.path).await;
            out.repo_file = exists;
            let trusted: Option<String> = sqlx::query_scalar("SELECT hash FROM command_trust WHERE project_id = ?").bind(p.id).fetch_optional(&ctx.pool).await?;
            out.repo_trusted = hash.is_some() && trusted == hash;
            out.repo_hash = hash;
            match parsed {
                Ok(list) => commands.extend(list.into_iter().enumerate().map(|(i, (name, command))| Command {
                    id: None,
                    scope: "repo".into(),
                    target: p.id.to_string(),
                    name,
                    command,
                    index: Some(i),
                })),
                Err(e) => out.repo_error = Some(format!("{e:#}")),
            }
        }
    }
    out.commands = commands;
    Ok(out)
}

pub async fn save(ctx: &Ctx, id: Option<i64>, scope: &str, target: &str, name: &str, command: &str) -> Result<i64> {
    validate(name, command)?;
    let target = match scope {
        "global" => String::new(),
        "group" if !target.trim().is_empty() => target.trim().to_string(),
        "project" => {
            let pid: i64 = target.parse().map_err(|_| anyhow!("proyecto inválido"))?;
            db::get_project(&ctx.pool, pid).await?;
            pid.to_string()
        }
        _ => bail!("ámbito inválido: {scope}"),
    };
    let t = now();
    Ok(match id {
        Some(id) => {
            let n = sqlx::query("UPDATE custom_commands SET scope = ?, target = ?, name = ?, command = ?, updated_at = ? WHERE id = ?")
                .bind(scope)
                .bind(&target)
                .bind(name.trim())
                .bind(command.trim())
                .bind(t)
                .bind(id)
                .execute(&ctx.pool)
                .await?
                .rows_affected();
            if n == 0 {
                bail!("el comando no existe");
            }
            id
        }
        None => sqlx::query("INSERT INTO custom_commands (scope, target, name, command, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(scope)
            .bind(&target)
            .bind(name.trim())
            .bind(command.trim())
            .bind(t)
            .bind(t)
            .execute(&ctx.pool)
            .await?
            .last_insert_rowid(),
    })
}

pub async fn delete(ctx: &Ctx, id: i64) -> Result<()> {
    sqlx::query("DELETE FROM custom_commands WHERE id = ?").bind(id).execute(&ctx.pool).await?;
    Ok(())
}

/// Acepta la versión actual del archivo del repo. `hash` debe coincidir con la que vio el usuario.
pub async fn trust(ctx: &Ctx, project_id: i64, hash: &str) -> Result<()> {
    let p = db::get_project(&ctx.pool, project_id).await?;
    let (_, current, _) = repo_commands(&p.path).await;
    if current.as_deref() != Some(hash) {
        bail!("el archivo de comandos del repo cambió: revísalo de nuevo");
    }
    sqlx::query("INSERT INTO command_trust (project_id, hash, trusted_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET hash = excluded.hash, trusted_at = excluded.trusted_at")
        .bind(project_id)
        .bind(hash)
        .bind(now())
        .execute(&ctx.pool)
        .await?;
    Ok(())
}

/// Valores de las variables para un proyecto.
async fn vars_for(path: &str, name: &str, inputs: &HashMap<String, String>, template: &str) -> Result<HashMap<String, Vec<String>>> {
    let mut v: HashMap<String, Vec<String>> = HashMap::new();
    v.insert("project".into(), vec![name.to_string()]);
    v.insert("path".into(), vec![path.to_string()]);
    let used = variables(template)?;
    if used.iter().any(|x| x == "branch") {
        let b = git::read(path, &["branch", "--show-current"]).await.map(|s| s.trim().to_string()).unwrap_or_default();
        if b.is_empty() {
            bail!("${{branch}}: el proyecto no está en una rama");
        }
        v.insert("branch".into(), vec![b]);
    }
    if used.iter().any(|x| x == "sha") {
        let s = git::read(path, &["rev-parse", "HEAD"]).await.map_err(|_| anyhow!("${{sha}}: el repo no tiene commits"))?;
        v.insert("sha".into(), vec![s.trim().to_string()]);
    }
    if used.iter().any(|x| x == "files") {
        let st = git::status(path).await?;
        // Una ruta que empieza con '-' se leería como opción del comando.
        let files: Vec<String> = st.files.into_iter().map(|f| if f.path.starts_with('-') { format!("./{}", f.path) } else { f.path }).collect();
        if files.is_empty() {
            bail!("${{files}}: no hay archivos con cambios");
        }
        v.insert("files".into(), files);
    }
    for x in used.iter().filter_map(|x| x.strip_prefix("input:")) {
        let key = format!("input:{x}");
        let val = inputs.get(&key).or_else(|| inputs.get(x)).ok_or_else(|| anyhow!("falta el valor de «{x}»"))?;
        v.insert(key, vec![val.clone()]);
    }
    Ok(v)
}

/// Arma el comando listo para la terminal. `source`: db (con `id`) o repo (con `index`).
pub async fn resolve(ctx: &Ctx, project_id: Option<i64>, source: &str, id: Option<i64>, index: Option<usize>, inputs: &HashMap<String, String>) -> Result<Value> {
    let project = match project_id {
        Some(id) => Some(db::get_project(&ctx.pool, id).await?),
        None => None,
    };
    let template = match source {
        "db" => {
            let id = id.ok_or_else(|| anyhow!("falta el id del comando"))?;
            let (scope, target, command): (String, String, String) =
                sqlx::query_as("SELECT scope, target, command FROM custom_commands WHERE id = ?").bind(id).fetch_optional(&ctx.pool).await?.ok_or_else(|| anyhow!("el comando no existe"))?;
            // Un comando de grupo o de proyecto solo se ejecuta donde corresponde.
            let parent = match &project {
                Some(p) => db::group_parent(&ctx.pool, &p.group_name).await?,
                None => None,
            };
            match (scope.as_str(), &project) {
                ("global", _) => {}
                ("group", Some(p)) if p.group_name == target || parent.as_deref() == Some(target.as_str()) => {}
                ("project", Some(p)) if p.id.to_string() == target => {}
                _ => bail!("ese comando no es de este proyecto"),
            }
            command
        }
        "repo" => {
            let p = project.as_ref().ok_or_else(|| anyhow!("falta el proyecto"))?;
            let (_, hash, parsed) = repo_commands(&p.path).await;
            let trusted: Option<String> = sqlx::query_scalar("SELECT hash FROM command_trust WHERE project_id = ?").bind(p.id).fetch_optional(&ctx.pool).await?;
            if hash.is_none() || trusted != hash {
                bail!("los comandos del repo cambiaron o todavía no los aceptaste: revísalos antes de ejecutar");
            }
            let list = parsed?;
            list.get(index.ok_or_else(|| anyhow!("falta el comando"))?).map(|(_, c)| c.clone()).ok_or_else(|| anyhow!("el comando no existe"))?
        }
        _ => bail!("origen inválido: {source}"),
    };
    let (vars, cwd) = match &project {
        Some(p) => (vars_for(&p.path, &p.name, inputs, &template).await?, Some(p.path.clone())),
        None => {
            if variables(&template)?.iter().any(|v| !v.starts_with("input:")) {
                bail!("este comando necesita un proyecto abierto");
            }
            let mut v = HashMap::new();
            for (k, val) in inputs {
                let key = if k.starts_with("input:") { k.clone() } else { format!("input:{k}") };
                v.insert(key, vec![val.clone()]);
            }
            (v, None)
        }
    };
    let cmd = expand(&template, &vars)?;
    Ok(json!({ "command": cmd, "cwd": cwd, "template": template }))
}

/// Plantillas para empezar (git-flow y comunes).
pub fn templates() -> Value {
    json!([
        { "name": "git-flow: empezar feature", "command": "git switch -c feature/${input:Nombre de la feature} develop" },
        { "name": "git-flow: terminar feature", "command": "git switch develop && git merge --no-ff ${branch} && git branch -d ${branch}" },
        { "name": "git-flow: empezar release", "command": "git switch -c release/${input:Versión} develop" },
        { "name": "git-flow: empezar hotfix", "command": "git switch -c hotfix/${input:Versión} main" },
        { "name": "Último commit en detalle", "command": "git show --stat ${sha}" },
        { "name": "Buscar en el código", "command": "git grep -n ${input:Texto}" },
        { "name": "Abrir la carpeta en Finder", "command": "open ${path}" }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variables_are_quoted_and_validated() {
        let mut v = HashMap::new();
        v.insert("branch".to_string(), vec!["x$(touch pwned)".to_string()]);
        v.insert("files".to_string(), vec!["a b.txt".to_string(), "it's.md".to_string()]);
        let out = expand("echo ${branch} && ls ${files}", &v).unwrap();
        assert_eq!(out, "echo 'x$(touch pwned)' && ls 'a b.txt' 'it'\\''s.md'");
        v.insert("branch".to_string(), vec!["a\nrm -rf ~".to_string()]);
        assert!(expand("echo ${branch}", &v).is_err(), "salto de línea en un valor");
        assert!(expand("echo hola\nrm -rf ~", &HashMap::new()).is_err(), "salto de línea en la plantilla");
        assert!(expand("echo ${nada}", &HashMap::new()).is_err());
        assert!(validate("x", "echo ${otra}").is_err());
        assert!(validate("x", "echo ${input:Nombre} ${branch}").is_ok());
        assert_eq!(variables("a ${branch} ${input:N} ${branch}").unwrap(), ["branch", "input:N"]);
        assert!(variables("a ${branch").is_err());
        // Variables entre comillas o pegadas a una: rechazadas (el escape se invertiría).
        for t in ["echo \"${branch}\"", "echo '${branch}'", "echo x\"${branch}\"", "echo \\${branch}", "echo \"a ${branch} b\""] {
            assert!(validate("x", t).is_err(), "{t}");
            assert!(expand(t, &v).is_err(), "{t}");
        }
        assert!(validate("x", "echo \"hola\" ${branch} 'chau'").is_ok());
        assert!(validate("x", "echo 'sin cerrar").is_err());
        // Tabuladores y caracteres invisibles o bidi.
        assert!(validate("x", "echo\ta").is_err());
        assert!(validate("x", "echo \u{202E}hola").is_err());
        assert!(validate("a\u{200B}b", "echo a").is_err());
    }

    #[tokio::test]
    async fn quoted_branch_does_not_execute() {
        // El valor peligroso, ya escapado, llega como texto literal al shell.
        let dir = std::env::temp_dir().join(format!("kerbero-cmd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut v = HashMap::new();
        v.insert("branch".to_string(), vec!["x$(touch pwned)`touch pwned2`;touch pwned3".to_string()]);
        let cmd = expand("echo ${branch}", &v).unwrap();
        let out = std::process::Command::new("/bin/sh").arg("-c").arg(&cmd).current_dir(&dir).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "x$(touch pwned)`touch pwned2`;touch pwned3");
        assert!(!dir.join("pwned").exists() && !dir.join("pwned2").exists() && !dir.join("pwned3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
