use std::env;
use std::path::Path;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=HARFBUZZ_LIB_DIR");
    println!("cargo:rerun-if-env-changed=PKG_CONFIG_PATH");

    let mut search_dirs: Vec<String> = Vec::new();

    if let Ok(custom_dir) = env::var("HARFBUZZ_LIB_DIR") {
        if !custom_dir.trim().is_empty() {
            search_dirs.push(custom_dir);
        }
    }

    if let Ok(output) = Command::new("pkg-config")
        .args(["--libs-only-L", "harfbuzz-subset", "harfbuzz"])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            for token in text.split_whitespace() {
                if let Some(dir) = token.strip_prefix("-L") {
                    if !search_dirs.iter().any(|d| d == dir) {
                        search_dirs.push(dir.to_string());
                    }
                }
            }
        }
    }

    for fallback in ["/opt/homebrew/lib", "/usr/local/lib", "/usr/lib/x86_64-linux-gnu", "/usr/lib/aarch64-linux-gnu"] {
        if Path::new(fallback).exists() && !search_dirs.iter().any(|d| d == fallback) {
            search_dirs.push(fallback.to_string());
        }
    }

    for dir in &search_dirs {
        println!("cargo:rustc-link-search=native={dir}");
        #[cfg(target_os = "macos")]
        println!("cargo:rustc-link-arg=-Wl,-rpath,{dir}");
    }

    println!("cargo:rustc-link-lib=harfbuzz-subset");
    println!("cargo:rustc-link-lib=harfbuzz");
}
