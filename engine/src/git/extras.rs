//! Funciones de repo de la Fase 9: submódulos, imágenes para comparar, patches e historia
//! superficial (shallow).

use super::{lock, read, runner, status, write};
use anyhow::{anyhow, bail, Result};
use base64::Engine as _;
use runner::Kind;
use serde::Serialize;
use std::path::Path;

fn check_rev(rev: &str) -> Result<()> {
    if rev.is_empty() || rev.starts_with('-') || rev.contains("..") || rev.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("revisión inválida: {rev}");
    }
    Ok(())
}

fn check_path(p: &str) -> Result<()> {
    if p.is_empty() || p.starts_with('/') || p.split('/').any(|c| c == "..") || p.chars().any(|c| c.is_control()) {
        bail!("ruta inválida: {p}");
    }
    Ok(())
}

// ── Submódulos ──────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Submodule {
    pub name: String,
    pub path: String,
    pub url: Option<String>,
    pub branch: Option<String>,
    /// Commit que registra el repo padre (índice).
    pub recorded: Option<String>,
    /// Commit que tiene sacado el submódulo (si está inicializado).
    pub checked_out: Option<String>,
    /// ok | modified (el sacado difiere del registrado) | uninit | conflict
    pub state: String,
    /// El submódulo tiene cambios sin commitear.
    pub dirty: bool,
    /// El commit sacado no está en ninguna rama remota del submódulo: si el padre lo
    /// registra y se publica, otros no podrán obtenerlo.
    pub unpushed: bool,
}

/// `git submodule status`: «[ +-U]sha ruta (describe)».
pub fn parse_status_line(l: &str) -> Option<(char, String, String)> {
    let flag = l.chars().next()?;
    let rest = l.get(1..)?.trim_start();
    let mut it = rest.splitn(2, ' ');
    let sha = it.next()?.to_string();
    let rest = it.next()?;
    // La ruta termina antes de « (describe)», que git solo agrega si el submódulo está sacado.
    let path = match rest.rfind(" (") {
        Some(i) if rest.ends_with(')') && flag != '-' && flag != 'U' => &rest[..i],
        _ => rest,
    };
    Some((flag, sha, path.to_string()))
}

pub async fn submodules(path: &str) -> Result<Vec<Submodule>> {
    if !Path::new(path).join(".gitmodules").exists() {
        return Ok(vec![]);
    }
    // -z: registros «clave\nvalor\0» (los nombres pueden tener espacios).
    let cfg = read(path, &["config", "-z", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.(path|url|branch)$"]).await.unwrap_or_default();
    // name → (path, url, branch)
    let mut info: Vec<(String, Option<String>, Option<String>, Option<String>)> = Vec::new();
    for l in cfg.split('\0').filter(|r| !r.is_empty()) {
        let Some((k, v)) = l.split_once('\n') else { continue };
        let Some(k) = k.strip_prefix("submodule.") else { continue };
        let Some((name, field)) = k.rsplit_once('.') else { continue };
        let i = match info.iter().position(|x| x.0 == name) {
            Some(i) => i,
            None => {
                info.push((name.to_string(), None, None, None));
                info.len() - 1
            }
        };
        match field {
            "path" => info[i].1 = Some(v.to_string()),
            "url" => info[i].2 = Some(v.to_string()),
            "branch" => info[i].3 = Some(v.to_string()),
            _ => {}
        }
    }
    let st = read(path, &["submodule", "status"]).await.unwrap_or_default();
    let mut out = Vec::new();
    for l in st.lines() {
        let Some((flag, sha, sub)) = parse_status_line(l) else { continue };
        let meta = info.iter().find(|x| x.1.as_deref() == Some(sub.as_str()));
        let recorded = read(path, &["ls-files", "-s", "--", &format!(":(literal){sub}")])
            .await
            .ok()
            .and_then(|o| o.split_whitespace().nth(1).map(str::to_string));
        let full = Path::new(path).join(&sub);
        let inited = flag != '-' && full.join(".git").exists();
        let sub_path = full.to_string_lossy().into_owned();
        let (checked_out, dirty, unpushed) = if inited {
            let head = read(&sub_path, &["rev-parse", "HEAD"]).await.ok().map(|s| s.trim().to_string());
            let dirty = read(&sub_path, &["status", "--porcelain"]).await.map(|s| !s.trim().is_empty()).unwrap_or(false);
            let unpushed = match &head {
                Some(h) => read(&sub_path, &["branch", "-r", "--contains", h]).await.map(|s| s.trim().is_empty()).unwrap_or(false),
                None => false,
            };
            (head, dirty, unpushed)
        } else {
            (None, false, false)
        };
        let state = match flag {
            '-' => "uninit",
            '+' => "modified",
            'U' => "conflict",
            _ => "ok",
        };
        out.push(Submodule {
            name: meta.map(|m| m.0.clone()).unwrap_or_else(|| sub.clone()),
            path: sub,
            url: meta.and_then(|m| m.2.clone()),
            branch: meta.and_then(|m| m.3.clone()),
            recorded: recorded.or(Some(sha)),
            checked_out,
            state: state.into(),
            dirty,
            unpushed,
        });
    }
    Ok(out)
}

/// `submodule update` (con `--init`), opcionalmente recursivo y de rutas concretas.
pub async fn submodule_update(path: &str, paths: &[String], init: bool, recursive: bool, remote: bool) -> Result<String> {
    for p in paths {
        check_path(p)?;
    }
    let _g = lock(path).await;
    let mut args: Vec<String> = vec!["submodule".into(), "update".into(), "--progress".into()];
    if init {
        args.push("--init".into());
    }
    if recursive {
        args.push("--recursive".into());
    }
    if remote {
        args.push("--remote".into());
    }
    args.push("--".into());
    args.extend(paths.iter().cloned());
    Ok(runner::exec(Some(path), &args, Kind::Net).await?.stderr)
}

pub async fn submodule_sync(path: &str) -> Result<String> {
    let _g = lock(path).await;
    write(path, &["submodule", "sync", "--recursive"]).await
}

/// Commits que trae o quita un cambio de puntero de submódulo (para mostrar en el diff).
pub async fn submodule_log(path: &str, sub: &str, staged: bool) -> Result<String> {
    check_path(sub)?;
    let lit = format!(":(literal){sub}");
    let mut args = vec!["diff", "--submodule=log", "--no-color", "--no-ext-diff"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", lit.as_str()]);
    read(path, &args).await
}

// ── Imágenes para comparar ──────────────────────────────────────────────

const MAX_IMAGE: usize = 15 * 1024 * 1024;

fn mime(file: &str) -> Option<&'static str> {
    let ext = file.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        _ => return None,
    })
}

pub fn is_image(file: &str) -> bool {
    mime(file).is_some()
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImageSide {
    pub data_url: String,
    pub bytes: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImagePair {
    pub old: Option<ImageSide>,
    pub new: Option<ImageSide>,
    /// Algún lado superaba el tamaño máximo y no se cargó.
    pub too_big: bool,
    /// Algún lado es un puntero de Git LFS sin descargar.
    pub lfs: bool,
}

/// Lee una imagen del árbol de trabajo: solo archivos normales dentro del repo (sin seguir
/// enlaces simbólicos) y con tope de tamaño aunque el archivo mienta (dispositivos, FIFOs).
fn read_worktree(root: &str, file: &str) -> Option<Vec<u8>> {
    use std::io::Read;
    let full = Path::new(root).join(file);
    let md = std::fs::symlink_metadata(&full).ok()?;
    if !md.file_type().is_file() {
        return None;
    }
    let canon_root = std::fs::canonicalize(root).ok()?;
    let canon = std::fs::canonicalize(&full).ok()?;
    if !canon.starts_with(&canon_root) {
        return None;
    }
    let mut buf = Vec::new();
    std::fs::File::open(&canon).ok()?.take(MAX_IMAGE as u64 + 1).read_to_end(&mut buf).ok()?;
    Some(buf)
}

async fn blob(path: &str, spec: &str) -> Option<Vec<u8>> {
    // --filters: aplica smudge (LFS, eol) como al sacar el archivo.
    let out = tokio::process::Command::new(runner::git_program())
        .arg("-C")
        .arg(path)
        .args(["cat-file", "--filters", spec])
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn side(file: &str, bytes: Option<Vec<u8>>, too_big: &mut bool, lfs: &mut bool) -> Option<ImageSide> {
    let b = bytes?;
    // Puntero de Git LFS sin descargar: no es la imagen.
    if b.starts_with(b"version https://git-lfs.github.com/spec/") {
        *lfs = true;
        return None;
    }
    if b.len() > MAX_IMAGE {
        *too_big = true;
        return None;
    }
    let m = mime(file)?;
    Some(ImageSide { data_url: format!("data:{m};base64,{}", base64::engine::general_purpose::STANDARD.encode(&b)), bytes: b.len() })
}

/// Las dos versiones de una imagen. Sin revisiones: HEAD (o el índice) contra el árbol de
/// trabajo (o el índice con `staged`). Con `a`/`b`: esas revisiones; `old_file` para renombres.
pub async fn image_pair(path: &str, file: &str, old_file: Option<&str>, a: Option<&str>, b: Option<&str>, staged: bool) -> Result<ImagePair> {
    check_path(file)?;
    if let Some(o) = old_file {
        check_path(o)?;
    }
    if !is_image(file) {
        bail!("no es una imagen que se pueda mostrar");
    }
    for r in [a, b].into_iter().flatten() {
        check_rev(r)?;
    }
    let of = old_file.unwrap_or(file);
    let old = match (a, b) {
        (Some(a), _) => blob(path, &format!("{a}:{of}")).await,
        // Diff de un commit: su padre.
        (None, Some(b)) => blob(path, &format!("{b}^:{of}")).await,
        (None, None) if staged => blob(path, &format!("HEAD:{of}")).await,
        (None, None) => match blob(path, &format!(":{of}")).await {
            Some(x) => Some(x),
            None => blob(path, &format!("HEAD:{of}")).await,
        },
    };
    let new = match b {
        Some(b) => blob(path, &format!("{b}:{file}")).await,
        None if staged => blob(path, &format!(":{file}")).await,
        None => {
            let (root, f) = (path.to_string(), file.to_string());
            tokio::task::spawn_blocking(move || read_worktree(&root, &f)).await.ok().flatten()
        }
    };
    let (mut too_big, mut lfs) = (false, false);
    let old = side(file, old, &mut too_big, &mut lfs);
    let new = side(file, new, &mut too_big, &mut lfs);
    Ok(ImagePair { old, new, too_big, lfs })
}

// ── Patches ─────────────────────────────────────────────────────────────

/// Commits como patch de correo (`format-patch`), en orden de historia.
pub async fn format_patch(path: &str, revs: &[String]) -> Result<String> {
    if revs.is_empty() || revs.len() > 200 {
        bail!("elige entre 1 y 200 commits");
    }
    for r in revs {
        check_rev(r)?;
    }
    // Commits pedidos (resueltos) y sin merges: format-patch -1 de un merge exportaría otro.
    let mut want: Vec<String> = Vec::new();
    for r in revs {
        let line = read(path, &["rev-list", "--parents", "-n1", r]).await?;
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() > 2 {
            bail!("{} es un merge: no se puede exportar como patch", &f[0][..f[0].len().min(10)]);
        }
        if let Some(s) = f.first() {
            if !want.iter().any(|w| w == s) {
                want.push(s.to_string());
            }
        }
    }
    // Orden de la historia (topológico), no de fechas ni de selección.
    let mut walk: Vec<&str> = vec!["rev-list", "--topo-order", "--reverse"];
    walk.extend(want.iter().map(String::as_str));
    let base = read(path, &{
        let mut a = vec!["merge-base", "--octopus"];
        a.extend(want.iter().map(String::as_str));
        a
    })
    .await
    .ok()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());
    let excl: Vec<String> = match &base {
        Some(b) => read(path, &["rev-list", "--parents", "-n1", b]).await?.split_whitespace().skip(1).map(|p| format!("^{p}")).collect(),
        None => vec![],
    };
    walk.extend(excl.iter().map(String::as_str));
    let all = read(path, &walk).await?;
    let order: Vec<&str> = all.lines().map(str::trim).filter(|s| want.iter().any(|w| w == s)).collect();
    let mut out = String::new();
    for sha in order {
        out.push_str(&read(path, &["format-patch", "--stdout", "--no-color", "--binary", "-1", sha]).await?);
    }
    Ok(out)
}

/// Cambios sin commitear como patch (`--binary` para que también apliquen los binarios).
pub async fn diff_patch(path: &str, staged: bool, files: &[String]) -> Result<String> {
    let mut args: Vec<String> = vec!["diff".into(), "--binary".into(), "--no-color".into(), "--no-ext-diff".into()];
    if staged {
        args.push("--cached".into());
    }
    args.push("--".into());
    for f in files {
        check_path(f)?;
        args.push(format!(":(literal){f}"));
    }
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut out = read(path, &a).await?;
    // Sin preparar incluye también los archivos nuevos sin seguimiento (como «git add -N»).
    if !staged {
        let untracked = read(path, &["ls-files", "-z", "--others", "--exclude-standard"]).await.unwrap_or_default();
        for f in untracked.split('\0').filter(|f| !f.is_empty() && !f.ends_with('/')).take(500) {
            if !files.is_empty() && !files.iter().any(|x| x == f) {
                continue;
            }
            let o = tokio::process::Command::new(runner::git_program())
                .arg("-C")
                .arg(path)
                .args(["-c", "core.quotepath=off", "diff", "--binary", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", f])
                .stdin(std::process::Stdio::null())
                .output()
                .await?;
            // --no-index sale con 1 cuando hay diferencias.
            if o.status.code() == Some(1) {
                out.push_str(&String::from_utf8_lossy(&o.stdout));
            }
        }
    }
    if out.trim().is_empty() {
        bail!("no hay cambios para exportar");
    }
    Ok(out)
}

/// ¿Es un patch de correo (`format-patch`) o un diff simple?
pub fn is_mail_patch(patch: &str) -> bool {
    patch.lines().next().is_some_and(|l| l.starts_with("From ") && l.split_whitespace().nth(1).is_some_and(|s| s.len() >= 40 && s.chars().all(|c| c.is_ascii_hexdigit())))
}

/// Aplica un patch. `am`: crea los commits (patch de correo); si no, aplica al árbol (y al
/// índice con `index`). `check`: solo comprueba. Con conflictos, `am` queda en curso.
pub async fn apply_patch_text(path: &str, patch: &str, am: bool, index: bool, three_way: bool, check: bool) -> Result<String> {
    let patch = patch.strip_prefix('\u{feff}').unwrap_or(patch);
    if patch.trim().is_empty() {
        bail!("el patch está vacío");
    }
    if patch.len() > 20 * 1024 * 1024 {
        bail!("el patch es demasiado grande");
    }
    if am && !is_mail_patch(patch) {
        bail!("no es un patch de commits (format-patch): aplícalo como cambios");
    }
    let tmp = std::env::temp_dir().join(format!("kerbero-patch-{}-{}.patch", std::process::id(), crate::now_nanos()));
    std::fs::write(&tmp, patch)?;
    let t = tmp.to_string_lossy().into_owned();
    let res = async {
        let _g = lock(path).await;
        if am {
            if status(path).await?.op_state.is_some() {
                bail!("hay una operación en curso: termínala o abórtala primero");
            }
            if check {
                // `am` no tiene modo de prueba: exige árbol limpio y que el diff aplique en el índice.
                if status(path).await?.files.iter().any(|f| f.kind != "?") {
                    bail!("git am necesita el árbol sin cambios: commitea o guarda en un stash tus cambios antes");
                }
                let mut args = vec!["apply", "--check", "--cached"];
                if three_way {
                    args.push("--3way");
                }
                args.push(&t);
                return write(path, &args).await.map(|_| "El patch aplica sin conflictos".to_string());
            }
            let mut args = vec!["am", "--keep-cr"];
            if three_way {
                args.push("--3way");
            }
            args.push(&t);
            write(path, &args).await
        } else {
            let mut args = vec!["apply", "--recount"];
            if index {
                args.push("--index");
            }
            // --3way trabaja con el índice: solo junto con «también al índice».
            if three_way && index {
                args.push("--3way");
            }
            if check {
                args.push("--check");
            }
            args.push(&t);
            write(path, &args).await.map(|o| if check { "El patch aplica sin conflictos".into() } else { o })
        }
    }
    .await;
    let _ = std::fs::remove_file(&tmp);
    res
}

pub async fn read_patch_file(file: &str) -> Result<String> {
    let p = Path::new(file);
    if !p.is_absolute() {
        bail!("ruta inválida");
    }
    let meta = std::fs::metadata(p).map_err(|e| anyhow!("no se pudo leer el archivo: {e}"))?;
    if !meta.is_file() || meta.len() > 20 * 1024 * 1024 {
        bail!("el archivo no es un patch válido o es demasiado grande");
    }
    let t = String::from_utf8(std::fs::read(p)?).map_err(|_| anyhow!("el patch no es texto UTF-8"))?;
    Ok(t.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(t))
}

// ── Historia superficial ────────────────────────────────────────────────

pub async fn is_shallow(path: &str) -> bool {
    read(path, &["rev-parse", "--is-shallow-repository"]).await.map(|s| s.trim() == "true").unwrap_or(false)
}

/// Trae la historia completa de un clon superficial.
pub async fn unshallow(path: &str) -> Result<String> {
    if !is_shallow(path).await {
        bail!("el repositorio ya tiene la historia completa");
    }
    let _g = lock(path).await;
    Ok(runner::exec(Some(path), &["fetch", "--progress", "--unshallow"], Kind::Net).await?.stderr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_submodule_status() {
        assert_eq!(parse_status_line(" 1234abcd libs/a b (v1.0)"), Some((' ', "1234abcd".into(), "libs/a b".into())));
        assert_eq!(parse_status_line("-1234abcd vendor/x"), Some(('-', "1234abcd".into(), "vendor/x".into())));
        assert_eq!(parse_status_line("+1234abcd x (heads/main)").unwrap().0, '+');
    }

    #[test]
    fn detects_mail_patches() {
        assert!(is_mail_patch("From 0123456789abcdef0123456789abcdef01234567 Mon Sep 17 00:00:00 2001\nFrom: a"));
        assert!(!is_mail_patch("diff --git a/x b/x\n"));
        assert!(is_image("a/b.PNG") && is_image("x.svg") && !is_image("x.txt"));
    }
}
