use std::env;
use std::path::Path;
use std::process::Command;

fn push_unique_dir(dirs: &mut Vec<String>, candidate: &str) {
    let trimmed = candidate.trim();
    if !trimmed.is_empty() && !dirs.iter().any(|d| d == trimmed) {
        dirs.push(trimmed.to_string());
    }
}

fn probe_pkg_config(dirs: &mut Vec<String>, libs: &mut Vec<String>) {
    if let Ok(output) = Command::new("pkg-config")
        .args(["--libs-only-L", "harfbuzz-subset", "harfbuzz"])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for token in text.split_whitespace() {
                if let Some(dir) = token.strip_prefix("-L") {
                    push_unique_dir(dirs, dir);
                }
            }
        }
    }

    for pkg in ["harfbuzz-subset", "harfbuzz"] {
        if let Ok(output) = Command::new("pkg-config")
            .args(["--variable=libdir", pkg])
            .output()
        {
            if output.status.success() {
                let dir = String::from_utf8_lossy(&output.stdout);
                push_unique_dir(dirs, &dir);
            }
        }
    }

    if let Ok(output) = Command::new("pkg-config")
        .args(["--libs-only-l", "harfbuzz-subset", "harfbuzz"])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for token in text.split_whitespace() {
                if let Some(lib) = token.strip_prefix("-l") {
                    let trimmed = lib.trim();
                    if !trimmed.is_empty() && !libs.iter().any(|l| l == trimmed) {
                        libs.push(trimmed.to_string());
                    }
                }
            }
        }
    }
}

fn main() {
    for var in [
        "HARFBUZZ_LIB_DIR",
        "PKG_CONFIG_PATH",
        "PKG_CONFIG_LIBDIR",
        "PKG_CONFIG_SYSROOT_DIR",
    ] {
        println!("cargo:rerun-if-env-changed={var}");
    }

    let mut search_dirs: Vec<String> = Vec::new();
    let mut link_libs: Vec<String> = Vec::new();

    if let Ok(custom_dir) = env::var("HARFBUZZ_LIB_DIR") {
        push_unique_dir(&mut search_dirs, &custom_dir);
    }

    probe_pkg_config(&mut search_dirs, &mut link_libs);

    for fallback in [
        "/opt/homebrew/lib",
        "/usr/local/lib",
        "/usr/lib/x86_64-linux-gnu",
        "/usr/lib/aarch64-linux-gnu",
        "/usr/lib64",
        "/usr/lib",
    ] {
        if Path::new(fallback).exists() {
            push_unique_dir(&mut search_dirs, fallback);
        }
    }

    for dir in &search_dirs {
        println!("cargo:rustc-link-search=native={dir}");
        #[cfg(target_os = "macos")]
        println!("cargo:rustc-link-arg=-Wl,-rpath,{dir}");
    }

    if link_libs.is_empty() {
        link_libs.push("harfbuzz-subset".to_string());
        link_libs.push("harfbuzz".to_string());
    }
    for lib in &link_libs {
        println!("cargo:rustc-link-lib={lib}");
    }
}
