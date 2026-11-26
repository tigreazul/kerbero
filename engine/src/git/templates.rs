//! Plantillas de .gitignore para proyectos nuevos.

use anyhow::{bail, Result};
use std::path::Path;

pub const TEMPLATES: &[(&str, &str)] = &[
    ("macOS", ".DS_Store\n.AppleDouble\n.LSOverride\n._*\n"),
    ("Node", "node_modules/\ndist/\nbuild/\n.env\n.env.*\n!.env.example\nnpm-debug.log*\nyarn-error.log*\n.pnpm-debug.log*\ncoverage/\n"),
    ("Python", "__pycache__/\n*.py[cod]\n.venv/\nvenv/\n.env\n*.egg-info/\n.pytest_cache/\n.mypy_cache/\ndist/\nbuild/\n"),
    ("Rust", "target/\n**/*.rs.bk\n"),
    ("Java", "target/\nbuild/\n*.class\n*.jar\n!gradle/wrapper/gradle-wrapper.jar\n.gradle/\n.idea/\n*.iml\nout/\n"),
    ("PHP", "vendor/\n.env\ncomposer.phar\n.phpunit.result.cache\n"),
    ("Editores", ".vscode/\n!.vscode/extensions.json\n.idea/\n*.swp\n*~\n"),
];

pub fn names() -> Vec<&'static str> {
    TEMPLATES.iter().map(|(n, _)| *n).collect()
}

/// Escribe (o completa) el .gitignore de `dir` con las plantillas elegidas.
pub fn write(dir: &Path, chosen: &[String]) -> Result<()> {
    if chosen.is_empty() {
        return Ok(());
    }
    let mut text = std::fs::read_to_string(dir.join(".gitignore")).unwrap_or_default();
    for name in chosen {
        let Some((n, body)) = TEMPLATES.iter().find(|(n, _)| n == name) else {
            bail!("plantilla desconocida: {name}");
        };
        if text.contains(&format!("# {n}\n")) {
            continue;
        }
        if !text.is_empty() && !text.ends_with("\n\n") {
            text.push_str(if text.ends_with('\n') { "\n" } else { "\n\n" });
        }
        text.push_str(&format!("# {n}\n{body}"));
    }
    std::fs::write(dir.join(".gitignore"), text)?;
    Ok(())
}
