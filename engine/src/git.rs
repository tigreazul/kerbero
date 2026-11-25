//! Operaciones Git mediante la CLI del sistema.

use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use std::collections::HashMap;
use std::process::Stdio;
use tokio::process::Command;

#[derive(Default, Clone)]
pub struct Summary {
    pub has_git: bool,
    pub branch: Option<String>,
    pub dirty_count: i64,
    pub last_commit_at: Option<i64>,
    pub last_commit_msg: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub orig_path: Option<String>,
    /// M modificado, A agregado, D eliminado, R renombrado, ? sin seguimiento, U conflicto
    pub kind: String,
    pub add: Option<i64>,
    pub del: Option<i64>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub has_commits: bool,
    pub files: Vec<FileChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub at: i64,
}

fn cmd(path: &str, lock_free: bool) -> Command {
    let mut c = Command::new("git");
    c.arg("-C").arg(path);
    if lock_free {
        // Las lecturas no deben tocar el índice de repos ajenos.
        c.arg("--no-optional-locks");
    }
    c.arg("-c").arg("core.quotepath=off");
    c.env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C").stdin(Stdio::null());
    c
}

async fn run(mut c: Command) -> Result<String> {
    let out = c.output().await.map_err(|e| anyhow!("no se pudo ejecutar git: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = if err.trim().is_empty() { stdout.trim() } else { err.trim() };
        bail!("{msg}");
    }
    Ok(stdout)
}

async fn read(path: &str, args: &[&str]) -> Result<String> {
    let mut c = cmd(path, true);
    c.args(args);
    run(c).await
}

async fn write(path: &str, args: &[&str]) -> Result<String> {
    let mut c = cmd(path, false);
    c.args(args);
    run(c).await
}

pub async fn version() -> Option<String> {
    let out = Command::new("git").arg("--version").output().await.ok()?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn kind_of(xy: &str) -> String {
    let (x, y) = (xy.chars().next().unwrap_or('.'), xy.chars().nth(1).unwrap_or('.'));
    for k in ['D', 'A', 'R', 'M'] {
        if x == k || y == k {
            return if k == 'R' && y == 'D' { "D".into() } else { k.to_string() };
        }
    }
    "M".into()
}

pub async fn status(path: &str) -> Result<Status> {
    let raw = read(path, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]).await?;
    let mut st = Status::default();
    let mut it = raw.split('\0');
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.head ") {
                st.branch = (v != "(detached)").then(|| v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.oid ") {
                st.has_commits = v != "(initial)";
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                st.upstream = Some(v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                let mut p = v.split(' ');
                st.ahead = p.next().and_then(|s| s.trim_start_matches('+').parse().ok()).unwrap_or(0);
                st.behind = p.next().and_then(|s| s.trim_start_matches('-').parse().ok()).unwrap_or(0);
            }
            continue;
        }
        let (tag, rest) = rec.split_at(1);
        let change = match tag {
            "1" => {
                let f: Vec<&str> = rest[1..].splitn(8, ' ').collect();
                (f.len() == 8).then(|| FileChange {
                    path: f[7].into(), orig_path: None, kind: kind_of(f[0]), add: None, del: None,
                })
            }
            "2" => {
                let f: Vec<&str> = rest[1..].splitn(9, ' ').collect();
                let orig = it.next().map(str::to_string);
                (f.len() == 9).then(|| FileChange {
                    path: f[8].into(), orig_path: orig, kind: "R".into(), add: None, del: None,
                })
            }
            "u" => {
                let f: Vec<&str> = rest[1..].splitn(10, ' ').collect();
                (f.len() == 10).then(|| FileChange {
                    path: f[9].into(), orig_path: None, kind: "U".into(), add: None, del: None,
                })
            }
            "?" => Some(FileChange {
                path: rest[1..].into(), orig_path: None, kind: "?".into(), add: None, del: None,
            }),
            _ => None,
        };
        st.files.extend(change);
    }

    if st.has_commits && !st.files.is_empty() {
        if let Ok(ns) = read(path, &["diff", "--numstat", "-z", "HEAD"]).await {
            let mut stats: HashMap<String, (i64, i64)> = HashMap::new();
            let mut it = ns.split('\0');
            while let Some(rec) = it.next() {
                let f: Vec<&str> = rec.splitn(3, '\t').collect();
                if f.len() < 3 {
                    continue;
                }
                let nums = (f[0].parse().unwrap_or(0), f[1].parse().unwrap_or(0));
                let name = if f[2].is_empty() {
                    it.next();
                    it.next().unwrap_or("").to_string()
                } else {
                    f[2].to_string()
                };
                stats.insert(name, nums);
            }
            for fc in &mut st.files {
                if let Some((a, d)) = stats.get(&fc.path) {
                    fc.add = Some(*a);
                    fc.del = Some(*d);
                }
            }
        }
    }
    Ok(st)
}

pub async fn summary(path: &str) -> Summary {
    let Ok(st) = status(path).await else {
        return Summary::default();
    };
    let mut s = Summary {
        has_git: true,
        branch: st.branch,
        dirty_count: st.files.len() as i64,
        ..Default::default()
    };
    if st.has_commits {
        if let Ok(out) = read(path, &["log", "-1", "--format=%ct%x1f%s"]).await {
            let mut p = out.trim().splitn(2, '\x1f');
            s.last_commit_at = p.next().and_then(|t| t.parse().ok());
            s.last_commit_msg = p.next().map(str::to_string);
        }
    }
    s
}

pub async fn log(path: &str, limit: i64) -> Result<Vec<Commit>> {
    let n = format!("-n{}", limit.clamp(1, 500));
    let out = match read(path, &["log", &n, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1e"]).await {
        Ok(o) => o,
        Err(_) => return Ok(vec![]), // repo sin commits
    };
    Ok(out
        .split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim().split('\x1f').collect();
            (f.len() == 5).then(|| Commit {
                hash: f[0].into(),
                short: f[1].into(),
                subject: f[2].into(),
                author: f[3].into(),
                at: f[4].parse().unwrap_or(0),
            })
        })
        .collect())
}

/// Diff de los archivos indicados contra HEAD (o todo si la lista está vacía), truncado.
pub async fn diff(path: &str, files: &[String], max: usize) -> Result<String> {
    let st = status(path).await?;
    let wanted = |p: &str| files.is_empty() || files.iter().any(|f| f == p);
    let mut out = String::new();
    if st.has_commits {
        let mut c = cmd(path, true);
        c.args(["diff", "HEAD", "--"]);
        if files.is_empty() {
            c.arg(".");
        } else {
            c.args(files);
        }
        out = run(c).await.unwrap_or_default();
    }
    for f in st.files.iter().filter(|f| (f.kind == "?" || !st.has_commits) && wanted(&f.path)) {
        out.push_str(&format!("\nArchivo nuevo: {}\n", f.path));
        if let Ok(text) = tokio::fs::read_to_string(std::path::Path::new(path).join(&f.path)).await {
            out.extend(text.chars().take(4000));
            out.push('\n');
        }
    }
    if out.len() > max {
        let mut cut = max;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str("\n… (diff truncado)");
    }
    Ok(out)
}

pub async fn commit(path: &str, files: &[String], message: &str, push_after: bool) -> Result<String> {
    if message.trim().is_empty() {
        bail!("el mensaje de commit está vacío");
    }
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    let mut add = cmd(path, false);
    add.args(["add", "-A", "--"]).args(files);
    run(add).await?;
    let mut c = cmd(path, false);
    c.args(["commit", "-m", message, "--"]).args(files);
    let mut out = run(c).await?;
    if push_after {
        out.push_str(&push(path).await?);
    }
    Ok(out)
}

pub async fn push(path: &str) -> Result<String> {
    match write(path, &["push"]).await {
        Ok(o) => Ok(o),
        Err(e) if e.to_string().contains("no upstream") => {
            write(path, &["push", "-u", "origin", "HEAD"]).await
        }
        Err(e) => Err(e),
    }
}

pub async fn pull(path: &str) -> Result<String> {
    write(path, &["pull", "--ff-only"]).await
}

pub async fn init(path: &str) -> Result<String> {
    write(path, &["init"]).await
}

/// Clona un repositorio. Solo transportes conocidos: `ext::` y similares pueden ejecutar comandos.
pub async fn clone(url: &str, dest: &str) -> Result<String> {
    let ok = ["https://", "http://", "ssh://", "git://", "file://", "/"].iter().any(|p| url.starts_with(p))
        || (url.contains('@') && url.contains(':') && !url.starts_with('-') && !url.contains("::"));
    if !ok || url.chars().any(char::is_whitespace) {
        bail!("URL de repositorio no admitida");
    }
    let mut c = Command::new("git");
    c.args(["-c", "protocol.ext.allow=never", "clone", "--", url, dest]);
    c.env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C").stdin(Stdio::null());
    let out = c.output().await.map_err(|e| anyhow!("no se pudo ejecutar git: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let line = err
            .lines()
            .find(|l| l.starts_with("fatal:") || l.starts_with("ERROR:"))
            .or_else(|| err.lines().rev().find(|l| !l.trim().is_empty()))
            .unwrap_or("git clone falló");
        bail!("{}", line.trim());
    }
    Ok(String::from_utf8_lossy(&out.stderr).into_owned())
}

pub async fn branches(path: &str) -> Result<Vec<String>> {
    let out = read(path, &["branch", "--format=%(refname:short)"]).await?;
    Ok(out.lines().map(str::to_string).filter(|l| !l.is_empty() && !l.starts_with('(')).collect())
}

pub async fn switch(path: &str, branch: &str) -> Result<String> {
    if branch.starts_with('-') {
        bail!("nombre de rama inválido");
    }
    write(path, &["switch", branch]).await
}

/// Descarta cambios de los archivos indicados. Destructivo: el host debe confirmar antes.
pub async fn discard(path: &str, files: &[String]) -> Result<()> {
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    let st = status(path).await?;
    let mut tracked = Vec::new();
    let mut untracked = Vec::new();
    let mut added = Vec::new();
    for f in st.files.iter().filter(|f| files.contains(&f.path)) {
        match f.kind.as_str() {
            "?" => untracked.push(f.path.clone()),
            "A" => added.push(f.path.clone()),
            _ if !st.has_commits => added.push(f.path.clone()),
            "R" => {
                added.push(f.path.clone());
                tracked.extend(f.orig_path.clone());
            }
            _ => tracked.push(f.path.clone()),
        }
    }
    if !added.is_empty() {
        let mut c = cmd(path, false);
        c.args(["rm", "-f", "-q", "--cached", "--"]).args(&added);
        run(c).await?;
        untracked.extend(added);
    }
    if !tracked.is_empty() {
        let mut c = cmd(path, false);
        c.args(["restore", "--source=HEAD", "--staged", "--worktree", "--"]).args(&tracked);
        run(c).await?;
    }
    if !untracked.is_empty() {
        let mut c = cmd(path, false);
        c.args(["clean", "-f", "-q", "--"]).args(&untracked);
        run(c).await?;
    }
    Ok(())
}
