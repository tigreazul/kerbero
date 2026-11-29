//! Preparar cambios y commitear: índice, opciones de commit, mensajes, hooks e ignorados.

use super::runner::{self, lock};
use super::{read, status, with_literal, with_paths, write};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;

fn check_paths(files: &[String]) -> Result<()> {
    if files.is_empty() {
        bail!("selecciona al menos un archivo");
    }
    if files.iter().any(|f| f.is_empty() || f.contains('\0')) {
        bail!("ruta inválida");
    }
    Ok(())
}

/// Prepara archivos (incluye nuevos y borrados).
pub async fn stage(path: &str, files: &[String]) -> Result<String> {
    check_paths(files)?;
    let _g = lock(path).await;
    write(path, &with_literal(&["add", "-A", "--"], files)).await
}

/// Descarta solo lo NO preparado: el archivo vuelve a su versión del índice y los nuevos sin
/// seguimiento se borran. Lo preparado se conserva. Destructivo: el host confirma antes.
pub async fn discard_worktree(path: &str, files: &[String]) -> Result<()> {
    check_paths(files)?;
    let _g = lock(path).await;
    let st = status(path).await?;
    let mut tracked = Vec::new();
    let mut untracked = Vec::new();
    for f in st.files.iter().filter(|f| files.contains(&f.path)) {
        match f.unstaged.as_deref() {
            Some("?") => untracked.push(f.path.clone()),
            Some("M") | Some("D") => tracked.push(f.path.clone()),
            _ => {}
        }
    }
    if !tracked.is_empty() {
        write(path, &with_literal(&["restore", "--worktree", "--"], &tracked)).await?;
    }
    if !untracked.is_empty() {
        write(path, &with_literal(&["clean", "-f", "-q", "--"], &untracked)).await?;
    }
    Ok(())
}

/// Quita archivos del índice sin tocar el árbol de trabajo.
pub async fn unstage(path: &str, files: &[String]) -> Result<String> {
    check_paths(files)?;
    let _g = lock(path).await;
    let st = status(path).await?;
    // Quitar del índice un archivo en conflicto borra el estado de conflicto y deja los
    // marcadores como un cambio normal que luego se podría commitear.
    if let Some(f) = st.files.iter().find(|f| f.kind == "U" && files.contains(&f.path)) {
        bail!("{} está en conflicto: resuélvelo (o aborta la operación) en lugar de quitarlo de preparados", f.path);
    }
    if st.has_commits {
        write(path, &with_literal(&["restore", "--staged", "--"], files)).await
    } else {
        // Sin commits no hay HEAD al que volver: se sacan del índice (-f: solo toca el índice).
        write(path, &with_literal(&["rm", "-r", "-q", "-f", "--cached", "--"], files)).await
    }
}

#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct CommitOpts {
    /// Reescribe el último commit (con lo preparado y/o un mensaje nuevo).
    pub amend: bool,
    /// Prepara todo lo pendiente antes de commitear (modo simple).
    pub all: bool,
    /// Salta los hooks pre-commit y commit-msg.
    pub no_verify: bool,
    pub signoff: bool,
    /// Some(true) fuerza firma, Some(false) la desactiva, None usa la configuración.
    pub sign: Option<bool>,
    /// Trailers del tipo `Co-authored-by: Nombre <email>`.
    pub trailers: Vec<String>,
}

/// Nombres que delatan a un asistente de IA en un trailer de co-autoría.
const AI_MARKERS: &[&str] = &[
    "claude", "anthropic", "copilot", "openai", "chatgpt", "codex", "gemini", "cursor", "aider", "devin", "kerbero",
];

/// Regla de Kerbero: ningún commit lleva co-autoría de una IA. Quita las líneas
/// `Co-authored-by:` que nombran a un asistente y las firmas «Generated with …» que agregan
/// las CLIs de agentes. Lo demás del mensaje queda igual.
pub fn strip_ai_coauthors(message: &str) -> String {
    let is_ai = |l: &str| {
        let low = l.trim().to_lowercase();
        let tagged = low.starts_with("co-authored-by:") || low.starts_with("co-author:");
        let generated = (low.contains("generated with") || low.contains("generado con")) && AI_MARKERS.iter().any(|m| low.contains(m));
        (tagged && AI_MARKERS.iter().any(|m| low.contains(m))) || generated
    };
    let kept: Vec<&str> = message.lines().filter(|l| !is_ai(l)).collect();
    // Sin las líneas quitadas pueden quedar líneas en blanco colgando al final.
    kept.join("\n").trim_end().to_string()
}

fn valid_trailer(t: &str) -> bool {
    let Some((k, v)) = t.split_once(':') else { return false };
    !k.is_empty()
        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        && !v.trim().is_empty()
        && !t.contains(['\n', '\r'])
}

/// Commit de lo que hay en el índice (o de todo, con `all`).
pub async fn commit(path: &str, message: &str, o: &CommitOpts) -> Result<String> {
    let clean = strip_ai_coauthors(message);
    let msg = clean.trim();
    if msg.is_empty() && !o.amend {
        bail!("el mensaje de commit está vacío");
    }
    if let Some(t) = o.trailers.iter().find(|t| !valid_trailer(t)) {
        bail!("trailer inválido: {t}");
    }
    let _g = lock(path).await;
    if o.all {
        // `add -A` marcaría como resueltos los conflictos con los marcadores dentro.
        let st = status(path).await?;
        if st.op_state.is_some() || st.files.iter().any(|f| f.kind == "U") {
            bail!("hay un merge o rebase en curso: prepara a mano lo resuelto y usa Continuar");
        }
        write(path, &["add", "-A"]).await?;
    }
    let mut args: Vec<String> = vec!["commit".into()];
    if msg.is_empty() {
        args.push("--no-edit".into());
    } else {
        args.extend(["-m".into(), msg.into()]);
    }
    if o.amend {
        args.push("--amend".into());
    }
    if o.no_verify {
        args.push("--no-verify".into());
    }
    if o.signoff {
        args.push("--signoff".into());
    }
    match o.sign {
        Some(true) => args.push("--gpg-sign".into()),
        Some(false) => args.push("--no-gpg-sign".into()),
        None => {}
    }
    for t in o.trailers.iter().filter(|t| strip_ai_coauthors(t).trim().len() == t.trim().len()) {
        args.extend(["--trailer".into(), t.trim().into()]);
    }
    write(path, &args).await
}

/// Mensaje completo del último commit (para precargar el amend).
pub async fn last_message(path: &str) -> Result<String> {
    Ok(read(path, &["log", "-1", "--format=%B"]).await.map(|s| s.trim_end().to_string()).unwrap_or_default())
}

/// Asuntos recientes sin repetir (para reutilizar).
pub async fn recent_messages(path: &str) -> Vec<String> {
    let out = read(path, &["log", "-n", "40", "--format=%s"]).await.unwrap_or_default();
    let mut seen = Vec::new();
    for l in out.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if !seen.iter().any(|s: &String| s == l) {
            seen.push(l.to_string());
        }
        if seen.len() == 12 {
            break;
        }
    }
    seen
}

/// Plantilla `commit.template` del repo o global, sin las líneas de comentario.
pub async fn commit_template(path: &str) -> Option<String> {
    let file = read(path, &["config", "--path", "--get", "commit.template"]).await.ok()?;
    let file = file.trim();
    let full = if Path::new(file).is_absolute() { file.into() } else { Path::new(path).join(file) };
    let text = std::fs::read_to_string(full).ok()?;
    let body: Vec<&str> = text.lines().filter(|l| !l.starts_with('#')).collect();
    let t = body.join("\n").trim().to_string();
    (!t.is_empty()).then_some(t)
}

/// Hooks activos del repo (respeta core.hooksPath, p. ej. husky).
pub async fn hooks(path: &str) -> Vec<String> {
    let Ok(dir) = read(path, &["rev-parse", "--git-path", "hooks"]).await else { return vec![] };
    let dir = Path::new(path).join(dir.trim());
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut list: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| {
            use std::os::unix::fs::PermissionsExt;
            e.metadata().map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
        })
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.ends_with(".sample") && !n.starts_with('.'))
        .collect();
    list.sort();
    list
}

// ── Ignorados ──────────────────────────────────────────────────────────

/// Agrega un patrón al .gitignore de la raíz; con `untrack`, deja de seguir lo que ya
/// estaba en el repo (sin borrarlo del disco).
pub async fn ignore(path: &str, pattern: &str, untrack: bool) -> Result<String> {
    // Sin recortar el final: un espacio escapado (`\ `) es parte del patrón.
    let pattern = pattern.trim_start();
    if pattern.trim().is_empty() || pattern.contains(['\n', '\r', '\0']) || pattern.starts_with('!') || pattern.trim() == "/" {
        bail!("patrón inválido");
    }
    let _g = lock(path).await;
    let file = Path::new(path).join(".gitignore");
    // Un .gitignore que es un symlink (lo puede traer un repo clonado) haría escribir fuera.
    match std::fs::symlink_metadata(&file) {
        Ok(m) if !m.file_type().is_file() => bail!(".gitignore no es un archivo normal (¿un enlace simbólico?): no se modifica"),
        _ => {}
    }
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    if !current.lines().any(|l| l.trim() == pattern) {
        let mut text = current;
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(pattern);
        text.push('\n');
        std::fs::write(&file, text).map_err(|e| anyhow!("no se pudo escribir .gitignore: {e}"))?;
    }
    if untrack {
        // Solo lo versionado que coincide con ESTE patrón (misma semántica que .gitignore),
        // y luego por ruta literal.
        let out = read(path, &["ls-files", "-z", "--cached", "--ignored", &format!("--exclude={pattern}")]).await?;
        let tracked: Vec<String> = out.split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect();
        if !tracked.is_empty() {
            write(path, &with_literal(&["rm", "-q", "--cached", "--"], &tracked)).await?;
        }
    }
    Ok(String::new())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ignored {
    pub path: String,
    /// `archivo:línea:patrón` que lo ignora.
    pub rule: Option<String>,
}

/// Archivos y carpetas ignorados (carpetas sin expandir), como mucho 300.
pub async fn ignored(path: &str) -> Result<Vec<Ignored>> {
    let out = read(path, &["status", "--porcelain=v2", "-z", "--ignored", "--untracked-files=normal"]).await?;
    let list: Vec<String> = out
        .split('\0')
        .filter_map(|r| r.strip_prefix("! "))
        .take(300)
        .map(str::to_string)
        .collect();
    let mut rules = std::collections::HashMap::new();
    if !list.is_empty() {
        // check-ignore sale con 1 si alguno no coincide; aun así imprime los que sí.
        let out = runner::exec(Some(path), &with_paths(&["check-ignore", "-v", "--no-index", "--"], &list), runner::Kind::Read)
            .await
            .map(|o| o.stdout)
            .unwrap_or_default();
        // fuente:línea:patrón<TAB>ruta  (-z solo existe con --stdin)
        for line in out.lines() {
            if let Some((rule, p)) = line.rsplit_once('\t') {
                rules.insert(unquote(p), rule.to_string());
            }
        }
    }
    Ok(list.into_iter().map(|p| Ignored { rule: rules.remove(&p), path: p }).collect())
}

/// Deshace el entrecomillado estilo C que git aplica a rutas con comillas, \\, tabs, etc.
fn unquote(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|x| x.strip_suffix('"')) else { return s.to_string() };
    let mut bytes = Vec::new();
    let mut it = inner.bytes().peekable();
    while let Some(b) = it.next() {
        if b != b'\\' {
            bytes.push(b);
            continue;
        }
        match it.next() {
            Some(b'n') => bytes.push(b'\n'),
            Some(b't') => bytes.push(b'\t'),
            Some(b'a') => bytes.push(7),
            Some(b'b') => bytes.push(8),
            Some(b'f') => bytes.push(12),
            Some(b'v') => bytes.push(11),
            Some(b'r') => bytes.push(b'\r'),
            Some(d @ b'0'..=b'7') => {
                let mut v = (d - b'0') as u32;
                for _ in 0..2 {
                    if let Some(&n @ b'0'..=b'7') = it.peek() {
                        v = v * 8 + (n - b'0') as u32;
                        it.next();
                    }
                }
                bytes.push(v as u8);
            }
            Some(o) => bytes.push(o),
            None => {}
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unquotes_git_paths() {
        assert_eq!(unquote(r#""c \"q\".log""#), "c \"q\".log");
        assert_eq!(unquote(r#""a\tb""#), "a\tb");
        assert_eq!(unquote(r#""\303\261.txt""#), "ñ.txt");
        assert_eq!(unquote("simple.txt"), "simple.txt");
    }

    #[test]
    fn sin_coautor_ia() {
        let m = "feat: algo\n\nCuerpo.\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Ana <ana@x.com>\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n";
        assert_eq!(strip_ai_coauthors(m), "feat: algo\n\nCuerpo.\n\nCo-authored-by: Ana <ana@x.com>");
        assert_eq!(strip_ai_coauthors("fix: x\n\nCo-authored-by: GitHub Copilot <c@github.com>"), "fix: x");
        assert_eq!(strip_ai_coauthors("docs: claude.md actualizado"), "docs: claude.md actualizado");
    }

    #[test]
    fn trailers() {
        assert!(valid_trailer("Co-authored-by: Claude <noreply@anthropic.com>"));
        assert!(!valid_trailer("Co authored: x"));
        assert!(!valid_trailer("X: a\nY: b"));
        assert!(!valid_trailer("sin dos puntos"));
    }
}
