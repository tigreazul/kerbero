//! Ejecución de la CLI de git: lock de escritura por repo, timeouts, SSH no interactivo,
//! registro de actividad, progreso y cancelación.

use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, OwnedMutexGuard};

/// Tipo de comando: decide timeout, locks opcionales, SSH y si se registra en la actividad.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Consulta local: no toca el índice y no se registra.
    Read,
    /// Escritura local (commit, switch, restore…).
    Write,
    /// Habla con un remoto (push, pull, fetch, clone).
    Net,
}

#[cfg(test)]
thread_local! {
    /// Solo para pruebas (runtime de un hilo): fuerza un timeout corto en ms.
    static TEST_TIMEOUT_MS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

impl Kind {
    fn timeout(self) -> Duration {
        #[cfg(test)]
        {
            let ms = TEST_TIMEOUT_MS.get();
            if ms > 0 {
                return Duration::from_millis(ms);
            }
        }
        // Límite de inactividad: se reinicia con cada byte que escribe git.
        Duration::from_secs(match self {
            Kind::Read => 60,
            Kind::Write => 600,
            Kind::Net => 300,
        })
    }
    fn label(self) -> &'static str {
        match self {
            Kind::Read => "read",
            Kind::Write => "write",
            Kind::Net => "net",
        }
    }
}

const LOG_CAP: usize = 300;
const TEXT_CAP: usize = 8000;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: u64,
    pub repo: String,
    pub command: String,
    pub kind: &'static str,
    /// true para tareas en segundo plano (auto-fetch): la UI las separa del resto.
    pub auto: bool,
    pub started_at: i64,
    pub ms: Option<u64>,
    /// running | ok | error | cancelled | timeout
    pub status: &'static str,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

pub struct Output {
    pub stdout: String,
    #[allow(dead_code)]
    pub stderr: String,
}

struct Rt {
    out: OnceLock<mpsc::UnboundedSender<String>>,
    locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    log: Mutex<VecDeque<Activity>>,
    cancels: Mutex<HashMap<u64, oneshot::Sender<()>>>,
    next: AtomicU64,
}

fn rt() -> &'static Rt {
    static RT: OnceLock<Rt> = OnceLock::new();
    RT.get_or_init(|| Rt {
        out: OnceLock::new(),
        locks: Mutex::new(HashMap::new()),
        log: Mutex::new(VecDeque::new()),
        cancels: Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
    })
}

/// Conecta el runner con la salida JSON-RPC para emitir `git.activity` y `git.progress`.
pub fn init(out: mpsc::UnboundedSender<String>) {
    let _ = rt().out.set(out);
}

fn emit(method: &str, params: Value) {
    if let Some(out) = rt().out.get() {
        let _ = out.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string());
    }
}

// ── Lock de escritura por repo ─────────────────────────────────────────

fn key(path: &str) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path))
}

fn mutex_for(path: &str) -> Arc<tokio::sync::Mutex<()>> {
    rt().locks.lock().unwrap().entry(key(path)).or_default().clone()
}

/// Mientras vive, ninguna otra escritura de Kerbero toca el mismo repo. `None` = el lock ya lo
/// tiene esta misma tarea (ver `with_lock`).
pub struct RepoGuard(#[allow(dead_code)] Option<OwnedMutexGuard<()>>);

tokio::task_local! {
    /// Repos cuyo lock ya tiene la tarea actual (para no bloquearse a sí misma).
    static HELD: Vec<PathBuf>;
}

fn held(path: &str) -> bool {
    let k = key(path);
    HELD.try_with(|h| h.contains(&k)).unwrap_or(false)
}

/// Espera su turno para escribir en el repo. Las operaciones de otros terminan por timeout,
/// así que la espera está acotada.
pub async fn lock(path: &str) -> RepoGuard {
    if held(path) {
        return RepoGuard(None);
    }
    RepoGuard(Some(mutex_for(path).lock_owned().await))
}

/// Ejecuta `f` con el lock del repo tomado durante todo el tramo; las operaciones que llamen a
/// `lock` dentro no esperan (el lock ya es suyo).
pub async fn with_lock<F: std::future::Future>(path: &str, f: F) -> F::Output {
    let _g = lock(path).await;
    let mut list = HELD.try_with(|h| h.clone()).unwrap_or_default();
    list.push(key(path));
    HELD.scope(list, f).await
}

/// ¿Está Kerbero escribiendo ahora mismo en el repo?
pub fn is_locked(path: &str) -> bool {
    rt().locks.lock().unwrap().get(&key(path)).is_some_and(|m| m.try_lock().is_err())
}

/// Toma el lock solo si está libre (para tareas en segundo plano que no deben esperar).
pub fn try_lock(path: &str) -> Option<RepoGuard> {
    if held(path) {
        return Some(RepoGuard(None));
    }
    mutex_for(path).try_lock_owned().ok().map(|g| RepoGuard(Some(g)))
}

// ── Construcción del comando ───────────────────────────────────────────

fn git_bin() -> &'static std::sync::RwLock<String> {
    static BIN: OnceLock<std::sync::RwLock<String>> = OnceLock::new();
    BIN.get_or_init(|| std::sync::RwLock::new("git".into()))
}

/// Ejecutable de git a usar (vacío = el del PATH).
pub fn set_git_bin(path: &str) {
    *git_bin().write().unwrap() = if path.trim().is_empty() { "git".into() } else { path.trim().into() };
}

pub fn git_program() -> String {
    git_bin().read().unwrap().clone()
}

/// Comprueba que `path` es un git utilizable; devuelve su versión.
pub async fn probe_git(path: &str) -> Result<String> {
    let p = std::path::Path::new(path);
    if !p.is_absolute() || !p.is_file() {
        bail!("indica la ruta absoluta de un ejecutable de git");
    }
    let out = tokio::time::timeout(Duration::from_secs(5), Command::new(p).arg("--version").stdin(Stdio::null()).output())
        .await
        .map_err(|_| anyhow!("{path} no respondió"))?
        .map_err(|e| anyhow!("no se pudo ejecutar {path}: {e}"))?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !v.starts_with("git version") {
        bail!("{path} no parece git");
    }
    Ok(v)
}

fn base(path: Option<&str>, kind: Kind) -> Command {
    let mut c = Command::new(git_program());
    if let Some(p) = path {
        c.arg("-C").arg(p);
    }
    if kind == Kind::Read {
        // Las lecturas no deben tocar el índice de repos ajenos.
        c.arg("--no-optional-locks");
    }
    c.arg("-c").arg("core.quotepath=off");
    c.env("GIT_TERMINAL_PROMPT", "0")
        // Sin TTY no hay editor posible: se acepta el mensaje por defecto (merge/rebase --continue).
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        // Grupo propio: al cancelar se matan también los hijos (ssh, git-remote-http, hooks).
        .process_group(0);
    c
}

/// Otra CLI (gh, glab) sin preguntas interactivas, con el repo como directorio actual.
fn tool(program: &str, path: Option<&str>) -> Command {
    let mut c = Command::new(program);
    if let Some(p) = path {
        c.current_dir(p);
    }
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_PROMPT", "1")
        .env("NO_COLOR", "1")
        .env("GIT_EDITOR", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0);
    c
}

async fn signal_group(pid: u32, sig: &str) {
    let _ = Command::new("kill")
        .args([sig, "--", &format!("-{pid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

/// Detiene git y todo su grupo de procesos (helpers de transporte, ssh, hooks).
/// Primero SIGTERM para que git limpie lo suyo (index.lock, carpeta de un clone a medias);
/// si a los 3 s sigue vivo, SIGKILL.
async fn stop_tree(child: &mut tokio::process::Child) {
    let Some(pid) = child.id() else {
        return;
    };
    signal_group(pid, "-TERM").await;
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_err() {
        signal_group(pid, "-KILL").await;
        let _ = child.kill().await;
    }
    // Hijos que sobrevivieron al líder (helpers que ignoran TERM).
    signal_group(pid, "-KILL").await;
}

/// SSH sin preguntas: sin TTY, una passphrase o una host-key nueva dejarían git colgado.
/// Si el usuario ya configuró su propio comando SSH, se respeta tal cual.
async fn ssh_command(path: Option<&str>) -> Option<String> {
    if std::env::var_os("GIT_SSH_COMMAND").is_some() || std::env::var_os("GIT_SSH").is_some() {
        return None;
    }
    let mut c = base(path, Kind::Read);
    c.args(["config", "--get", "core.sshCommand"]);
    let configured = tokio::time::timeout(Duration::from_secs(5), c.output())
        .await
        .ok()
        .and_then(|r| r.ok())
        .map(|o| !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    (!configured).then(|| "ssh -o BatchMode=yes -o ConnectTimeout=15".to_string())
}

/// Oculta usuario y contraseña de URLs para que no queden en el registro.
pub(crate) fn redact(arg: &str) -> String {
    if let Some(i) = arg.find("://") {
        let rest = &arg[i + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        if let Some(at) = rest[..host_end].rfind('@') {
            return format!("{}://***@{}", &arg[..i], &rest[at + 1..]);
        }
    }
    arg.to_string()
}

/// Argumento tal como se escribiría en un shell: sin credenciales y entre comillas si hace falta.
fn shown(arg: &str) -> String {
    let a = redact(arg);
    if a.is_empty() || a.chars().any(|c| c.is_whitespace() || "'\"$`\\|&;<>()*?".contains(c)) {
        format!("'{}'", a.replace('\'', "'\\''"))
    } else {
        a
    }
}

fn cap(s: &str) -> String {
    if s.len() <= TEXT_CAP {
        return s.to_string();
    }
    let mut cut = TEXT_CAP;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\n… (truncado)", &s[..cut])
}

fn is_progress(line: &str) -> bool {
    line.contains("% (") || line.ends_with('%')
}

/// Salida legible: sin líneas de progreso (\r) y sin espacios sobrantes.
pub fn clean(text: &str) -> String {
    text.split('\n')
        .map(|l| l.rsplit('\r').next().unwrap_or(l).trim_end())
        .filter(|l| !l.trim().is_empty() && !is_progress(l))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Mensaje de error de git: stderr y stdout (los hooks como husky escriben en ambos).
fn error_text(stdout: &str, stderr: &str, code: Option<i32>) -> String {
    let parts: Vec<String> = [clean(stderr), clean(stdout)].into_iter().filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        format!("git terminó con código {}", code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))
    } else {
        parts.join("\n")
    }
}

/// "Receiving objects:  45% (450/1000)" → ("Receiving objects", 45)
fn parse_progress(line: &str) -> Option<(String, u8)> {
    let line = line.trim().trim_start_matches("remote:").trim();
    let pct_at = line.find('%')?;
    let digits: String = line[..pct_at].chars().rev().take_while(|c| c.is_ascii_digit()).collect();
    let pct: u8 = digits.chars().rev().collect::<String>().parse().ok()?;
    let phase = line.split(':').next()?.trim().to_string();
    Some((phase, pct.min(100)))
}

fn update(id: u64, f: impl FnOnce(&mut Activity)) -> Option<Activity> {
    let mut log = rt().log.lock().unwrap();
    let a = log.iter_mut().rev().find(|a| a.id == id)?;
    f(a);
    Some(a.clone())
}

enum End {
    Done(std::io::Result<std::process::ExitStatus>),
    Timeout,
    Cancelled,
}

/// Opciones de ejecución menos comunes.
#[derive(Default, Clone, Copy)]
pub struct Opts<'a> {
    /// Tarea en segundo plano (auto-fetch): la UI la separa del resto.
    pub auto: bool,
    /// Ruta con la que se registra la actividad cuando no hay repo todavía (clone → destino).
    pub label: Option<&'a str>,
    /// Ejecuta otra CLI (gh, glab) en lugar de git, con `path` como directorio actual.
    pub program: Option<&'a str>,
    /// Variables de entorno extra (p. ej. GIT_SEQUENCE_EDITOR para el rebase interactivo).
    pub env: &'a [(&'a str, &'a str)],
}

/// Ejecuta git y devuelve stdout/stderr. Falla si git sale con error, se queda sin dar
/// señales de vida más allá del límite o se cancela. Las escrituras y operaciones de red
/// quedan en el registro de actividad; con `--progress` se emiten eventos `git.progress`.
pub async fn exec<S: AsRef<str>>(path: Option<&str>, args: &[S], kind: Kind) -> Result<Output> {
    exec_opts(path, args, kind, Opts::default()).await
}

pub async fn exec_opts<S: AsRef<str>>(path: Option<&str>, args: &[S], kind: Kind, opts: Opts<'_>) -> Result<Output> {
    let args: Vec<&str> = args.iter().map(AsRef::as_ref).collect();
    let mut c = match opts.program {
        Some(pr) => tool(pr, path),
        None => base(path, kind),
    };
    c.args(&args);
    for (k, v) in opts.env {
        c.env(k, v);
    }
    if kind == Kind::Net && opts.program.is_none() {
        if let Some(ssh) = ssh_command(path).await {
            c.env("GIT_SSH_COMMAND", ssh);
        }
    }

    let logged = kind != Kind::Read;
    let progress = args.contains(&"--progress");
    let repo = opts.label.or(path).unwrap_or("").to_string();
    let id = rt().next.fetch_add(1, Ordering::Relaxed);
    let mut cancel_rx = None;
    if logged {
        let a = Activity {
            id,
            repo: repo.clone(),
            command: std::iter::once(opts.program.unwrap_or("git").to_string()).chain(args.iter().map(|a| shown(a))).collect::<Vec<_>>().join(" "),
            kind: kind.label(),
            auto: opts.auto,
            started_at: crate::now(),
            ms: None,
            status: "running",
            code: None,
            stdout: String::new(),
            stderr: String::new(),
        };
        {
            let mut log = rt().log.lock().unwrap();
            log.push_back(a.clone());
            while log.len() > LOG_CAP {
                log.pop_front();
            }
        }
        emit("git.activity", serde_json::to_value(&a)?);
        let (tx, rx) = oneshot::channel();
        rt().cancels.lock().unwrap().insert(id, tx);
        cancel_rx = Some(rx);
    }

    let started = Instant::now();
    let finish = |status: &'static str, code: Option<i32>, stdout: &str, stderr: &str| {
        if !logged {
            return;
        }
        rt().cancels.lock().unwrap().remove(&id);
        let ms = started.elapsed().as_millis() as u64;
        if let Some(a) = update(id, |a| {
            a.status = status;
            a.code = code;
            a.ms = Some(ms);
            a.stdout = cap(&clean(stdout));
            a.stderr = cap(&clean(stderr));
        }) {
            emit("git.activity", serde_json::to_value(&a).unwrap_or(Value::Null));
        }
    };

    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            finish("error", None, "", &e.to_string());
            bail!("no se pudo ejecutar {}: {e}", opts.program.unwrap_or("git"));
        }
    };
    let mut so = child.stdout.take().ok_or_else(|| anyhow!("sin stdout"))?;
    let mut se = child.stderr.take().ok_or_else(|| anyhow!("sin stderr"))?;

    // Fuera del future principal: si se corta por tiempo o cancelación, lo ya escrito por
    // git (fase de progreso, salida de hooks) sigue disponible para el registro.
    let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let err_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    // Último momento en que git dio señales de vida (cualquier byte por stdout o stderr).
    let alive = Arc::new(Mutex::new(Instant::now()));
    let limit = kind.timeout();

    let end = {
        let work = async {
            let read_out = async {
                let mut buf = [0u8; 8192];
                loop {
                    match so.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            out_buf.lock().unwrap().extend_from_slice(&buf[..n]);
                            *alive.lock().unwrap() = Instant::now();
                        }
                    }
                }
            };
            let read_err = async {
                let mut buf = [0u8; 4096];
                let mut line = Vec::new();
                let mut last: Option<(String, u8)> = None;
                let mut last_at = Instant::now() - Duration::from_secs(1);
                loop {
                    let n = match se.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    err_buf.lock().unwrap().extend_from_slice(&buf[..n]);
                    *alive.lock().unwrap() = Instant::now();
                    if !progress {
                        continue;
                    }
                    for &b in &buf[..n] {
                        if b != b'\r' && b != b'\n' {
                            line.push(b);
                            continue;
                        }
                        if let Some(p) = parse_progress(&String::from_utf8_lossy(&line)) {
                            let changed = last.as_ref() != Some(&p);
                            if changed && (p.1 == 100 || last_at.elapsed() >= Duration::from_millis(120)) {
                                emit("git.progress", json!({ "id": id, "repo": repo, "phase": p.0, "percent": p.1 }));
                                last_at = Instant::now();
                                last = Some(p);
                            }
                        }
                        line.clear();
                    }
                }
            };
            tokio::join!(read_out, read_err);
            End::Done(child.wait().await)
        };
        // Límite por inactividad: un clone de varios GB que sigue avanzando no se corta;
        // uno que no da señales de vida durante `limit`, sí.
        let idle = async {
            loop {
                let quiet = alive.lock().unwrap().elapsed();
                if quiet >= limit {
                    break;
                }
                tokio::time::sleep(limit - quiet).await;
            }
        };
        let cancelled = async {
            let fired = match cancel_rx {
                Some(rx) => rx.await.is_ok(),
                None => false,
            };
            if !fired {
                // Sin cancelación posible (o el emisor se descartó): no termina nunca.
                std::future::pending::<()>().await
            }
        };
        tokio::select! {
            r = work => r,
            _ = idle => End::Timeout,
            _ = cancelled => End::Cancelled,
        }
    };

    let take = |b: &Arc<Mutex<Vec<u8>>>| String::from_utf8_lossy(&b.lock().unwrap()).into_owned();
    match end {
        End::Done(st) => {
            let (stdout, stderr) = (take(&out_buf), take(&err_buf));
            let st = match st {
                Ok(st) => st,
                Err(e) => {
                    finish("error", None, &stdout, &e.to_string());
                    bail!("git no terminó: {e}");
                }
            };
            if st.success() {
                finish("ok", st.code(), &stdout, &stderr);
                Ok(Output { stdout, stderr })
            } else {
                finish("error", st.code(), &stdout, &stderr);
                bail!("{}", error_text(&stdout, &stderr, st.code()))
            }
        }
        End::Timeout => {
            stop_tree(&mut child).await;
            let secs = limit.as_secs_f32().round() as u64;
            let note = format!("sin actividad durante {secs} s: se detuvo");
            finish("timeout", None, &take(&out_buf), &format!("{}\n{note}", take(&err_buf)));
            bail!(
                "git {} no respondió durante {secs} s y se detuvo",
                args.iter().find(|a| !a.starts_with('-')).unwrap_or(&"")
            )
        }
        End::Cancelled => {
            stop_tree(&mut child).await;
            finish("cancelled", None, &take(&out_buf), &format!("{}\ncancelado por el usuario", take(&err_buf)));
            bail!("operación cancelada")
        }
    }
}

// ── API de actividad ──────────────────────────────────────────────────

/// Actividad más reciente primero; `repo` filtra por la ruta del proyecto.
pub fn activity(repo: Option<&str>) -> Vec<Activity> {
    let log = rt().log.lock().unwrap();
    log.iter().rev().filter(|a| repo.is_none_or(|r| a.repo == r)).cloned().collect()
}

/// Borra del registro lo terminado (lo que sigue corriendo se conserva).
pub fn clear_activity(repo: Option<&str>) {
    rt().log.lock().unwrap().retain(|a| a.status == "running" || repo.is_some_and(|r| a.repo != r));
}

/// Pide detener una operación en curso. Devuelve false si ya no estaba corriendo.
pub fn cancel(id: u64) -> bool {
    match rt().cancels.lock().unwrap().remove(&id) {
        Some(tx) => tx.send(()).is_ok(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_lines() {
        assert_eq!(parse_progress("Receiving objects:  45% (450/1000), 1.2 MiB"), Some(("Receiving objects".into(), 45)));
        assert_eq!(parse_progress("remote: Counting objects: 100% (10/10), done."), Some(("Counting objects".into(), 100)));
        assert_eq!(parse_progress("To github.com:a/b.git"), None);
    }

    #[test]
    fn redacts_credentials() {
        assert_eq!(redact("https://user:tok@github.com/a/b.git"), "https://***@github.com/a/b.git");
        assert_eq!(redact("https://github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(redact("git@github.com:a/b.git"), "git@github.com:a/b.git");
        assert_eq!(shown("feat: algo"), "'feat: algo'");
        assert_eq!(shown("it's"), "'it'\\''s'");
        assert_eq!(shown("--progress"), "--progress");
    }

    #[test]
    fn cleans_progress_from_errors() {
        let e = "Counting: 10% (1/10)\rCounting: 100% (10/10), done.\nerror: failed to push\n";
        assert_eq!(clean(e), "error: failed to push");
        assert_eq!(error_text("hook out\n", "", Some(1)), "hook out");
        assert_eq!(error_text("", "", Some(2)), "git terminó con código 2");
    }

    #[tokio::test]
    async fn cancel_and_timeout_stop_git() {
        let dir = std::env::temp_dir();
        let p = dir.to_str().unwrap().to_string();
        let marker = format!("kerbero-test-{}", std::process::id());
        let alias = format!("alias.slow=!sleep 5; : {marker}");
        let slow = ["-c", alias.as_str(), "slow"];

        let p2 = p.clone();
        let owned: Vec<String> = slow.iter().map(|s| s.to_string()).collect();
        let h = tokio::spawn(async move { exec(Some(&p2), &owned, Kind::Write).await });
        let mut id = None;
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            id = activity(Some(&p)).into_iter().find(|a| a.status == "running" && a.command.contains("slow")).map(|a| a.id);
            if id.is_some() {
                break;
            }
        }
        let t = Instant::now();
        assert!(cancel(id.expect("actividad en curso")));
        let err = h.await.unwrap().err().unwrap().to_string();
        assert!(err.contains("cancelada"), "{err}");
        assert!(t.elapsed() < Duration::from_secs(2));
        assert!(activity(Some(&p)).iter().any(|a| a.id == id.unwrap() && a.status == "cancelled"));
        // El shell del alias (nieto de Kerbero) también debe haber muerto.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let left = std::process::Command::new("pgrep").args(["-f", &marker]).output().unwrap();
        assert!(String::from_utf8_lossy(&left.stdout).trim().is_empty(), "quedaron procesos hijos");

        TEST_TIMEOUT_MS.set(300);
        let err = exec(Some(&p), &slow, Kind::Write).await.err().unwrap().to_string();
        TEST_TIMEOUT_MS.set(0);
        assert!(err.contains("no respondió"), "{err}");
    }

    #[tokio::test]
    async fn lock_serializes_writes() {
        let dir = std::env::temp_dir();
        let p = dir.to_str().unwrap();
        let g = lock(p).await;
        assert!(try_lock(p).is_none());
        drop(g);
        assert!(try_lock(p).is_some());
        // Reentrante dentro de with_lock: la misma tarea no se bloquea; otra sí espera.
        let d2 = dir.join("kerbero-lock-reentrant");
        let p2 = d2.to_str().unwrap().to_string();
        with_lock(&p2, async {
            let _inner = tokio::time::timeout(std::time::Duration::from_secs(1), lock(&p2)).await.expect("no reentrante");
            let other = p2.clone();
            let h = tokio::spawn(async move { try_lock(&other).is_none() });
            assert!(h.await.unwrap(), "otra tarea no debe obtener el lock");
        })
        .await;
        assert!(try_lock(&p2).is_some());
    }
}
