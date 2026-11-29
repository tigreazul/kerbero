//! Estadísticas de actividad (commits por día, autores) por proyecto y por grupo, y claves SSH.

use crate::{db, git, Ctx};
use anyhow::{bail, Result};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use tokio::sync::Semaphore;

const MAX_COMMITS: &str = "50000";

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Author {
    pub name: String,
    pub email: String,
    pub commits: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    /// Fecha local (AAAA-MM-DD) → commits. Solo los días con actividad.
    pub days: BTreeMap<String, u32>,
    pub total: u32,
    /// Commits del usuario (user.email del repo).
    pub mine: u32,
    pub authors: Vec<Author>,
    pub projects: u32,
    /// Proyectos que no se pudieron leer.
    pub failed: u32,
}

/// Líneas «fecha\x1femail\x1fnombre» (fecha ya en hora local).
pub fn tally(out: &str, me: Option<&str>, acc: &mut Activity, authors: &mut HashMap<String, Author>) {
    for l in out.lines() {
        let f: Vec<&str> = l.split('\x1f').collect();
        if f.len() != 3 || f[0].len() != 10 {
            continue;
        }
        *acc.days.entry(f[0].to_string()).or_default() += 1;
        acc.total += 1;
        let email = f[1].trim().to_lowercase();
        if me.is_some_and(|m| m.eq_ignore_ascii_case(&email)) {
            acc.mine += 1;
        }
        let a = authors.entry(email.clone()).or_insert_with(|| Author { name: f[2].to_string(), email, commits: 0 });
        a.commits += 1;
    }
}

fn finish(mut acc: Activity, authors: HashMap<String, Author>) -> Activity {
    let mut list: Vec<Author> = authors.into_values().collect();
    list.sort_by(|a, b| b.commits.cmp(&a.commits).then(a.name.cmp(&b.name)));
    list.truncate(10);
    acc.authors = list;
    acc
}

async fn repo_log(path: &str, days: u32) -> Result<(String, Option<String>)> {
    let me = git::read(path, &["config", "user.email"]).await.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    // Sin commits: actividad vacía (no es un error).
    if git::read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.is_err() {
        return Ok((String::new(), me));
    }
    let since = format!("--since={days}.days.ago");
    // format-local: el día se cuenta en la zona horaria de esta máquina.
    let out = git::read(path, &["log", "--no-merges", "-n", MAX_COMMITS, &since, "--date=format-local:%Y-%m-%d", "--format=%cd%x1f%ae%x1f%an"]).await?;
    // --since filtra por fecha de commit: se cuenta por esa misma fecha.
    Ok((out, me))
}

pub async fn project(path: &str, days: u32) -> Result<Activity> {
    if !(1..=3660).contains(&days) {
        bail!("rango de días inválido");
    }
    let mut acc = Activity { projects: 1, ..Default::default() };
    let mut authors = HashMap::new();
    // Repo sin commits: actividad vacía, no error.
    if let Ok((out, me)) = repo_log(path, days).await {
        tally(&out, me.as_deref(), &mut acc, &mut authors);
    }
    Ok(finish(acc, authors))
}

/// Suma de un grupo (o de todos con `group` None).
pub async fn group(ctx: &Arc<Ctx>, group: Option<&str>, days: u32) -> Result<Activity> {
    if !(1..=3660).contains(&days) {
        bail!("rango de días inválido");
    }
    // Un entorno abarca también sus subentornos.
    let names = match group {
        Some(g) => Some(db::group_and_children(&ctx.pool, g).await?),
        None => None,
    };
    let list: Vec<db::Project> = db::projects(&ctx.pool)
        .await?
        .into_iter()
        .filter(|p| p.has_git && !p.missing && names.as_ref().is_none_or(|n| n.contains(&p.group_name)))
        .collect();
    let sem = Arc::new(Semaphore::new(4));
    let mut set = tokio::task::JoinSet::new();
    for p in list {
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await;
            repo_log(&p.path, days).await
        });
    }
    let mut acc = Activity::default();
    let mut authors = HashMap::new();
    while let Some(r) = set.join_next().await {
        acc.projects += 1;
        match r {
            Ok(Ok((out, me))) => tally(&out, me.as_deref(), &mut acc, &mut authors),
            _ => acc.failed += 1,
        }
    }
    Ok(finish(acc, authors))
}

// ── Claves SSH ──────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SshKey {
    pub file: String,
    pub kind: String,
    pub comment: String,
    pub fingerprint: Option<String>,
    pub bits: Option<u32>,
    /// Existe la clave privada correspondiente.
    pub has_private: bool,
    /// Contenido de la clave pública (para copiarla).
    pub public: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SshInfo {
    pub dir: String,
    pub keys: Vec<SshKey>,
    /// Hosts declarados en ~/.ssh/config (sin comodines).
    pub hosts: Vec<String>,
}

pub fn ssh_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into())).join(".ssh")
}

/// Lee solo las claves públicas (`*.pub`) y los nombres de host de `config`.
pub async fn ssh_info(dir: &std::path::Path) -> Result<SshInfo> {
    let mut keys = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let path = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".pub") || !path.is_file() {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let text = text.trim().to_string();
            if text.len() > 16 * 1024 {
                continue;
            }
            let mut it = text.split_whitespace();
            let kind = it.next().unwrap_or("").to_string();
            let _body = it.next();
            let comment = it.collect::<Vec<_>>().join(" ");
            let fp = tokio::process::Command::new("ssh-keygen").arg("-lf").arg(&path).output().await.ok().filter(|o| o.status.success());
            let (bits, fingerprint) = match fp {
                Some(o) => {
                    let s = String::from_utf8_lossy(&o.stdout).to_string();
                    let mut w = s.split_whitespace();
                    (w.next().and_then(|b| b.parse().ok()), w.next().map(str::to_string))
                }
                None => (None, None),
            };
            let private = path.with_extension("");
            keys.push(SshKey { file: name, kind, comment, fingerprint, bits, has_private: private.is_file(), public: text });
        }
    }
    keys.sort_by(|a, b| a.file.cmp(&b.file));
    let hosts = std::fs::read_to_string(dir.join("config"))
        .map(|c| {
            let mut hs: Vec<String> = c
                .lines()
                .map(str::trim)
                .filter_map(|l| {
                    let mut w = l.split_whitespace();
                    w.next().filter(|k| k.eq_ignore_ascii_case("host")).map(|_| w.map(str::to_string).collect::<Vec<_>>())
                })
                .flatten()
                .filter(|h| !h.contains('*') && !h.contains('?') && !h.starts_with('!'))
                .collect();
            hs.dedup();
            hs
        })
        .unwrap_or_default();
    Ok(SshInfo { dir: dir.to_string_lossy().into_owned(), keys, hosts })
}

/// Nombre de archivo seguro para una clave nueva (para el comando de la terminal).
pub fn valid_key_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && !n.starts_with('.') && !n.starts_with('-') && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tallies_days_and_authors() {
        let mut acc = Activity::default();
        let mut au = HashMap::new();
        tally("2026-11-01\x1fA@x.com\x1fAna\n2026-11-01\x1fa@x.com\x1fAna\n2026-11-02\x1fb@x\x1fBeto\nroto", Some("a@x.com"), &mut acc, &mut au);
        let acc = finish(acc, au);
        assert_eq!((acc.total, acc.mine), (3, 2));
        assert_eq!(acc.days.get("2026-11-01"), Some(&2));
        assert_eq!(acc.authors[0].name, "Ana");
        assert_eq!(acc.authors[0].commits, 2);
    }

    #[tokio::test]
    async fn days_use_local_time() {
        // Un commit a las 23:30 UTC cae al día siguiente en una zona UTC+3.
        let d = std::env::temp_dir().join(format!("kerbero-stats-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let run = |args: &[&str], env: &[(&str, &str)]| {
            let mut c = std::process::Command::new("git");
            c.arg("-C").arg(&d).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args);
            for (k, v) in env {
                c.env(k, v);
            }
            assert!(c.output().unwrap().status.success());
        };
        run(&["init", "-q"], &[]);
        run(&["config", "user.email", "t@t"], &[]);
        let now = crate::now();
        let ts = format!("@{} +0000", now - (now % 86400) - 1800);
        run(&["commit", "-q", "--allow-empty", "-m", "x"], &[("GIT_AUTHOR_DATE", &ts), ("GIT_COMMITTER_DATE", &ts)]);
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(&d)
            .args(["log", "--date=format-local:%Y-%m-%d", "--format=%ad"])
            .env("TZ", "Etc/GMT-3")
            .output()
            .unwrap();
        let utc = std::process::Command::new("git").arg("-C").arg(&d).args(["log", "--date=format-local:%Y-%m-%d", "--format=%ad"]).env("TZ", "UTC").output().unwrap();
        assert_ne!(String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&utc.stdout), "el día depende de la zona local");
        let a = project(d.to_str().unwrap(), 30).await.unwrap();
        assert_eq!((a.total, a.mine), (1, 1));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn reads_only_public_keys() {
        let d = std::env::temp_dir().join(format!("kerbero-ssh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let ok = std::process::Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "prueba@kerbero", "-f"]).arg(d.join("id_test")).output().unwrap();
        assert!(ok.status.success());
        std::fs::write(d.join("config"), "Host github.com\n  User git\nHost *.corp\nHost alias1 alias2\n").unwrap();
        let info = ssh_info(&d).await.unwrap();
        assert_eq!(info.keys.len(), 1);
        let k = &info.keys[0];
        assert_eq!((k.kind.as_str(), k.comment.as_str(), k.has_private), ("ssh-ed25519", "prueba@kerbero", true));
        assert!(k.fingerprint.as_deref().is_some_and(|f| f.starts_with("SHA256:")));
        assert!(!k.public.contains("PRIVATE"));
        assert_eq!(info.hosts, ["github.com", "alias1", "alias2"]);
        assert!(valid_key_name("id_ed25519_trabajo") && !valid_key_name("../x") && !valid_key_name("-x"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
