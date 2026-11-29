//! Grafo de commits: carriles calculados aquí (la UI solo dibuja), filtros, commits por
//! enviar/traer y stashes; cherry-pick y squash.

use super::history::{check_rev, parse_log, resolve, LogEntry, LOG_FMT};
use super::runner::{self, lock, Kind};
use super::{read, status, write};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Tramo de línea dentro de una fila: de la columna `from` a la columna `to`.
/// `top` = desde el borde superior al centro; si no, desde el centro al borde inferior;
/// `through` = atraviesa la fila de arriba abajo sin tocar el nodo.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub from: usize,
    pub to: usize,
    pub color: usize,
    /// "top" (borde superior → centro), "bottom" (centro → borde inferior) o "through".
    pub kind: &'static str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GraphRow {
    /// None en la fila de cambios sin commitear (WIP).
    #[serde(flatten)]
    pub commit: Option<LogEntry>,
    pub wip: bool,
    pub col: usize,
    pub color: usize,
    pub segments: Vec<Segment>,
    /// Commit local que aún no está en el upstream.
    pub ahead: bool,
    /// Commit del upstream que aún no tienes.
    pub behind: bool,
    pub head: bool,
    /// Stashes creados sobre este commit (`stash@{n}`).
    pub stashes: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphPage {
    pub rows: Vec<GraphRow>,
    /// Columnas necesarias para dibujar esta página.
    pub width: usize,
    /// Hay más commits después de esta página.
    pub more: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphQuery {
    pub skip: usize,
    pub limit: usize,
    /// Solo estas refs (ramas, tags, remotas). Vacío = todas.
    pub only: Vec<String>,
    /// Ocultar estas refs (cuando no hay `only`).
    pub hide: Vec<String>,
    pub first_parent: bool,
    pub author: Option<String>,
    /// Incluir la fila de cambios sin commitear arriba.
    pub wip: bool,
}

/// Asigna columnas y tramos a una lista de commits en orden topológico.
/// `wip_head`: si se da, se antepone una fila WIP que apunta a ese commit.
pub fn layout(commits: Vec<LogEntry>, wip_head: Option<&str>) -> (Vec<GraphRow>, usize) {
    // lanes[i] = commit que se espera en la columna i (None = libre); colors[i] = su color.
    let mut lanes: Vec<Option<String>> = Vec::new();
    let mut colors: Vec<usize> = Vec::new();
    let mut next_color = 0usize;
    let mut rows = Vec::with_capacity(commits.len() + 1);
    let mut width = 0usize;

    let mut new_color = || {
        let c = next_color;
        next_color += 1;
        c
    };

    if let Some(h) = wip_head {
        let c = new_color();
        lanes.push(Some(h.to_string()));
        colors.push(c);
        rows.push(GraphRow {
            commit: None,
            wip: true,
            col: 0,
            color: c,
            segments: vec![Segment { from: 0, to: 0, color: c, kind: "bottom" }],
            ahead: false,
            behind: false,
            head: false,
            stashes: vec![],
        });
        width = 1;
    }

    for c in commits {
        let mut segs = Vec::new();
        // Columnas que esperaban este commit (ramas que confluyen aquí).
        let waiting: Vec<usize> = lanes.iter().enumerate().filter(|(_, l)| l.as_deref() == Some(c.hash.as_str())).map(|(i, _)| i).collect();
        let col = match waiting.first() {
            Some(&i) => i,
            None => match lanes.iter().position(|l| l.is_none()) {
                Some(free) => free,
                None => {
                    lanes.push(None);
                    colors.push(0);
                    lanes.len() - 1
                }
            },
        };
        let color = if waiting.is_empty() {
            let nc = new_color();
            colors[col] = nc;
            nc
        } else {
            colors[col]
        };
        // Líneas que llegan desde arriba: las que esperaban este commit van al nodo; el resto sigue.
        for (i, l) in lanes.iter().enumerate() {
            match l {
                Some(h) if *h == c.hash => segs.push(Segment { from: i, to: col, color: colors[i], kind: "top" }),
                Some(_) => segs.push(Segment { from: i, to: i, color: colors[i], kind: "through" }),
                None => {}
            }
        }
        for &i in waiting.iter().skip(1) {
            lanes[i] = None;
        }
        // Padres: el primero continúa la columna (y el color); los demás abren o reusan columnas.
        lanes[col] = None;
        for (pi, p) in c.parents.iter().enumerate() {
            // El primer padre siempre sigue en esta columna (aunque otra ya lo espere: se unirán
            // abajo, en ese commit). Así la línea principal no salta de columna.
            if pi > 0 {
                if let Some(j) = lanes.iter().position(|l| l.as_deref() == Some(p.as_str())) {
                    segs.push(Segment { from: col, to: j, color: colors[j], kind: "bottom" });
                    continue;
                }
            }
            let j = if pi == 0 && lanes[col].is_none() {
                col
            } else {
                match lanes.iter().position(|l| l.is_none()) {
                    Some(f) if f != col || lanes[col].is_none() => f,
                    _ => {
                        lanes.push(None);
                        colors.push(0);
                        lanes.len() - 1
                    }
                }
            };
            lanes[j] = Some(p.clone());
            if j != col || pi > 0 {
                colors[j] = if pi == 0 { color } else { new_color() };
            }
            segs.push(Segment { from: col, to: j, color: colors[j], kind: "bottom" });
        }
        while lanes.last().is_some_and(|l| l.is_none()) {
            lanes.pop();
            colors.pop();
        }
        width = width.max(col + 1).max(lanes.len());
        for s in &segs {
            width = width.max(s.from + 1).max(s.to + 1);
        }
        let head = c.refs.iter().any(|r| r == "HEAD" || r.starts_with("HEAD -> "));
        rows.push(GraphRow { commit: Some(c), wip: false, col, color, segments: segs, ahead: false, behind: false, head, stashes: vec![] });
    }
    (rows, width)
}

async fn rev_set(path: &str, range: &str) -> HashSet<String> {
    read(path, &["rev-list", "-n", "2000", range]).await.unwrap_or_default().lines().map(str::to_string).collect()
}

/// Commits ya leídos por consulta, para no releer desde el principio en cada página. Se invalida
/// cuando cambian las refs o HEAD (firma).
type CacheKey = (String, String);
fn cache() -> &'static std::sync::Mutex<HashMap<CacheKey, (String, Vec<LogEntry>, bool)>> {
    static C: std::sync::OnceLock<std::sync::Mutex<HashMap<CacheKey, (String, Vec<LogEntry>, bool)>>> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

pub async fn graph(path: &str, q: &GraphQuery) -> Result<GraphPage> {
    let limit = q.limit.clamp(1, 2000);
    // Los carriles dependen de todo lo anterior: se calcula desde el principio y se corta.
    let need = q.skip + limit + 1;
    let st = status(path).await?;
    if !st.has_commits {
        return Ok(GraphPage { rows: vec![], width: 0, more: false });
    }
    let author = q.author.as_deref().map(str::trim).filter(|a| !a.is_empty()).map(str::to_string);
    let only: Vec<String> = q.only.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    let hide: Vec<String> = q.hide.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    for r in only.iter().chain(&hide) {
        check_rev(r)?;
    }
    let head = read(path, &["rev-parse", "HEAD"]).await?.trim().to_string();
    let detached = read(path, &["symbolic-ref", "-q", "HEAD"]).await.is_err();
    let current = st.branch.clone().unwrap_or_default();

    // Firma del estado de las refs: si cambia, lo cacheado ya no sirve.
    let sig = format!("{head}\n{}", read(path, &["for-each-ref", "--format=%(refname) %(objectname)"]).await.unwrap_or_default());
    let key = (path.to_string(), format!("{:?}|{:?}|{}|{:?}", only, hide, q.first_parent, author));
    let cached = cache().lock().unwrap().get(&key).filter(|(s, c, done)| *s == sig && (c.len() >= need || *done)).cloned();
    let (mut commits, complete) = match cached {
        Some((_, c, done)) => (c, done),
        None => {
            // Se lee el doble de lo necesario para que las páginas siguientes salgan de la caché.
            let fetch = (need * 2).max(600);
            let mut args: Vec<String> = vec!["log".into(), "-z".into(), "--topo-order".into(), LOG_FMT.into(), "--no-color".into()];
            args.push(format!("-n{fetch}"));
            if q.first_parent {
                args.push("--first-parent".into());
            }
            if let Some(a) = &author {
                args.extend(["-i".into(), "--fixed-strings".into(), format!("--author={a}")]);
            }
            if only.is_empty() {
                // Ramas, remotas y tags (no --all: traería refs/notes, refs/prefetch, stash…).
                // --exclude vale solo para el siguiente grupo y con el nombre relativo a él.
                for group in ["--branches", "--remotes", "--tags"] {
                    for h in &hide {
                        args.push(format!("--exclude={h}"));
                    }
                    args.push(group.into());
                }
                // HEAD separado no está en ninguna rama; la rama actual oculta no se fuerza.
                if detached || !hide.contains(&current) {
                    args.push("HEAD".into());
                }
            } else {
                args.push("--end-of-options".into());
                args.extend(only.iter().cloned());
            }
            let out = runner::exec(Some(path), &args, Kind::Read).await?.stdout;
            let mut c = parse_log(&out);
            let done = c.len() < fetch;
            // Solo primer padre: los demás padres no están en la lista y abrirían carriles sin fin.
            if q.first_parent {
                for e in c.iter_mut() {
                    e.parents.truncate(1);
                }
            }
            // Filtro por autor: los padres reales casi nunca están en la lista; sin ellos cada
            // commit va en su propia fila sin líneas colgando (lista filtrada).
            if author.is_some() {
                let seen: HashSet<String> = c.iter().map(|e| e.hash.clone()).collect();
                for e in c.iter_mut() {
                    e.parents.retain(|p| seen.contains(p));
                }
            }
            cache().lock().unwrap().insert(key, (sig, c.clone(), done));
            (c, done)
        }
    };
    let more = !complete && commits.len() >= need || commits.len() > q.skip + limit;
    commits.truncate(q.skip + limit);
    // La fila WIP solo si HEAD cae en la primera página: así todas las páginas usan el mismo
    // reparto de carriles.
    let wip = q.wip && !st.files.is_empty() && commits.iter().take(limit).any(|c| c.hash == head);
    let (mut rows, _) = layout(commits, wip.then_some(head.as_str()));

    // Por enviar / por traer respecto al upstream de la rama actual.
    if st.upstream.is_some() {
        let (ahead, behind) = tokio::join!(rev_set(path, "@{u}..HEAD"), rev_set(path, "HEAD..@{u}"));
        for r in rows.iter_mut() {
            if let Some(c) = &r.commit {
                r.ahead = ahead.contains(&c.hash);
                r.behind = behind.contains(&c.hash);
            }
        }
    }
    // Stashes sobre su commit base.
    let stashes = read(path, &["stash", "list", "--format=%gd%x1f%P"]).await.unwrap_or_default();
    let mut by_base: HashMap<String, Vec<String>> = HashMap::new();
    for l in stashes.lines() {
        if let Some((sel, parents)) = l.split_once('\x1f') {
            if let Some(base) = parents.split_whitespace().next() {
                by_base.entry(base.to_string()).or_default().push(sel.to_string());
            }
        }
    }
    for r in rows.iter_mut() {
        if let Some(c) = &r.commit {
            if let Some(s) = by_base.get(&c.hash) {
                r.stashes = s.clone();
            }
        }
    }
    // Página pedida (la fila WIP solo en la primera).
    let offset = if wip { 1 } else { 0 };
    let start = if q.skip == 0 { 0 } else { q.skip + offset };
    let end = (q.skip + limit + offset).min(rows.len());
    let page: Vec<GraphRow> = rows.into_iter().skip(start).take(end.saturating_sub(start)).collect();
    let width = page.iter().flat_map(|r| r.segments.iter().map(|s| s.from.max(s.to) + 1).chain(std::iter::once(r.col + 1))).max().unwrap_or(0);
    Ok(GraphPage { rows: page, width, more })
}

// ── Cherry-pick y squash ───────────────────────────────────────────────

/// Aplica commits sobre la rama actual, del más viejo al más nuevo.
pub async fn cherry_pick(path: &str, revs: &[String], record_origin: bool, no_commit: bool) -> Result<String> {
    if revs.is_empty() {
        bail!("elige al menos un commit");
    }
    let mut shas = Vec::new();
    for r in revs {
        shas.push(resolve(path, r).await?);
    }
    let _g = lock(path).await;
    let st = status(path).await?;
    if st.op_state.is_some() {
        bail!("termina primero la operación en curso");
    }
    // Los que ya están en la rama actual (ancestros de HEAD) se omiten: aplicarlos deja un
    // cherry-pick vacío a medias.
    let mut pending = Vec::new();
    let mut skipped = 0;
    for s in shas {
        if read(path, &["merge-base", "--is-ancestor", &s, "HEAD"]).await.is_ok() {
            skipped += 1;
        } else if !pending.contains(&s) {
            pending.push(s);
        }
    }
    if pending.is_empty() {
        bail!("esos commits ya están en la rama actual");
    }
    // Orden topológico (padres antes que hijos), con la fecha solo como desempate.
    let mut ordered: Vec<(i64, String)> = Vec::new();
    for s in &pending {
        let t = read(path, &["show", "-s", "--format=%ct", s]).await?.trim().parse().unwrap_or(0);
        ordered.push((t, s.clone()));
    }
    ordered.sort();
    // Selección: en cada paso, el primero (por fecha) que no tenga ancestros entre los que faltan.
    let mut rest = ordered;
    let mut ordered: Vec<(i64, String)> = Vec::new();
    while !rest.is_empty() {
        let mut pick = 0;
        'outer: for (i, (_, cand)) in rest.iter().enumerate() {
            for (j, (_, other)) in rest.iter().enumerate() {
                if i != j && read(path, &["merge-base", "--is-ancestor", other, cand]).await.is_ok() {
                    continue 'outer;
                }
            }
            pick = i;
            break;
        }
        ordered.push(rest.remove(pick));
    }
    let mut args: Vec<String> = vec!["cherry-pick".into()];
    if record_origin {
        args.push("-x".into());
    }
    if no_commit {
        args.push("--no-commit".into());
    }
    // Un merge necesita saber contra qué padre: el primero.
    for (_, s) in &ordered {
        let n = read(path, &["rev-list", "--parents", "-n", "1", s]).await?.split_whitespace().count();
        if n > 2 {
            args.extend(["-m".into(), "1".into()]);
            break;
        }
    }
    args.extend(ordered.into_iter().map(|(_, s)| s));
    let out = write(path, &args).await?;
    Ok(if skipped > 0 { format!("{out}\n({skipped} ya estaban en la rama actual y se omitieron)") } else { out })
}

/// ¿Alguno de estos commits ya está en una rama remota? (reescribirlos obliga a forzar el push).
pub async fn published(path: &str, revs: &[String]) -> Result<bool> {
    for r in revs {
        let sha = resolve(path, r).await?;
        if !read(path, &["branch", "-r", "--contains", &sha]).await.unwrap_or_default().trim().is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Une commits seguidos de la rama actual que terminan en HEAD en uno solo con `message`.
/// Guarda antes el HEAD en refs/kerbero/backup/. Con commits ya publicados hace falta
/// `allow_published` (luego habrá que forzar el push).
pub async fn squash(path: &str, revs: &[String], message: &str, allow_published: bool) -> Result<String> {
    if revs.len() < 2 {
        bail!("elige al menos dos commits");
    }
    if message.trim().is_empty() {
        bail!("escribe el mensaje del commit resultante");
    }
    let mut shas = Vec::new();
    for r in revs {
        shas.push(resolve(path, r).await?);
    }
    let _g = lock(path).await;
    let st = status(path).await?;
    if st.op_state.is_some() {
        bail!("termina primero la operación en curso");
    }
    if st.files.iter().any(|f| f.staged.is_some()) {
        bail!("tienes cambios preparados: commitéalos o quítalos antes de unir commits");
    }
    let head = read(path, &["rev-parse", "HEAD"]).await?.trim().to_string();
    // Los elegidos deben ser exactamente los últimos N commits de la rama, sin merges.
    let chain = read(path, &["rev-list", "--first-parent", "--parents", "-n", &shas.len().to_string(), "HEAD"]).await?;
    let mut tip_chain = Vec::new();
    for l in chain.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() > 2 {
            bail!("hay un merge en el rango: no se puede unir así");
        }
        tip_chain.push(f[0].to_string());
    }
    let wanted: HashSet<&String> = shas.iter().collect();
    if tip_chain.len() != shas.len() || !tip_chain.iter().all(|h| wanted.contains(h)) || tip_chain.first() != Some(&head) {
        bail!("elige commits seguidos que terminen en el último commit de la rama (HEAD)");
    }
    let oldest = tip_chain.last().ok_or_else(|| anyhow!("rango vacío"))?;
    let base = read(path, &["rev-parse", "-q", "--verify", &format!("{oldest}^")])
        .await
        .map_err(|_| anyhow!("el rango incluye el primer commit del repo: no hay base sobre la que unir"))?
        .trim()
        .to_string();
    // Con o sin upstream: lo que importa es si están en alguna rama remota.
    if !allow_published && !read(path, &["branch", "-r", "--contains", oldest]).await.unwrap_or_default().trim().is_empty() {
        bail!("PUBLICADO: algunos de estos commits ya están en el remoto");
    }
    let backup = format!("refs/kerbero/backup/{}", crate::now());
    write(path, &["update-ref", "-m", "kerbero: respaldo antes de squash", &backup, &head]).await?;
    write(path, &["reset", "--soft", &base]).await?;
    match write(path, &["commit", "-m", super::work::strip_ai_coauthors(message).trim()]).await {
        Ok(_) => Ok(backup),
        Err(e) => {
            // Vuelve a dejar la rama como estaba (los cambios siguen en el árbol de trabajo).
            let _ = write(path, &["reset", "--soft", &head]).await;
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(h: &str, parents: &[&str]) -> LogEntry {
        LogEntry {
            hash: h.into(),
            short: h.into(),
            parents: parents.iter().map(|s| s.to_string()).collect(),
            refs: vec![],
            author: String::new(),
            email: String::new(),
            at: 0,
            sig: String::new(),
            subject: h.into(),
        }
    }

    #[test]
    fn linear_history_stays_in_one_lane() {
        let (rows, width) = layout(vec![c("c", &["b"]), c("b", &["a"]), c("a", &[])], None);
        assert_eq!(width, 1);
        assert!(rows.iter().all(|r| r.col == 0));
        assert_eq!(rows[0].segments, vec![Segment { from: 0, to: 0, color: 0, kind: "bottom" }]);
        assert_eq!(rows[2].segments, vec![Segment { from: 0, to: 0, color: 0, kind: "top" }]);
    }

    #[test]
    fn merge_opens_and_closes_a_lane() {
        // m = merge(b, x); x = rama lateral desde a; b desde a.
        let (rows, width) = layout(vec![c("m", &["b", "x"]), c("x", &["a"]), c("b", &["a"]), c("a", &[])], None);
        assert_eq!(width, 2);
        assert_eq!(rows[0].col, 0);
        assert_eq!(rows[1].col, 1, "x va en la segunda columna");
        assert_eq!(rows[2].col, 0);
        assert_eq!(rows[3].col, 0);
        // En a confluyen las dos columnas.
        assert!(rows[3].segments.iter().any(|s| s.kind == "top" && s.from == 1 && s.to == 0));
        assert_ne!(rows[1].color, rows[0].color);
    }

    #[test]
    fn wip_row_points_to_head() {
        let (rows, _) = layout(vec![c("b", &["a"]), c("a", &[])], Some("b"));
        assert!(rows[0].wip);
        assert_eq!(rows[1].col, 0);
        assert!(rows[1].segments.iter().any(|s| s.kind == "top" && s.from == 0));
    }

    #[test]
    fn two_tips_get_two_lanes() {
        let (rows, _) = layout(vec![c("y", &["a"]), c("z", &["a"]), c("a", &[])], None);
        assert_eq!((rows[0].col, rows[1].col, rows[2].col), (0, 1, 0));
    }
}
