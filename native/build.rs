//! Makes the startup snapshot (src/snapshot.rs) and finds ICU's data, both for the binary to carry.
//!
//! The snapshot is V8's heap after native/js/boot.ts has loaded Edwin's core and booted it with the shipped
//! Scheme, made here with the same natives and V8 flags the binary uses (the files below are its own).
//! ICU's data comes from EDWIN_ICU_DATA, else from the copy inside the v8 crate's sources.

#[path = "src/ai_http.rs"]
mod ai_http;
#[allow(dead_code)]
#[path = "src/bridge.rs"]
mod bridge;
#[path = "src/module_durability.rs"]
mod module_durability;
#[allow(dead_code)]
#[path = "src/module_jobs.rs"]
mod module_jobs;
#[path = "src/module_manager.rs"]
mod module_manager;
#[path = "src/module_payload.rs"]
mod module_payload;
#[path = "src/modules.rs"]
mod modules;
#[allow(dead_code)]
#[path = "src/natives.rs"]
mod natives;
#[cfg(target_os = "linux")]
#[allow(dead_code)]
#[path = "src/open.rs"]
mod open;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[allow(dead_code)]
#[path = "src/proc.rs"]
mod proc;
#[allow(dead_code)]
#[path = "src/program.rs"]
mod program;
#[allow(dead_code)]
#[path = "src/snapshot.rs"]
mod snapshot;
#[allow(dead_code)]
#[path = "src/sources.rs"]
mod sources;
#[cfg(unix)]
#[allow(dead_code)]
#[path = "src/syntax.rs"]
mod syntax;
#[allow(dead_code)]
#[path = "src/sys/host.rs"]
mod sys;
#[allow(dead_code)]
#[path = "src/workers.rs"]
mod workers;

use std::path::PathBuf;

fn icu_data() -> PathBuf {
    println!("cargo:rerun-if-env-changed=EDWIN_ICU_DATA");
    let found = std::env::var_os("EDWIN_ICU_DATA")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| {
            let home = std::env::var_os("CARGO_HOME")
                .map(PathBuf::from)
                .or_else(|| std::env::home_dir().map(|h| h.join(".cargo")))?;
            let reg = home.join("registry").join("src");
            std::fs::read_dir(reg)
                .ok()?
                .flatten()
                .map(|d| {
                    d.path()
                        .join("v8-130.0.1/third_party/icu/flutter_desktop/icudtl.dat")
                })
                .find(|p| p.is_file())
        });
    found.unwrap_or_else(|| {
        panic!("ICU data not found: set EDWIN_ICU_DATA to an icudtl.dat for ICU 74")
    })
}

/// A stale stripped source would build the old program, so the build stops.
fn check_stripped_pair(ts: &std::path::Path, generated: &std::path::Path) {
    let age = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    if !matches!((age(ts), age(generated)), (Some(t), Some(g)) if g >= t) {
        panic!(
            "{} is missing or not current for {}: run `node tools/strip.mts --in-place src native/js` in the repository",
            generated.display(),
            ts.display()
        );
    }
}

fn check_stripped() {
    for dir in ["js", "../src"] {
        for e in std::fs::read_dir(dir).expect("read the sources").flatten() {
            let ts = e.path();
            if ts.extension().is_none_or(|x| x != "ts") || ts.to_string_lossy().ends_with(".d.ts") {
                continue;
            }
            check_stripped_pair(&ts, &ts.with_extension("js"));
        }
    }
    let graph = std::path::Path::new("js/ai-modules.rs");
    for module in sources::AI_MODULES {
        let ts = std::path::Path::new("..").join(module.path);
        println!("cargo:rerun-if-changed={}", ts.display());
        check_stripped_pair(&ts, graph);
    }
}

fn main() {
    for dir in ["src", "js", "../src", "../scm", "../modules"] {
        println!("cargo:rerun-if-changed={dir}");
    }
    println!("cargo:rerun-if-changed=../docs/changes.md");
    check_stripped();
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let icu = icu_data();
    println!("cargo:rerun-if-changed={}", icu.display());
    std::fs::copy(&icu, out.join("icudtl.dat")).expect("copy icudtl.dat");
    let data: &'static [u8] = Box::leak(
        std::fs::read(&icu)
            .expect("read icudtl.dat")
            .into_boxed_slice(),
    );
    // The snapshot takes no library, and keeps no path, from whoever builds it.
    std::env::set_var("HOME", "/nonexistent");
    for name in ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "USERPROFILE"] {
        std::env::remove_var(name);
    }
    let blobs = std::thread::Builder::new()
        .stack_size(96 << 20)
        .spawn(move || {
            snapshot::init_v8(data);
            natives::start_clock(std::time::Instant::now());
            [false, true].map(snapshot::create)
        })
        .unwrap()
        .join()
        .expect("the snapshot thread panicked");
    for (name, blob) in ["snapshot.bin", "snapshot-attached.bin"].into_iter().zip(blobs) {
        let blob = blob.unwrap_or_else(|e| panic!("startup snapshot {name}: {e}"));
        std::fs::write(out.join(name), blob).expect("write the snapshot");
    }
}
