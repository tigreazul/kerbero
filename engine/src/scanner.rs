//! Descubre proyectos bajo las carpetas raíz. Solo lectura sobre el disco.

use crate::{db, git, Ctx};
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

const MAX_DEPTH: usize = 4;
const SKIP: &[&str] = &[
    "node_modules", "vendor", "target", "dist", "build", "out", "venv", "__pycache__", "Pods",
];
const MARKERS: &[&str] = &[
    ".git", "package.json", "pom.xml", "build.gradle", "build.gradle.kts", "Cargo.toml",
    "composer.json", "pyproject.toml", "requirements.txt", "go.mod", "angular.json", "Gemfile",
    "manage.py", "pubspec.yaml",
];

#[derive(Clone)]
pub struct Found {
    pub path: String,
    pub name: String,
    pub group: String,
    pub rel_path: String,
    pub tech: String,
    pub description: Option<String>,
    pub has_git: bool,
    pub modified_at: i64,
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn child_dirs(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .filter(|p| {
            let n = name_of(p);
            !n.starts_with('.') && !SKIP.contains(&n.as_str())
        })
        .collect();
    v.sort();
    v
}

fn has_ext(dir: &Path, exts: &[&str]) -> bool {
    fs::read_dir(dir).into_iter().flatten().flatten().any(|e| {
        e.path().extension().and_then(|x| x.to_str()).map(|x| exts.contains(&x)).unwrap_or(false)
    })
}

fn is_project(dir: &Path) -> bool {
    MARKERS.iter().any(|m| dir.join(m).exists()) || has_ext(dir, &["sln", "csproj"])
}

/// Repos git anidados dentro de un proyecto (microservicios, microfrontends): también son proyectos.
fn nested_repos(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth >= 2 {
        return;
    }
    for c in child_dirs(dir) {
        if c.join(".git").exists() {
            out.push(c);
        } else {
            nested_repos(&c, depth + 1, out);
        }
    }
}

fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) -> bool {
    if is_project(dir) {
        out.push(dir.to_path_buf());
        nested_repos(dir, 0, out);
        return true;
    }
    if depth >= MAX_DEPTH {
        return false;
    }
    let mut any = false;
    for c in child_dirs(dir) {
        any |= walk(&c, depth + 1, out);
    }
    any
}

fn mtime(p: &Path) -> i64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(p).ok()?).ok()
}

fn file_contains(p: &Path, needle: &str) -> bool {
    fs::read_to_string(p).map(|s| s.contains(needle)).unwrap_or(false)
}

fn detect_tech(dir: &Path) -> String {
    let has = |f: &str| dir.join(f).exists();
    if has("artisan") && has("composer.json") {
        return "Laravel".into();
    }
    if has("angular.json") {
        return "Angular".into();
    }
    if has("package.json") {
        let pkg = read_json(&dir.join("package.json")).unwrap_or(Value::Null);
        let dep = |n: &str| pkg["dependencies"].get(n).is_some() || pkg["devDependencies"].get(n).is_some();
        let t = if dep("@angular/core") {
            "Angular"
        } else if dep("electron") {
            "Electron"
        } else if dep("next") {
            "Next.js"
        } else if dep("@nestjs/core") {
            "NestJS"
        } else if dep("react") {
            "React"
        } else if dep("vue") {
            "Vue"
        } else if dep("svelte") {
            "Svelte"
        } else if has("composer.json") && file_contains(&dir.join("composer.json"), "laravel/framework") {
            "Laravel"
        } else {
            "Node.js"
        };
        return t.into();
    }
    if has("pom.xml") || has("build.gradle") || has("build.gradle.kts") {
        let spring = ["pom.xml", "build.gradle", "build.gradle.kts"]
            .iter()
            .any(|f| file_contains(&dir.join(f), "spring"));
        return if spring { "Java/Spring Boot" } else { "Java" }.into();
    }
    if has("composer.json") {
        let laravel = file_contains(&dir.join("composer.json"), "laravel/framework");
        return if laravel { "Laravel" } else { "PHP" }.into();
    }
    if has("Cargo.toml") {
        return "Rust".into();
    }
    if has("go.mod") {
        return "Go".into();
    }
    if has("pyproject.toml") || has("requirements.txt") || has("manage.py") {
        return "Python".into();
    }
    if has("pubspec.yaml") {
        return "Flutter".into();
    }
    if has("Gemfile") {
        return "Ruby".into();
    }
    if has_ext(dir, &["sln", "csproj"]) {
        return ".NET".into();
    }
    let visible = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .count();
    if visible == 0 {
        "Vacío".into()
    } else if has(".git") {
        // Repo sin marcador en la raíz: se infiere de sus subcarpetas (monorepo).
        let mut techs: Vec<String> = child_dirs(dir)
            .iter()
            .filter(|c| is_project(c))
            .map(|c| detect_tech(c))
            .filter(|t| t != "Desconocido")
            .collect();
        techs.dedup();
        match techs.len() {
            0 => "Desconocido".into(),
            1 => techs.remove(0),
            _ => "Monorepo".into(),
        }
    } else {
        "Documentos".into()
    }
}

pub fn find_readme(dir: &Path) -> Option<String> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.is_file() && name_of(p).to_lowercase().starts_with("readme"))
        .map(|p| p.to_string_lossy().into_owned())
}

/// Quita marcado Markdown simple: enlaces, énfasis y código en línea.
fn clean_md(line: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' | '`' | '_' if chars[i] != '_' || i == 0 || !chars[i - 1].is_alphanumeric() => {}
            '[' => {
                if let Some(close) = chars[i..].iter().position(|&c| c == ']') {
                    let end = i + close;
                    if chars.get(end + 1) == Some(&'(') {
                        if let Some(paren) = chars[end..].iter().position(|&c| c == ')') {
                            out.extend(&chars[i + 1..end]);
                            i = end + paren + 1;
                            continue;
                        }
                    }
                }
                out.push('[');
            }
            c => out.push(c),
        }
        i += 1;
    }
    out.trim().to_string()
}

fn describe(dir: &Path) -> Option<String> {
    if let Some(readme) = find_readme(dir) {
        if let Ok(text) = fs::read_to_string(&readme) {
            let mut para = String::new();
            let mut in_code = false;
            for raw in text.lines().take(120) {
                let l = raw.trim();
                if l.starts_with("```") {
                    in_code = !in_code;
                    continue;
                }
                let skip = in_code
                    || l.starts_with('#')
                    || l.starts_with('<')
                    || l.starts_with("![")
                    || l.starts_with("[![")
                    || l.starts_with("---")
                    || l.starts_with("===")
                    || l.starts_with('|');
                if l.is_empty() || skip {
                    if !para.is_empty() {
                        break;
                    }
                    continue;
                }
                if !para.is_empty() {
                    para.push(' ');
                }
                para.push_str(l.trim_start_matches(['>', '-', ' ']));
            }
            let clean = clean_md(&para);
            if clean.chars().count() >= 12 {
                return Some(clean.chars().take(320).collect());
            }
        }
    }
    read_json(&dir.join("package.json"))
        .and_then(|p| p["description"].as_str().map(str::to_string))
        .filter(|d| !d.trim().is_empty())
}

fn inspect(dir: &Path, group: &str, base: &Path) -> Found {
    let rel = dir
        .strip_prefix(base)
        .ok()
        .and_then(|r| r.parent())
        .map(|r| r.to_string_lossy().into_owned())
        .unwrap_or_default();
    Found {
        path: dir.to_string_lossy().into_owned(),
        name: name_of(dir),
        group: group.to_string(),
        rel_path: rel,
        tech: detect_tech(dir),
        description: describe(dir),
        has_git: dir.join(".git").exists(),
        modified_at: mtime(dir),
    }
}

/// Raíz → grupos (primer nivel) → proyectos (carpetas con marcador, o carpetas sueltas).
fn scan_root(root: &Path) -> Vec<Found> {
    let mut found = Vec::new();
    for g in child_dirs(root) {
        let group = name_of(&g);
        if is_project(&g) {
            let mut dirs = vec![g.clone()];
            nested_repos(&g, 0, &mut dirs);
            found.extend(dirs.iter().map(|d| inspect(d, &group, &g)));
            continue;
        }
        for c in child_dirs(&g) {
            let mut dirs = Vec::new();
            if !walk(&c, 1, &mut dirs) {
                dirs.push(c.clone());
            }
            found.extend(dirs.iter().map(|d| inspect(d, &group, &g)));
        }
    }
    found
}

async fn store(ctx: &Arc<Ctx>, root_id: Option<i64>, found: Vec<Found>, group_custom: bool) -> Result<Vec<i64>> {
    let sem = Arc::new(tokio::sync::Semaphore::new(8));
    let mut set = tokio::task::JoinSet::new();
    for f in found {
        let sem = sem.clone();
        set.spawn(async move {
            let _permit = sem.acquire_owned().await;
            let s = if f.has_git { git::summary(&f.path).await } else { git::Summary::default() };
            (f, s)
        });
    }
    let mut ids = Vec::new();
    while let Some(res) = set.join_next().await {
        let (f, s) = res?;
        db::ensure_group(&ctx.pool, &f.group).await?;
        ids.push(db::upsert(&ctx.pool, root_id, &f, &s, group_custom).await?);
    }
    Ok(ids)
}

pub async fn scan_all(ctx: &Arc<Ctx>) -> Result<Value> {
    let mut total = 0usize;
    let mut offline = Vec::new();
    for root in db::roots(&ctx.pool).await? {
        let path = PathBuf::from(&root.path);
        // Volumen desmontado: se conservan los registros tal cual.
        if !path.is_dir() {
            offline.push(root.path.clone());
            continue;
        }
        ctx.emit("scan.progress", json!({ "root": root.path }));
        let found = tokio::task::spawn_blocking(move || scan_root(&path)).await?;
        let seen: HashSet<String> = found.iter().map(|f| f.path.clone()).collect();
        total += store(ctx, Some(root.id), found, false).await?.len();
        for (id, p) in db::paths_for_root(&ctx.pool, root.id).await? {
            if !seen.contains(&p) {
                db::set_missing(&ctx.pool, id, !Path::new(&p).is_dir()).await?;
            }
        }
    }
    Ok(json!({ "scanned": total, "offline": offline }))
}

pub async fn add_single(ctx: &Arc<Ctx>, path: &str, group: &str) -> Result<i64> {
    let dir = PathBuf::from(path);
    if !dir.is_dir() {
        bail!("no es una carpeta: {path}");
    }
    if group.is_empty() {
        bail!("indica un grupo");
    }
    let g = group.to_string();
    let base = dir.clone();
    let found = tokio::task::spawn_blocking(move || inspect(&dir, &g, &base)).await?;
    let ids = store(ctx, None, vec![found], true).await?;
    db::update_project(&ctx.pool, ids[0], &json!({ "hidden": false })).await?;
    Ok(ids[0])
}

/// Carpeta destino `parent/name` para un proyecto nuevo o clonado. No debe existir todavía.
pub fn new_dest(parent: &str, name: &str) -> Result<PathBuf> {
    let name = name.trim();
    let bad = name.is_empty()
        || name == ".."
        || name.starts_with(['.', '-'])
        || name.chars().any(|c| c == '/' || c == '\\' || c == ':' || c.is_control());
    if bad {
        bail!("nombre de carpeta inválido: '{name}'");
    }
    let parent = Path::new(parent.trim());
    if !parent.is_absolute() {
        bail!("la carpeta destino debe ser una ruta absoluta");
    }
    let dest = parent.join(name);
    if dest.exists() {
        bail!("ya existe: {}", dest.display());
    }
    Ok(dest)
}

/// Dónde sugerir crear proyectos de un grupo: su carpeta bajo alguna raíz.
pub async fn suggest_dir(ctx: &Arc<Ctx>, group: &str) -> Result<Option<String>> {
    let roots = db::roots(&ctx.pool).await?;
    let valid = !group.is_empty() && !group.contains('/') && !group.starts_with('.');
    let existing = roots.iter().map(|r| Path::new(&r.path).join(group)).find(|p| valid && p.is_dir());
    let fallback = roots.iter().find(|r| Path::new(&r.path).is_dir()).map(|r| {
        if valid { Path::new(&r.path).join(group) } else { PathBuf::from(&r.path) }
    });
    Ok(existing.or(fallback).map(|p| p.to_string_lossy().into_owned()))
}
