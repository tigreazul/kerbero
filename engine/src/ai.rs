//! Adaptadores de proveedores de IA. Cada uno envuelve una CLI local ya instalada.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

pub const COMMIT_PROMPT: &str = "Eres un generador de mensajes de commit. A partir del diff que recibes, \
escribe UN mensaje de commit en español con formato Conventional Commits (tipo(ámbito opcional): resumen). \
Asunto en imperativo, máximo 72 caracteres, sin punto final. Agrega un cuerpo breve solo si aporta el porqué. \
Responde únicamente con el mensaje de commit en texto plano: sin comillas, sin bloques de código, sin explicaciones.";

fn which(bin: &str) -> Option<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    path.split(':')
        .map(|d| std::path::Path::new(d).join(bin))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

async fn ollama_models() -> Vec<String> {
    let Ok(out) = Command::new("ollama").arg("list").stdin(Stdio::null()).output().await else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .skip(1)
        .filter_map(|l| l.split_whitespace().next().map(str::to_string))
        .collect()
}

pub async fn providers() -> Value {
    let mut list = Vec::new();
    for (id, name, bin) in [("claude", "Claude", "claude"), ("codex", "Codex", "codex"), ("ollama", "LLM local", "ollama")] {
        let path = which(bin);
        let models = if id == "ollama" && path.is_some() { ollama_models().await } else { vec![] };
        list.push(json!({ "id": id, "name": name, "command": bin, "available": path.is_some(), "models": models }));
    }
    json!(list)
}

async fn run_cli(mut cmd: Command, stdin: &str) -> Result<String> {
    // Directorio neutro: la CLI no debe cargar configuración de ningún proyecto.
    cmd.current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| anyhow!("no se pudo iniciar el proveedor: {e}"))?;
    if let Some(mut si) = child.stdin.take() {
        si.write_all(stdin.as_bytes()).await?;
        si.shutdown().await?;
    }
    let out = tokio::time::timeout(Duration::from_secs(120), child.wait_with_output())
        .await
        .map_err(|_| anyhow!("el proveedor no respondió en 120 s"))??;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let so = String::from_utf8_lossy(&out.stdout);
        bail!("{}", if err.trim().is_empty() { so.trim() } else { err.trim() });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn tidy(raw: &str) -> String {
    let t = raw.trim();
    let t = t.strip_prefix("```").map(|s| s.trim_start_matches(|c: char| c.is_alphanumeric())).unwrap_or(t);
    let t = t.strip_suffix("```").unwrap_or(t);
    t.trim().trim_matches('"').trim().to_string()
}

/// `prompt`: instrucciones propias del usuario; None usa las de Kerbero.
pub async fn commit_message(provider: &str, model: Option<&str>, diff: &str, prompt: Option<&str>) -> Result<String> {
    let input = format!("Diff:\n\n{diff}");
    let prompt = prompt.filter(|p| !p.trim().is_empty()).unwrap_or(COMMIT_PROMPT);
    let raw = match provider {
        "claude" => {
            let mut c = Command::new("claude");
            c.args(["-p", "--tools", "", "--no-session-persistence", "--disable-slash-commands"]);
            c.args(["--system-prompt", prompt]);
            c.args(["--model", model.unwrap_or("haiku")]);
            run_cli(c, &input).await?
        }
        "codex" => {
            let mut c = Command::new("codex");
            c.args(["exec", "--skip-git-repo-check", "-"]);
            run_cli(c, &format!("{prompt}\n\n{input}")).await?
        }
        "ollama" => {
            let model = model.ok_or_else(|| anyhow!("elige un modelo de Ollama en Ajustes"))?;
            let mut c = Command::new("ollama");
            c.args(["run", model]);
            run_cli(c, &format!("{prompt}\n\n{input}")).await?
        }
        other => bail!("proveedor desconocido: {other}"),
    };
    let msg = tidy(&raw);
    if msg.is_empty() {
        bail!("el proveedor devolvió una respuesta vacía");
    }
    Ok(msg)
}
