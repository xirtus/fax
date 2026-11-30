#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
    echo "Usage: $0 SEXOS_CHECKOUT [OUTPUT_FILE]" >&2
    exit 2
fi

here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
sdk="$(cd -- "$1" && pwd -P)"
output="${2:-$here/out/project-fax}"
[[ "$output" == /* ]] || output="$PWD/$output"
for path in x86_64-sex-app.json crates/sex-app/src/lib.rs crates/sex-fetch/src/lib.rs rust-toolchain.toml scripts/key_bytes.py; do
    if [[ ! -f "$sdk/$path" ]]; then
        echo "SexOS SDK file missing: $sdk/$path" >&2
        exit 2
    fi
done
if ! command -v llvm-readelf >/dev/null 2>&1; then
    echo "Put llvm-readelf on PATH for the SexOS loader check." >&2
    exit 2
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/fax-sexos.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
python3 - "$sdk" "$here/Cargo.toml.in" "$work/Cargo.toml" <<'PY'
import json
import sys
from pathlib import Path

sdk, source, target = sys.argv[1:]
manifest = Path(source).read_text().replace("sexos-sdk/", json.dumps(sdk, ensure_ascii=False)[1:-1] + "/")
Path(target).write_text(manifest)
PY
ln -s -- "$here/src" "$work/src"
ln -s -- "$here/build.rs" "$work/build.rs"
cp -- "$here/Cargo.lock" "$work/Cargo.lock"
target_dir="${FAX_SEXOS_TARGET_DIR:-$work/target}"
[[ "$target_dir" == /* ]] || target_dir="$PWD/$target_dir"
# Run Cargo from the SDK so its toolchain and configuration are selected without
# inserting a crate or a target directory into the SexOS checkout.
(
    cd -- "$sdk"
    export CARGO_TARGET_DIR="$target_dir"
    export RUSTFLAGS="-C relocation-model=pic -C link-arg=-pie ${FAX_SEXOS_RUSTFLAGS:-}"
    binary="$CARGO_TARGET_DIR/x86_64-sex-app/release/project-fax"
    for seed in {0..32}; do
        FAX_SEXOS_LAYOUT_SEED="$seed" cargo build --locked --release --manifest-path "$work/Cargo.toml" \
            --target "$sdk/x86_64-sex-app.json" -Zjson-target-spec \
            -Zbuild-std=core,alloc,compiler_builtins -Zbuild-std-features=compiler-builtins-mem
        if python3 scripts/key_bytes.py "$binary"; then
            break
        fi
        if [[ $seed == 32 ]]; then
            echo "Could not produce an executable accepted by the SexOS loader policy." >&2
            exit 1
        fi
    done
    mkdir -p -- "$(dirname -- "$output")"
    install -m 755 "$binary" "$output"
)
printf 'SexOS executable: %s\n' "$output"
