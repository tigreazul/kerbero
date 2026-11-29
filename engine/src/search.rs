//! Búsqueda entre proyectos: código (`git grep`) y commits (`git log`). Los resultados llegan
//! por eventos (`search.hits`, `search.done`) a medida que termina cada repo.

use crate::{db, git, Ctx};
use anyhow::{bail, Result};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, BufReader};
use std::time::Duration;
use tokio::sync::Semaphore;

const PARALLEL: usize = 4;
const PER_FILE: &str = "20";
const PER_PROJECT: usize = 200;
const TOTAL: usize = 2000;
const LINE_MAX: usize = 300;
const COMMITS_PER_PROJECT: usize = 50;

/// Búsquedas en curso: id → cancelada. Una cancelación que llega antes de empezar queda anotada.
fn searches() -> &'static Mutex<HashMap<String, bool>> {
    static S: std::sync::OnceLock<Mutex<HashMap<String, bool>>> = std::sync::OnceLock::new();
    S.get_or_init(Default::default)
}

pub fn cancel(id: &str) {
    searches().lock().unwrap().insert(id.to_string(), true);
}

fn cancelled(id: &str) -> bool {
    searches().lock().unwrap().get(id).copied().unwrap_or(false)
}

#[derive(Clone, Debug, Default)]
pub struct Query {
    pub text: String,
    /// literal | regex
    pub regex: bool,
    pub ignore_case: bool,
    /// Revisión donde buscar (vacío = árbol de trabajo).
    pub rev: Option<String>,
    /// Commits: message | author | pickaxe
    pub mode: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Match {
    pub file: String,
    pub line: u32,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommitHit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    pub date: i64,
    pub subject: String,
}

fn check_query(q: &Query) -> Result<()> {
    let t = q.text.trim();
    if t.is_empty() {
        bail!("escribe qué buscar");
    }
    if t.len() > 500 || t.chars().any(|c| c.is_control()) {
        bail!("búsqueda inválida");
    }
    if let Some(r) = &q.rev {
        if r.starts_with('-') || r.contains("..") || r.chars().any(|c| c.is_whitespace() || c.is_control()) {
            bail!("revisión inválida: {r}");
        }
    }
    Ok(())
}

fn cut(s: &str) -> String {
    if s.chars().count() <= LINE_MAX {
        return s.to_string();
    }
    let mut t: String = s.chars().take(LINE_MAX).collect();
    t.push('…');
    t
}

/// Una línea de `git grep -n -z`: «ruta\0línea\0texto» (con rev: «rev:ruta\0…»).
pub fn parse_grep_line(raw: &str, rev: Option<&str>) -> Option<Match> {
    let mut it = raw.splitn(3, '\0');
    let file = it.next()?;
    let line = it.next()?.parse().ok()?;
    let text = it.next().unwrap_or("");
    let file = match rev {
        Some(r) => file.strip_prefix(&format!("{r}:")).unwrap_or(file),
        None => file,
    };
    Some(Match { file: file.to_string(), line, text: cut(text) })
}

/// `git grep` en un repo, leyendo en streaming y cortando al llegar al tope.
pub async fn grep_repo(path: &str, q: &Query, cap: usize, search_id: &str) -> Result<(Vec<Match>, bool)> {
    let mut c = tokio::process::Command::new(git::runner::git_program());
    c.arg("-C").arg(path).args(["-c", "core.quotepath=off", "--no-optional-locks", "grep", "-n", "-I", "-z", "--no-color", "--full-name", "--max-count", PER_FILE]);
    if q.ignore_case {
        c.arg("-i");
    }
    c.arg(if q.regex { "-E" } else { "-F" });
    c.arg("-e").arg(q.text.trim());
    if let Some(r) = &q.rev {
        c.arg(r);
    }
    c.arg("--");
    c.env("LC_ALL", "C").env("GIT_TERMINAL_PROMPT", "0").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    let mut child = c.spawn()?;
    let mut out = Vec::new();
    let mut truncated = false;
    if let Some(so) = child.stdout.take() {
        let mut reader = BufReader::new(so);
        let mut buf = Vec::new();
        loop {
            // Se revisa la cancelación aunque git todavía no haya escrito nada.
            buf.clear();
            let read = loop {
                match tokio::time::timeout(Duration::from_millis(200), reader.read_until(b'\n', &mut buf)).await {
                    Ok(r) => break Some(r),
                    Err(_) if cancelled(search_id) => break None,
                    Err(_) => continue,
                }
            };
            let Some(read) = read else {
                let _ = child.start_kill();
                break;
            };
            match read {
                Ok(0) => break,
                Ok(_) => {
                    // Líneas que no son UTF-8 (latin-1…) se muestran con reemplazos, sin cortar el resto.
                    let l = String::from_utf8_lossy(buf.strip_suffix(b"\n").unwrap_or(&buf)).into_owned();
                    if let Some(m) = parse_grep_line(&l, q.rev.as_deref()) {
                        out.push(m);
                    }
                }
                Err(e) => {
                    let _ = child.start_kill();
                    bail!("no se pudo leer la salida de git grep: {e}");
                }
            }
            if out.len() >= cap || cancelled(search_id) {
                truncated = out.len() >= cap;
                let _ = child.start_kill();
                break;
            }
        }
    }
    let st = child.wait_with_output().await?;
    // 1 = sin coincidencias; >1 = error (regex inválida, rev inexistente…).
    if !truncated && !cancelled(search_id) && st.status.code().unwrap_or(0) > 1 {
        let err = String::from_utf8_lossy(&st.stderr).trim().to_string();
        bail!("{}", if err.is_empty() { "git grep falló".into() } else { err });
    }
    Ok((out, truncated))
}

/// Commits que coinciden en un repo (mensaje, autor o pickaxe), de todas las ramas.
pub async fn commits_repo(path: &str, q: &Query, search_id: &str) -> Result<Vec<CommitHit>> {
    let t = q.text.trim();
    let mut args: Vec<String> = vec!["log".into(), "--all".into(), "-n".into(), COMMITS_PER_PROJECT.to_string(), "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s".into()];
    match q.mode.as_str() {
        "author" => args.push(format!("--author={t}")),
        "pickaxe" => args.push(format!("-S{t}")),
        _ => args.push(format!("--grep={t}")),
    }
    if q.ignore_case {
        args.push("--regexp-ignore-case".into());
    }
    if !q.regex && q.mode != "pickaxe" {
        args.push("--fixed-strings".into());
    }
    if q.regex && q.mode == "pickaxe" {
        args.push("--pickaxe-regex".into());
    }
    let mut c = tokio::process::Command::new(git::runner::git_program());
    c.arg("-C").arg(path).args(["-c", "core.quotepath=off", "--no-optional-locks"]).args(&args);
    c.env("LC_ALL", "C").env("GIT_TERMINAL_PROMPT", "0").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    let child = c.spawn()?;
    let wait = child.wait_with_output();
    tokio::pin!(wait);
    // Un pickaxe en un repo grande tarda: se corta en cuanto se cancela.
    let o = loop {
        tokio::select! {
            r = &mut wait => break r?,
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                if cancelled(search_id) {
                    return Ok(vec![]);
                }
            }
        }
    };
    if !o.status.success() {
        bail!("{}", String::from_utf8_lossy(&o.stderr).trim());
    }
    let out = String::from_utf8_lossy(&o.stdout).into_owned();
    Ok(out
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\x1f').collect();
            (f.len() == 6).then(|| CommitHit {
                hash: f[0].into(),
                short: f[1].into(),
                author: f[2].into(),
                email: f[3].into(),
                date: f[4].parse().unwrap_or(0),
                subject: cut(f[5]),
            })
        })
        .collect())
}

/// Proyectos donde buscar: uno, un grupo o todos (visibles, con git y en disco).
async fn targets(ctx: &Ctx, scope: &str, project_id: Option<i64>, group: Option<&str>) -> Result<Vec<db::Project>> {
    let all = db::projects(&ctx.pool).await?;
    let list: Vec<db::Project> = match scope {
        "project" => all.into_iter().filter(|p| Some(p.id) == project_id).collect(),
        // Un entorno abarca también sus subentornos.
        "group" => {
            let names = db::group_and_children(&ctx.pool, group.unwrap_or_default()).await?;
            all.into_iter().filter(|p| names.contains(&p.group_name)).collect()
        }
        "all" => all,
        _ => bail!("ámbito inválido: {scope}"),
    };
    Ok(list.into_iter().filter(|p| p.has_git && !p.missing).collect())
}

/// Lanza una búsqueda en segundo plano y devuelve cuántos repos se van a recorrer.
pub async fn start(ctx: &Arc<Ctx>, kind: &str, id: &str, q: Query, scope: &str, project_id: Option<i64>, group: Option<&str>) -> Result<usize> {
    check_query(&q)?;
    if !matches!(kind, "grep" | "commits") {
        bail!("tipo de búsqueda inválido");
    }
    if id.is_empty() || id.len() > 64 {
        bail!("id de búsqueda inválido");
    }
    let list = targets(ctx, scope, project_id, group).await?;
    let n = list.len();
    {
        let mut s = searches().lock().unwrap();
        // Cancelada antes de empezar: no se lanza nada.
        if s.get(id).copied().unwrap_or(false) {
            s.remove(id);
            ctx.emit("search.done", json!({ "searchId": id, "total": 0, "cancelled": true }));
            return Ok(0);
        }
        s.insert(id.to_string(), false);
    }
    let (ctx, kind, id) = (ctx.clone(), kind.to_string(), id.to_string());
    tokio::spawn(async move {
        let sem = Arc::new(Semaphore::new(PARALLEL));
        let total = Arc::new(Mutex::new(0usize));
        let mut set = tokio::task::JoinSet::new();
        for p in list {
            let (ctx, sem, q, kind, id, total) = (ctx.clone(), sem.clone(), q.clone(), kind.clone(), id.clone(), total.clone());
            set.spawn(async move {
                let _permit = sem.acquire_owned().await;
                let left = TOTAL.saturating_sub(*total.lock().unwrap());
                if cancelled(&id) || left == 0 {
                    return;
                }
                let base = json!({ "searchId": id, "projectId": p.id, "projectName": p.name });
                let mut ev = base.clone();
                match kind.as_str() {
                    "grep" => match grep_repo(&p.path, &q, PER_PROJECT.min(left), &id).await {
                        Ok((m, truncated)) => {
                            *total.lock().unwrap() += m.len();
                            ev["matches"] = json!(m);
                            ev["truncated"] = json!(truncated);
                        }
                        Err(e) => ev["error"] = json!(format!("{e:#}")),
                    },
                    _ => match commits_repo(&p.path, &q, &id).await {
                        Ok(c) => {
                            *total.lock().unwrap() += c.len();
                            ev["truncated"] = json!(c.len() >= COMMITS_PER_PROJECT);
                            ev["commits"] = json!(c);
                        }
                        Err(e) => ev["error"] = json!(format!("{e:#}")),
                    },
                }
                if !cancelled(&id) {
                    ctx.emit("search.hits", ev);
                }
            });
        }
        while set.join_next().await.is_some() {}
        let was = searches().lock().unwrap().remove(&id).unwrap_or(false);
        let t = *total.lock().unwrap();
        ctx.emit("search.done", json!({ "searchId": id, "total": t, "cancelled": was, "capped": t >= TOTAL }));
    });
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_grep_lines() {
        assert_eq!(parse_grep_line("src/a b.rs\012\0  let x = 1;", None), Some(Match { file: "src/a b.rs".into(), line: 12, text: "  let x = 1;".into() }));
        assert_eq!(parse_grep_line("HEAD~1:a.rs\03\0x", Some("HEAD~1")).unwrap().file, "a.rs");
        assert!(parse_grep_line("roto", None).is_none());
        let long = format!("a\01\0{}", "x".repeat(400));
        assert_eq!(parse_grep_line(&long, None).unwrap().text.chars().count(), LINE_MAX + 1);
    }

    #[tokio::test]
    async fn grep_and_commits_in_a_repo() {
        let d = std::env::temp_dir().join(format!("kerbero-search-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let sh = |args: &[&str]| {
            let o = std::process::Command::new("git").arg("-C").arg(&d).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().unwrap();
            assert!(o.status.success(), "{:?}", String::from_utf8_lossy(&o.stderr));
        };
        sh(&["init", "-q", "-b", "main"]);
        let many: String = (0..50).map(|i| format!("aguja {i}\n")).collect();
        std::fs::write(d.join("a.txt"), &many).unwrap();
        std::fs::write(d.join("-raro.txt"), "aguja con guion\n").unwrap();
        std::fs::write(d.join("b.bin"), [0u8, b'a', b'g', b'u', b'j', b'a']).unwrap();
        // Una línea latin-1 antes de otras coincidencias no corta el resto.
        std::fs::write(d.join("0latin.txt"), b"aguja \xe1rbol\naguja dos\n").unwrap();
        sh(&["add", "."]);
        sh(&["commit", "-qm", "Agrega agujas"]);
        let p = d.to_str().unwrap();
        let q = Query { text: "aguja".into(), ..Default::default() };
        let (m, trunc) = grep_repo(p, &q, 200, "t1").await.unwrap();
        // 20 por archivo como máximo, binarios fuera, rutas con guion bien.
        assert_eq!(m.iter().filter(|x| x.file == "a.txt").count(), 20);
        assert!(m.iter().any(|x| x.file == "-raro.txt"));
        assert_eq!(m.iter().filter(|x| x.file == "0latin.txt").count(), 2);
        assert!(!m.iter().any(|x| x.file == "b.bin"));
        assert!(!trunc);
        let (m, trunc) = grep_repo(p, &q, 5, "t2").await.unwrap();
        assert_eq!((m.len(), trunc), (5, true));
        // Texto que empieza con guion: es el patrón, no una opción.
        let q2 = Query { text: "-raro".into(), ..Default::default() };
        assert!(grep_repo(p, &q2, 10, "t3").await.unwrap().0.is_empty());
        let bad = Query { text: "(".into(), regex: true, ..Default::default() };
        assert!(grep_repo(p, &bad, 10, "t4").await.is_err());
        let c = commits_repo(p, &Query { text: "AGUJAS".into(), ignore_case: true, mode: "message".into(), ..Default::default() }, "c1").await.unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].subject, "Agrega agujas");
        let c = commits_repo(p, &Query { text: "con guion".into(), mode: "pickaxe".into(), ..Default::default() }, "c2").await.unwrap();
        assert_eq!(c.len(), 1);
        assert!(check_query(&Query { text: "x".into(), rev: Some("--output=/tmp/x".into()), ..Default::default() }).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
