//! Remotos, URLs web del hosting, publicación con gh/glab e identidad de autor.

use super::runner::{self, Kind, Opts};
use super::{read, write};
use anyhow::{bail, Result};
use serde::Serialize;

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub name: String,
    pub fetch_url: String,
    pub push_url: String,
}

/// Nombres de remoto razonables: sin espacios, sin `-` inicial y válidos como ref.
pub fn valid_remote_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '.'])
        && !name.ends_with(['.', '/'])
        && !name.contains("..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
}

/// Solo transportes conocidos: `ext::` y similares pueden ejecutar comandos.
pub fn valid_url(url: &str) -> bool {
    let ok = ["https://", "http://", "ssh://", "git://", "file://", "/"].iter().any(|p| url.starts_with(p))
        || (url.contains('@') && url.contains(':') && !url.starts_with('-') && !url.contains("::"));
    ok && !url.chars().any(char::is_whitespace)
}

pub async fn remotes(path: &str) -> Result<Vec<Remote>> {
    let out = read(path, &["remote", "-v"]).await?;
    let mut list: Vec<Remote> = Vec::new();
    for line in out.lines() {
        // origin\tgit@github.com:a/b.git (fetch)
        let Some((name, rest)) = line.split_once('\t') else { continue };
        let Some((url, kind)) = rest.rsplit_once(' ') else { continue };
        let i = match list.iter().position(|r| r.name == name) {
            Some(i) => i,
            None => {
                list.push(Remote { name: name.into(), fetch_url: String::new(), push_url: String::new() });
                list.len() - 1
            }
        };
        // Sin credenciales: un token en la URL no debe llegar a la UI.
        let url = runner::redact(url);
        if kind == "(push)" {
            list[i].push_url = url;
        } else {
            list[i].fetch_url = url;
        }
    }
    Ok(list)
}

async fn ensure_remote(path: &str, name: &str) -> Result<()> {
    if !remotes(path).await?.iter().any(|r| r.name == name) {
        bail!("no existe el remoto '{name}'");
    }
    Ok(())
}

pub async fn remote_add(path: &str, name: &str, url: &str) -> Result<String> {
    if !valid_remote_name(name) {
        bail!("nombre de remoto inválido: '{name}'");
    }
    if !valid_url(url) {
        bail!("URL de repositorio no admitida");
    }
    let _g = runner::lock(path).await;
    write(path, &["remote", "add", "--", name, url]).await
}

pub async fn remote_remove(path: &str, name: &str) -> Result<String> {
    ensure_remote(path, name).await?;
    let _g = runner::lock(path).await;
    write(path, &["remote", "remove", "--", name]).await
}

pub async fn remote_rename(path: &str, old: &str, new: &str) -> Result<String> {
    ensure_remote(path, old).await?;
    if !valid_remote_name(new) {
        bail!("nombre de remoto inválido: '{new}'");
    }
    let _g = runner::lock(path).await;
    write(path, &["remote", "rename", "--", old, new]).await
}

pub async fn remote_set_url(path: &str, name: &str, url: &str) -> Result<String> {
    ensure_remote(path, name).await?;
    if !valid_url(url) {
        bail!("URL de repositorio no admitida");
    }
    let _g = runner::lock(path).await;
    write(path, &["remote", "set-url", "--", name, url]).await
}

/// Prueba la conexión (y las credenciales) listando las ramas del remoto.
pub async fn remote_test(path: &str, name: &str) -> Result<usize> {
    ensure_remote(path, name).await?;
    let out = runner::exec(Some(path), &["ls-remote", "--heads", "--", name], Kind::Net).await?;
    Ok(out.stdout.lines().filter(|l| !l.trim().is_empty()).count())
}

// ── URL web ─────────────────────────────────────────────────────────────

/// `git@github.com:a/b.git`, `ssh://git@host:22/a/b`, `https://user:tok@host/a/b.git` → `https://host/a/b`.
pub fn web_base(url: &str) -> Option<String> {
    let url = url.trim();
    let (host, repo) = if let Some(rest) = url.strip_prefix("ssh://").or_else(|| url.strip_prefix("git://")) {
        let rest = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
        let (host, repo) = rest.split_once('/')?;
        (host.split(':').next()?.to_string(), repo.to_string())
    } else if let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")) {
        let (auth_host, repo) = rest.split_once('/')?;
        let host = auth_host.rsplit_once('@').map(|(_, h)| h).unwrap_or(auth_host);
        (host.to_string(), repo.to_string())
    } else if !url.contains("://") && url.contains(':') {
        // scp: [user@]host:owner/repo
        let (user_host, repo) = url.split_once(':')?;
        let host = user_host.rsplit_once('@').map(|(_, h)| h).unwrap_or(user_host);
        (host.to_string(), repo.trim_start_matches('/').to_string())
    } else {
        return None;
    };
    let repo = repo.trim_end_matches('/').trim_end_matches(".git");
    if host.is_empty() || repo.is_empty() {
        return None;
    }
    Some(format!("https://{host}/{repo}"))
}

#[derive(PartialEq)]
enum Host {
    GitHub,
    GitLab,
    Bitbucket,
}

fn host_kind(base: &str) -> Host {
    // Solo el host: el nombre del repo puede contener "github" (gitlab.com/yo/github-sync).
    let host = base.trim_start_matches("https://").split('/').next().unwrap_or("");
    if host.contains("github") {
        Host::GitHub
    } else if host.contains("bitbucket") {
        Host::Bitbucket
    } else {
        // GitLab (también self-hosted, como la mayoría de instancias propias).
        Host::GitLab
    }
}

/// Remoto del upstream de la rama actual, o `origin`, o el primero.
async fn main_remote(path: &str) -> Result<Remote> {
    let list = remotes(path).await?;
    // Desde la config de la rama: el nombre del remoto puede contener '/'.
    let upstream_remote = match super::upstream_of(path).await {
        super::Upstream::Remote(r, _) => Some(r),
        _ => None,
    };
    let pick = upstream_remote
        .and_then(|n| list.iter().find(|r| r.name == n).cloned())
        .or_else(|| list.iter().find(|r| r.name == "origin").cloned())
        .or_else(|| list.first().cloned());
    match pick {
        Some(r) => Ok(r),
        None => bail!("el proyecto no tiene ningún remoto"),
    }
}

/// Rama principal del remoto (`<remoto>/HEAD`), o main/master si no se conoce.
async fn default_branch(path: &str, remote: &str) -> String {
    if let Ok(h) = read(path, &["rev-parse", "--abbrev-ref", &format!("{remote}/HEAD")]).await {
        if let Some(b) = h.trim().strip_prefix(&format!("{remote}/")) {
            return b.to_string();
        }
    }
    for b in ["main", "master"] {
        if read(path, &["rev-parse", "-q", "--verify", &format!("refs/remotes/{remote}/{b}")]).await.is_ok() {
            return b.into();
        }
    }
    "main".into()
}

fn safe_ref(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c))
}

/// URL web de repo, rama, commit o comparación de la rama actual con `base`.
pub async fn web_url(path: &str, kind: &str, target: Option<&str>) -> Result<String> {
    let remote = main_remote(path).await?;
    let Some(base) = web_base(&remote.fetch_url) else {
        bail!("no se reconoce la URL del remoto '{}' como un hosting web", remote.name);
    };
    let h = host_kind(&base);
    let branch = || async {
        match target {
            Some(t) => Ok(t.to_string()),
            None => Ok::<_, anyhow::Error>(read(path, &["branch", "--show-current"]).await?.trim().to_string()),
        }
    };
    let url = match kind {
        "repo" => base,
        "branch" => {
            let b = branch().await?;
            if !safe_ref(&b) {
                bail!("rama inválida");
            }
            match h {
                Host::GitHub => format!("{base}/tree/{b}"),
                Host::GitLab => format!("{base}/-/tree/{b}"),
                Host::Bitbucket => format!("{base}/src/{b}"),
            }
        }
        "commit" => {
            let sha = target.unwrap_or_default();
            if sha.len() < 7 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
                bail!("commit inválido");
            }
            match h {
                Host::GitHub => format!("{base}/commit/{sha}"),
                Host::GitLab => format!("{base}/-/commit/{sha}"),
                Host::Bitbucket => format!("{base}/commits/{sha}"),
            }
        }
        "compare" => {
            let b = read(path, &["branch", "--show-current"]).await?.trim().to_string();
            let default = default_branch(path, &remote.name).await;
            let into = target.unwrap_or(&default);
            if !safe_ref(&b) || !safe_ref(into) {
                bail!("rama inválida");
            }
            match h {
                Host::GitHub => format!("{base}/compare/{into}...{b}"),
                Host::GitLab => format!("{base}/-/compare/{into}...{b}"),
                Host::Bitbucket => format!("{base}/branches/compare/{b}%0D{into}"),
            }
        }
        _ => bail!("tipo de enlace desconocido: {kind}"),
    };
    Ok(url)
}

// ── Publicar con gh / glab ──────────────────────────────────────────────

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostingCli {
    pub id: &'static str,
    pub installed: bool,
    pub authed: bool,
    /// Primera línea útil de `auth status` (cuenta y host), para mostrar.
    pub detail: Option<String>,
}

async fn probe(id: &'static str) -> HostingCli {
    let mut h = HostingCli { id, ..Default::default() };
    let opts = Opts { program: Some(id), ..Default::default() };
    // `auth status` escribe en stderr y sale con 1 si no hay sesión.
    match runner::exec_opts(None, &["auth", "status"], Kind::Read, opts).await {
        Ok(o) => {
            h.installed = true;
            h.authed = true;
            let text = format!("{}\n{}", o.stdout, o.stderr);
            h.detail = text
                .lines()
                .map(str::trim)
                .find(|l| l.contains("Logged in") || l.contains("logged in"))
                .map(|l| l.trim_start_matches(['✓', '-', ' ']).to_string());
        }
        Err(e) => {
            let msg = e.to_string();
            h.installed = !msg.contains("no se pudo ejecutar");
        }
    }
    h
}

pub async fn hosting_status() -> Vec<HostingCli> {
    let (gh, glab) = tokio::join!(probe("gh"), probe("glab"));
    vec![gh, glab]
}

fn valid_repo_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '.'])
        && name.len() <= 100
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Crea el repositorio en GitHub (gh) o GitLab (glab), lo agrega como `origin` y publica la
/// rama actual. Requiere que el proyecto todavía no tenga `origin`.
pub async fn publish(path: &str, provider: &str, name: &str, private: bool) -> Result<String> {
    if !valid_repo_name(name) {
        bail!("nombre de repositorio inválido: usa letras, números, '.', '-' o '_'");
    }
    if remotes(path).await?.iter().any(|r| r.name == "origin") {
        bail!("el proyecto ya tiene un remoto 'origin'");
    }
    if read(path, &["rev-parse", "--verify", "-q", "HEAD"]).await.is_err() {
        bail!("haz al menos un commit antes de publicar");
    }
    let vis = if private { "--private" } else { "--public" };
    let _g = runner::lock(path).await;
    match provider {
        "gh" => {
            let opts = Opts { program: Some("gh"), ..Default::default() };
            let args = ["repo", "create", name, vis, "--source", ".", "--remote", "origin", "--push"];
            let o = runner::exec_opts(Some(path), &args, Kind::Net, opts).await?;
            Ok(runner::clean(&format!("{}\n{}", o.stdout, o.stderr)))
        }
        "glab" => {
            let opts = Opts { program: Some("glab"), ..Default::default() };
            let o = runner::exec_opts(Some(path), &["repo", "create", name, vis], Kind::Net, opts).await?;
            // Según la versión, glab agrega `origin` o solo imprime la URL del proyecto.
            if !remotes(path).await?.iter().any(|r| r.name == "origin") {
                let text = format!("{}\n{}", o.stdout, o.stderr);
                let url = text
                    .split_whitespace()
                    .find(|w| w.starts_with("https://") && w.contains(name))
                    .map(|w| format!("{}.git", w.trim_end_matches(['.', '/'])));
                let Some(url) = url else {
                    bail!("glab creó el proyecto pero no se pudo averiguar su URL; agrégala como remoto 'origin'");
                };
                write(path, &["remote", "add", "--", "origin", &url]).await?;
            }
            runner::exec(Some(path), &["push", "--progress", "-u", "origin", "HEAD"], Kind::Net).await?;
            Ok(runner::clean(&format!("{}\n{}", o.stdout, o.stderr)))
        }
        _ => bail!("proveedor desconocido: {provider}"),
    }
}

// ── Identidad de autor ──────────────────────────────────────────────────

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub name: Option<String>,
    pub email: Option<String>,
    /// De dónde sale el email: `local` (este repo), `global`, `system` u otra ruta (includeIf).
    pub scope: Option<String>,
}

pub async fn identity(path: &str) -> Result<Identity> {
    let get = |key: &'static str| async move {
        read(path, &["config", "--show-scope", "--get", key]).await.ok().and_then(|o| {
            let (scope, value) = o.trim().split_once('\t')?;
            Some((scope.to_string(), value.to_string()))
        })
    };
    let (name, email) = tokio::join!(get("user.name"), get("user.email"));
    Ok(Identity {
        scope: email.as_ref().map(|e| e.0.clone()),
        name: name.map(|n| n.1),
        email: email.map(|e| e.1),
    })
}

/// Fija nombre y email solo para este repositorio (`git config --local`).
pub async fn set_identity(path: &str, name: &str, email: &str) -> Result<()> {
    let (name, email) = (name.trim(), email.trim());
    if name.is_empty() || name.contains(['\n', '<', '>']) {
        bail!("nombre inválido");
    }
    if !email.contains('@') || email.contains(['\n', ' ', '<', '>']) {
        bail!("email inválido");
    }
    let _g = runner::lock(path).await;
    write(path, &["config", "--local", "user.name", name]).await?;
    write(path, &["config", "--local", "user.email", email]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_urls() {
        assert_eq!(web_base("git@github.com:a/b.git").as_deref(), Some("https://github.com/a/b"));
        assert_eq!(web_base("ssh://git@git.sunarp.gob.pe:2222/g/sub/p.git").as_deref(), Some("https://git.sunarp.gob.pe/g/sub/p"));
        assert_eq!(web_base("https://user:tok@gitlab.com/g/p.git").as_deref(), Some("https://gitlab.com/g/p"));
        assert_eq!(web_base("https://bitbucket.org/a/b").as_deref(), Some("https://bitbucket.org/a/b"));
        assert_eq!(web_base("/tmp/repo.git"), None);
        assert_eq!(web_base("file:///tmp/repo.git"), None);
        assert!(host_kind("https://gitlab.com/yo/github-sync") == Host::GitLab);
        assert!(host_kind("https://github.com/a/b") == Host::GitHub);
    }

    #[test]
    fn names() {
        assert!(valid_remote_name("origin"));
        assert!(valid_remote_name("up-stream_2"));
        assert!(!valid_remote_name("-x"));
        assert!(!valid_remote_name("a b"));
        assert!(!valid_remote_name("a..b"));
        assert!(valid_repo_name("mi-proyecto.web"));
        assert!(!valid_repo_name("../x"));
        assert!(!valid_url("ext::sh -c touch% /tmp/x"));
        assert!(!valid_url("--upload-pack=x"));
    }
}
