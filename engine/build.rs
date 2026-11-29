// `sqlx::migrate!` incrusta las migraciones al compilar: recompilar si cambia la carpeta.
fn main() {
    println!("cargo:rerun-if-changed=migrations");
}
