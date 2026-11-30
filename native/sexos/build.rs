// SPDX-License-Identifier: GPL-3.0-only
fn main() {
    println!("cargo:rerun-if-env-changed=FAX_SEXOS_LAYOUT_SEED");
    let Ok(seed) = std::env::var("FAX_SEXOS_LAYOUT_SEED") else {
        return;
    };
    if seed.parse::<u32>().is_ok_and(|seed| seed > 0) {
        for section in [".rodata*", ".text*"] {
            println!("cargo:rustc-link-arg-bins=--shuffle-sections={section}={seed}");
        }
    }
}
