//! Deshacer y rehacer la última acción git hecha desde Kerbero (una por proyecto).

use crate::git::{self, read, write};
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

/// Métodos que se pueden deshacer y cómo se llaman para el usuario.
pub fn label(method: &str) -> Option<&'static str> {
    Some(match method {
        "git.commit" | "git.commitIndex" => "commit",
        "git.reset" => "reset",
        "git.revert" => "revert",
        "git.cherryPick" => "cherry-pick",
        "git.squash" => "squash",
        "git.merge" => "merge",
        "git.rebase" | "git.rebaseOnto" | "git.rebaseInteractive" => "rebase",
        "git.pull" => "pull",
        "git.switch" | "git.checkoutRemote" => "cambio de rama",
        "git.branchDelete" => "borrado de rama",
        "git.discard" => "descarte de cambios",
        "git.composeApply" => "commits del Composer",
        "git.applyPatchText" => "patch aplicado",
        _ => return None,
    })
}

/// Cómo volver al commit anterior.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    /// Solo la rama: el índice y el árbol quedan (deshacer un commit, un reset --soft).
    Soft,
    /// Rama e índice: el árbol queda (deshacer un reset --mixed).
    Mixed,
    /// Rama, índice y árbol, conservando cambios locales que no choquen (merge, rebase…).
    Keep,
    /// Solo la rama y el índice previo desde la copia (Commit Composer): el árbol no cambia.
    SoftIndex,
    /// Rehacer el Composer: rama e índice a los commits compuestos; conserva la copia para
    /// que el siguiente deshacer vuelva a restaurar el índice.
    MixedRedo,
}

#[derive(Clone, Debug)]
enum Action {
    /// La rama `branch` se movió de `from` a `to`. `snapshot`: cambios sin commitear que la
    /// acción descartó (reset --hard), para devolverlos al deshacer.
    Move { from: String, to: String, branch: Option<String>, mode: Mode, snapshot: Option<String> },
    Switch { from: Option<String>, from_head: String, to: Option<String>, to_head: String },
    BranchDeleted { name: String, sha: String },
    BranchRestored { name: String, sha: String },
    /// Archivos descartados y una copia tipo stash del estado anterior.
    Discarded { snapshot: String, files: Vec<String> },
}

#[derive(Clone, Debug)]
struct Entry {
    label: String,
    action: Action,
}

#[derive(Default)]
struct Slots {
    undo: Option<Entry>,
    redo: Option<Entry>,
}

fn store() -> &'static Mutex<HashMap<String, Slots>> {
    static S: std::sync::OnceLock<Mutex<HashMap<String, Slots>>> = std::sync::OnceLock::new();
    S.get_or_init(Default::default)
}

fn clear(path: &str) {
    store().lock().unwrap().remove(path);
}

/// Estado del repo antes de una acción deshacible.
pub struct Before {
    head: Option<String>,
    branch: Option<String>,
    deleted: Option<(String, String)>,
    snapshot: Option<String>,
}

async fn head(path: &str) -> Option<String> {
    read(path, &["rev-parse", "-q", "--verify", "HEAD"]).await.ok().map(|s| s.trim().to_string())
}

async fn branch(path: &str) -> Option<String> {
    read(path, &["symbolic-ref", "-q", "--short", "HEAD"]).await.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Se llama con el lock del repo tomado (ver `with_lock`), justo antes de la operación.
pub async fn before(path: &str, method: &str, p: &Value) -> Before {
    let deleted = if method == "git.branchDelete" {
        match p.get("name").and_then(Value::as_str) {
            Some(n) => read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{n}")]).await.ok().map(|s| (n.to_string(), s.trim().to_string())),
            None => None,
        }
    } else {
        None
    };
    // Copia de lo que se va a perder: descartes y reset --hard.
    let hard = method == "git.reset" && p.get("mode").and_then(Value::as_str) == Some("hard");
    let snapshot = if method == "git.discard" || hard || method == "git.composeApply" {
        git::refs::snapshot_commit(path, "kerbero: antes de descartar").await.ok().flatten()
    } else {
        None
    };
    Before { head: head(path).await, branch: branch(path).await, deleted, snapshot }
}

/// Registra la acción si salió bien y se puede deshacer en local. Si no, borra lo anterior
/// para no ofrecer un deshacer que ya no corresponde.
pub async fn record(path: &str, method: &str, p: &Value, b: Before) {
    let Some(label) = label(method) else { return };
    let flag = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
    // A medias (conflictos), ya publicado (commit + push) o con ramas apiladas movidas: no.
    let pushed = flag("push");
    let stacked = method == "git.rebase" && flag("updateRefs");
    if pushed || stacked || Box::pin(git::status(path)).await.map(|s| s.op_state.is_some()).unwrap_or(true) {
        clear(path);
        return;
    }
    let (after_head, after_branch) = (head(path).await, branch(path).await);
    let action = match method {
        "git.branchDelete" => b.deleted.map(|(name, sha)| Action::BranchDeleted { name, sha }),
        "git.discard" => b.snapshot.map(|snapshot| Action::Discarded {
            snapshot,
            files: p.get("files").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        }),
        "git.switch" | "git.checkoutRemote" => match (b.head, after_head) {
            (Some(fh), Some(th)) if b.branch != after_branch || fh != th => {
                Some(Action::Switch { from: b.branch, from_head: fh, to: after_branch, to_head: th })
            }
            _ => None,
        },
        _ => match (b.head, after_head) {
            (Some(f), Some(t)) if f != t && b.branch == after_branch => {
                let mode = match (method, p.get("mode").and_then(Value::as_str)) {
                    // Deshacer el Composer vuelve a la rama y al índice de antes, sin tocar el árbol.
                    ("git.composeApply", _) => Mode::SoftIndex,
                    ("git.commit" | "git.commitIndex", _) | ("git.reset", Some("soft")) => Mode::Soft,
                    ("git.reset", Some("mixed")) => Mode::Mixed,
                    _ => Mode::Keep,
                };
                Some(Action::Move { from: f, to: t, branch: after_branch, mode, snapshot: b.snapshot })
            }
            _ => None,
        },
    };
    let mut s = store().lock().unwrap();
    match action {
        Some(action) => {
            let slot = s.entry(path.to_string()).or_default();
            slot.undo = Some(Entry { label: label.into(), action });
            slot.redo = None;
        }
        None => {
            s.remove(path);
        }
    }
}

/// Otro método que mueve HEAD sin registrarse (p. ej. continuar un merge) deja obsoleto lo
/// guardado: se borra.
pub fn invalidate(path: &str) {
    clear(path);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoInfo {
    pub undo: Option<String>,
    pub redo: Option<String>,
}

/// ¿Sigue valiendo la acción con el estado actual del repo?
async fn still_valid(path: &str, a: &Action) -> bool {
    let (h, b) = (head(path).await, branch(path).await);
    match a {
        Action::Move { to, branch, .. } => h.as_deref() == Some(to) && b == *branch,
        Action::Switch { to, to_head, .. } => h.as_deref() == Some(to_head) && b == *to,
        Action::BranchDeleted { name, .. } => read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")]).await.is_err(),
        Action::BranchRestored { name, sha } => {
            read(path, &["rev-parse", "-q", "--verify", &format!("refs/heads/{name}")]).await.map(|s| s.trim() == sha).unwrap_or(false)
        }
        Action::Discarded { .. } => true,
    }
}

pub async fn info(path: &str) -> UndoInfo {
    let (u, r) = {
        let s = store().lock().unwrap();
        let slot = s.get(path);
        (slot.and_then(|x| x.undo.clone()), slot.and_then(|x| x.redo.clone()))
    };
    if Box::pin(git::status(path)).await.map(|s| s.op_state.is_some()).unwrap_or(true) {
        return UndoInfo { undo: None, redo: None };
    }
    let mut out = UndoInfo { undo: None, redo: None };
    if let Some(e) = u {
        if Box::pin(still_valid(path, &e.action)).await {
            out.undo = Some(e.label);
        } else if let Some(sl) = store().lock().unwrap().get_mut(path) {
            sl.undo = None;
        }
    }
    if let Some(e) = r {
        if Box::pin(still_valid(path, &e.action)).await {
            out.redo = Some(e.label);
        } else if let Some(sl) = store().lock().unwrap().get_mut(path) {
            sl.redo = None;
        }
    }
    out
}

/// Devuelve los archivos descartados a como estaban (índice y árbol), solo esas rutas.
async fn restore_discarded(path: &str, snap: &str, files: &[String]) -> Result<()> {
    let exists = |rev: String| async move { read(path, &["cat-file", "-e", &rev]).await.is_ok() };
    for f in files {
        let lit = format!(":(literal){f}");
        let (idx, wt, untr) = (format!("{snap}^2:{f}"), format!("{snap}:{f}"), format!("{snap}^3:{f}"));
        if exists(idx.clone()).await {
            write(path, &["restore", &format!("--source={snap}^2"), "--staged", "--", &lit]).await?;
        }
        if exists(wt).await {
            write(path, &["restore", &format!("--source={snap}"), "--worktree", "--", &lit]).await?;
        } else if exists(untr).await {
            // Sin seguimiento: se escribe el archivo desde el tercer padre de la copia.
            let bytes = tokio::process::Command::new(git::runner::git_program())
                .arg("-C")
                .arg(path)
                .args(["cat-file", "blob", &format!("{snap}^3:{f}")])
                .output()
                .await?
                .stdout;
            let full = std::path::Path::new(path).join(f);
            if let Some(d) = full.parent() {
                std::fs::create_dir_all(d)?;
            }
            std::fs::write(full, bytes)?;
        }
    }
    Ok(())
}

/// Aplica la inversa de `a` (con el lock tomado). Devuelve la acción que la vuelve a hacer.
async fn invert(path: &str, a: &Action) -> Result<Option<Action>> {
    let st = Box::pin(git::status(path)).await?;
    if st.op_state.is_some() {
        bail!("hay una operación en curso: termínala o abórtala primero");
    }
    if !Box::pin(still_valid(path, a)).await {
        bail!("el repositorio cambió desde esa acción: ya no se puede deshacer");
    }
    match a {
        Action::Move { from, to, branch, mode, snapshot } => {
            match mode {
                Mode::Soft => write(path, &["reset", "--soft", from]).await?,
                Mode::SoftIndex => {
                    let out = write(path, &["reset", "--soft", from]).await?;
                    if let Some(snap) = snapshot {
                        // ^2 de la copia tipo stash = el índice tal como estaba.
                        write(path, &["read-tree", &format!("{snap}^2")]).await?;
                    }
                    out
                }
                Mode::Mixed | Mode::MixedRedo => write(path, &["reset", "--mixed", "-q", from]).await?,
                Mode::Keep => write(path, &["reset", "--keep", from])
                    .await
                    .map_err(|e| anyhow!("no se pudo volver atrás sin tocar tus cambios: {e:#}"))?,
            };
            // reset --hard: también vuelven los cambios sin commitear que borró.
            if let (Some(snap), false) = (snapshot, matches!(mode, Mode::SoftIndex | Mode::MixedRedo)) {
                write(path, &["stash", "apply", snap]).await.map_err(|e| anyhow!("la rama volvió, pero no se pudieron recuperar los cambios sin commitear: {e:#}"))?;
            }
            // El Composer alterna SoftIndex ↔ MixedRedo y conserva su copia del índice.
            let (back, snap) = match mode {
                Mode::SoftIndex => (Mode::MixedRedo, snapshot.clone()),
                Mode::MixedRedo => (Mode::SoftIndex, snapshot.clone()),
                m => (*m, None),
            };
            Ok(Some(Action::Move { from: to.clone(), to: from.clone(), branch: branch.clone(), mode: back, snapshot: snap }))
        }
        Action::Switch { from, from_head, to, to_head } => {
            match from {
                Some(b) => write(path, &["switch", "--", b]).await?,
                None => write(path, &["switch", "--detach", from_head]).await?,
            };
            Ok(Some(Action::Switch { from: to.clone(), from_head: to_head.clone(), to: from.clone(), to_head: from_head.clone() }))
        }
        Action::BranchDeleted { name, sha } => {
            write(path, &["branch", "--", name, sha]).await?;
            Ok(Some(Action::BranchRestored { name: name.clone(), sha: sha.clone() }))
        }
        Action::BranchRestored { name, sha } => {
            write(path, &["branch", "-D", "--", name]).await?;
            Ok(Some(Action::BranchDeleted { name: name.clone(), sha: sha.clone() }))
        }
        Action::Discarded { snapshot, files } => {
            Box::pin(restore_discarded(path, snapshot, files)).await.map_err(|e| anyhow!("no se pudieron recuperar los cambios: {e:#}"))?;
            // Rehacer un descarte no se ofrece: es destructivo y ya hay botón para descartar.
            Ok(None)
        }
    }
}

pub async fn undo(path: &str) -> Result<String> {
    let e = store().lock().unwrap().get(path).and_then(|s| s.undo.clone()).ok_or_else(|| anyhow!("no hay nada que deshacer"))?;
    let redo = git::runner::with_lock(path, Box::pin(invert(path, &e.action))).await;
    let mut s = store().lock().unwrap();
    let slot = s.entry(path.to_string()).or_default();
    let redo = match redo {
        Ok(r) => r,
        Err(err) => {
            slot.undo = None;
            return Err(err);
        }
    };
    slot.undo = None;
    slot.redo = redo.map(|action| Entry { label: e.label.clone(), action });
    Ok(format!("Deshecho: {}", e.label))
}

pub async fn redo(path: &str) -> Result<String> {
    let e = store().lock().unwrap().get(path).and_then(|s| s.redo.clone()).ok_or_else(|| anyhow!("no hay nada que rehacer"))?;
    let back = git::runner::with_lock(path, Box::pin(invert(path, &e.action))).await;
    let mut s = store().lock().unwrap();
    let slot = s.entry(path.to_string()).or_default();
    let back = match back {
        Ok(b) => b,
        Err(err) => {
            slot.redo = None;
            return Err(err);
        }
    };
    slot.redo = None;
    slot.undo = back.map(|action| Entry { label: e.label.clone(), action });
    Ok(format!("Rehecho: {}", e.label))
}
