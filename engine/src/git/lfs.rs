//! Git LFS: detectar, rastrear patrones, descargar (pull), liberar espacio (prune) y bloqueos.
//! Formatos tomados de git-lfs 3.x (`ls-files --json`, `track` sin argumentos, `locks --json`).

use super::{lock, read, runner, write};
use anyhow::{bail, Result};
use runner::Kind;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pattern {
    pub pattern: String,
    /// Archivo donde está declarado (.gitattributes, sub/.gitattributes…).
    pub source: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LfsFile {
    pub name: String,
    pub size: u64,
    /// El contenido real está en disco (no solo el puntero).
    pub downloaded: bool,
    pub checkout: bool,
    pub oid: String,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LfsInfo {
    /// La extensión git-lfs está instalada en la máquina.
    pub installed: bool,
    pub version: Option<String>,
    /// El repo usa LFS (patrones o archivos rastreados).
    pub used: bool,
    /// Los filtros de LFS están activos para este repo (config global o local).
    pub configured: bool,
    pub patterns: Vec<Pattern>,
    pub files: Vec<LfsFile>,
    /// Archivos que en disco son solo el puntero (faltan descargar).
    pub pending: usize,
    /// Bytes de los archivos LFS del commit actual.
    pub total_size: u64,
}

/// `git lfs track` sin argumentos: «    patrón (origen)» bajo «Listing tracked patterns».
pub fn parse_patterns(out: &str) -> Vec<Pattern> {
    let mut list = Vec::new();
    let mut on = false;
    for l in out.lines() {
        if l.starts_with("Listing tracked patterns") {
            on = true;
            continue;
        }
        if l.starts_with("Listing excluded patterns") {
            break;
        }
        if !on {
            continue;
        }
        let t = l.trim();
        if t.is_empty() {
            continue;
        }
        match (t.rfind(" ("), t.ends_with(')')) {
            (Some(i), true) => list.push(Pattern { pattern: t[..i].to_string(), source: t[i + 2..t.len() - 1].to_string() }),
            _ => list.push(Pattern { pattern: t.to_string(), source: ".gitattributes".into() }),
        }
    }
    list
}

pub fn parse_files(json: &str) -> Vec<LfsFile> {
    let v: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    v["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|f| {
            Some(LfsFile {
                name: f["name"].as_str()?.to_string(),
                size: f["size"].as_u64().unwrap_or(0),
                downloaded: f["downloaded"].as_bool().unwrap_or(false),
                checkout: f["checkout"].as_bool().unwrap_or(false),
                oid: f["oid"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect()
}

pub async fn installed() -> Option<String> {
    let o = tokio::process::Command::new(runner::git_program()).args(["lfs", "version"]).stdin(std::process::Stdio::null()).output().await.ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

/// ¿El repo declara patrones LFS? (sin necesitar la extensión: se lee .gitattributes).
fn declares_lfs(path: &str) -> bool {
    std::fs::read_to_string(std::path::Path::new(path).join(".gitattributes")).is_ok_and(|t| t.contains("filter=lfs"))
}

pub async fn info(path: &str) -> Result<LfsInfo> {
    let mut i = LfsInfo { version: installed().await, ..Default::default() };
    i.installed = i.version.is_some();
    i.configured = read(path, &["config", "--get", "filter.lfs.process"]).await.is_ok_and(|s| !s.trim().is_empty());
    if !i.installed {
        i.used = declares_lfs(path);
        return Ok(i);
    }
    i.patterns = parse_patterns(&read(path, &["lfs", "track"]).await.unwrap_or_default());
    // Sin commits, ls-files falla: no es un error.
    if read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.is_ok() {
        i.files = parse_files(&read(path, &["lfs", "ls-files", "--json"]).await.unwrap_or_default());
    }
    i.pending = i.files.iter().filter(|f| !f.downloaded || !f.checkout).count();
    i.total_size = i.files.iter().map(|f| f.size).sum();
    i.used = !i.patterns.is_empty() || !i.files.is_empty() || declares_lfs(path);
    Ok(i)
}

fn check_pattern(p: &str) -> Result<()> {
    let p = p.trim();
    if p.is_empty() || p.len() > 200 || p.starts_with('-') || p.chars().any(|c| c.is_control()) {
        bail!("patrón inválido: {p}");
    }
    Ok(())
}

fn check_file(f: &str) -> Result<()> {
    if f.is_empty() || f.starts_with('-') || f.starts_with('/') || f.split('/').any(|c| c == "..") || f.chars().any(|c| c.is_control()) {
        bail!("ruta inválida: {f}");
    }
    Ok(())
}

async fn need_lfs() -> Result<()> {
    if installed().await.is_none() {
        bail!("git-lfs no está instalado (brew install git-lfs)");
    }
    Ok(())
}

/// Activa LFS solo en este repo (hooks y filtros en .git/config), sin tocar la config global.
pub async fn install_local(path: &str) -> Result<String> {
    need_lfs().await?;
    let _g = lock(path).await;
    write(path, &["lfs", "install", "--local"]).await
}

/// Rastrea (o deja de rastrear) un patrón. Modifica .gitattributes: queda como cambio a commitear.
pub async fn track(path: &str, pattern: &str, untrack: bool) -> Result<String> {
    need_lfs().await?;
    check_pattern(pattern)?;
    let _g = lock(path).await;
    write(path, &["lfs", if untrack { "untrack" } else { "track" }, pattern.trim()]).await
}

/// Descarga y saca los archivos LFS de la rama actual.
pub async fn pull(path: &str) -> Result<String> {
    need_lfs().await?;
    let _g = lock(path).await;
    let o = runner::exec(Some(path), &["lfs", "pull"], Kind::Net).await?;
    Ok(format!("{}{}", o.stdout, o.stderr))
}

/// Borra del disco las versiones LFS viejas que ya están en el remoto.
pub async fn prune(path: &str) -> Result<String> {
    need_lfs().await?;
    let _g = lock(path).await;
    let o = runner::exec(Some(path), &["lfs", "prune", "--verbose"], Kind::Net).await?;
    Ok(format!("{}{}", o.stdout, o.stderr))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LfsLock {
    pub id: String,
    pub path: String,
    pub owner: String,
    pub locked_at: String,
}

/// Bloqueos del servidor (requiere un hosting con API de LFS).
pub async fn locks(path: &str) -> Result<Vec<LfsLock>> {
    need_lfs().await?;
    let o = runner::exec(Some(path), &["lfs", "locks", "--json"], Kind::Net).await?;
    let v: Value = serde_json::from_str(o.stdout.trim()).unwrap_or(Value::Null);
    if !v.is_array() {
        let hint = o.stderr.trim();
        bail!("el servidor no informó bloqueos{}", if hint.is_empty() { String::new() } else { format!(": {hint}") });
    }
    Ok(v.as_array()
        .into_iter()
        .flatten()
        .map(|l| LfsLock {
            id: l["id"].as_str().unwrap_or("").to_string(),
            path: l["path"].as_str().unwrap_or("").to_string(),
            owner: l["owner"]["name"].as_str().unwrap_or("").to_string(),
            locked_at: l["locked_at"].as_str().unwrap_or("").to_string(),
        })
        .collect())
}

pub async fn set_lock(path: &str, file: &str, unlock: bool, force: bool) -> Result<String> {
    need_lfs().await?;
    check_file(file)?;
    let mut args = vec!["lfs", if unlock { "unlock" } else { "lock" }];
    if unlock && force {
        args.push("--force");
    }
    args.extend(["--", file]);
    let o = runner::exec(Some(path), &args, Kind::Net).await?;
    Ok(format!("{}{}", o.stdout, o.stderr))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_track_and_files() {
        let out = "Listing tracked patterns\n    *.bin (.gitattributes)\n    assets/*.psd (assets/.gitattributes)\nListing excluded patterns\n    *.txt (.gitattributes)\n";
        assert_eq!(
            parse_patterns(out),
            vec![
                Pattern { pattern: "*.bin".into(), source: ".gitattributes".into() },
                Pattern { pattern: "assets/*.psd".into(), source: "assets/.gitattributes".into() }
            ]
        );
        let j = r#"{"files":[{"name":"a b.bin","size":2000,"checkout":false,"downloaded":false,"oid":"5c0e"},{"size":1}]}"#;
        let f = parse_files(j);
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].name.as_str(), f[0].size, f[0].downloaded), ("a b.bin", 2000, false));
        assert!(parse_files("basura").is_empty());
    }
}
