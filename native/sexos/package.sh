#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

usage() {
    cat <<'USAGE'
Usage:
  native/sexos/package.sh build SEXOS_CHECKOUT VERSION PUBLISHER_SEED_FILE [OUTPUT_DIR]
  native/sexos/package.sh verify SEXOS_CHECKOUT TRUSTED_PUBLIC_KEY_FILE PACKAGE

Build a signed Project Fax package and Patchwork catalog in a new directory.
The seed is read from a local file, and the verifier requires an independently trusted public key.
USAGE
}

die() {
    printf '%s\n' "$*" >&2
    exit 1
}

case "${1:-}" in
    -h|--help) usage; exit 0 ;;
    build) [[ $# -eq 4 || $# -eq 5 ]] || { usage >&2; exit 2; } ;;
    verify) [[ $# -eq 4 ]] || { usage >&2; exit 2; } ;;
    *) usage >&2; exit 2 ;;
esac

here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
sdk="$(cd -- "$2" && pwd -P)"
mode="$1"
for path in tools/sexpkg/Cargo.toml tools/sexpkg/src/main.rs crates/sex-pkg/Cargo.toml rust-toolchain.toml; do
    [[ -f "$sdk/$path" ]] || die "SexOS package SDK file missing: $sdk/$path"
done

canonical_path() {
    python3 - "$1" <<'PY'
import sys
from pathlib import Path
print(Path(sys.argv[1]).resolve())
PY
}

output_path() {
    python3 - "$1" "$here" "$sdk" <<'PY'
import sys
from pathlib import Path

target, native, sdk = map(lambda value: Path(value).resolve(), sys.argv[1:])
fax = native.parent.parent
ignored = native / "out"
def within(path, parent):
    return path == parent or parent in path.parents

if within(target, sdk) or (within(target, fax) and not within(target, ignored)):
    sys.exit("Write release output outside both checkouts or under native/sexos/out.")
print(target)
PY
}

if [[ "$mode" == build ]]; then
    version="$3"
    [[ "$version" =~ ^[0-9]{1,9}(\.[0-9]{1,9}){0,3}$ ]] || die "Use one to four dot-separated version numbers, with at most nine digits each."
    key="$(canonical_path "$4")"
    fax="$(cd -- "$here/../.." && pwd -P)"
    case "$key" in
        "$sdk"|"$sdk/"*|"$fax"|"$fax/"*) die "Keep the publisher seed outside the source checkouts." ;;
    esac
    [[ -f "$key" && -r "$key" ]] || die "Provide a readable file containing the publisher's 64-hex-digit seed."
    output="$(output_path "${5:-$here/out/packages/project-fax-$version}")"
    [[ ! -e "$output" && ! -L "$output" ]] || die "Release output already exists. Choose a new directory."
else
    key="$(canonical_path "$3")"
    package="$(canonical_path "$4")"
    [[ -f "$key" && -r "$key" ]] || die "Provide a readable file containing the trusted publisher's public key."
    [[ -f "$package" && -r "$package" ]] || die "Provide a readable package file."
    python3 - "$key" <<'PY'
import re
import sys
from pathlib import Path

with Path(sys.argv[1]).open("rb") as key:
    if not re.fullmatch(rb"[0-9a-fA-F]{64}\r?\n?", key.read(68)):
        sys.exit("Provide one trusted public key as 64 hex digits.")
PY
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/fax-package.XXXXXXXX")"
staging=""
cleanup() {
    rm -rf -- "$work"
    if [[ -n "$staging" ]]; then rm -rf -- "$staging"; fi
}
trap cleanup EXIT

# Adapt upstream's relative path without adding Cargo.lock or target files to the SDK.
python3 - "$sdk" "$work/Cargo.toml" <<'PY'
import json
import sys
from pathlib import Path

sdk = Path(sys.argv[1])
source = (sdk / "tools/sexpkg/Cargo.toml").read_text()
dependency = '"../../crates/sex-pkg"'
if source.count(dependency) != 1:
    sys.exit("The SexOS package tool dependency layout changed.")
Path(sys.argv[2]).write_text(source.replace(dependency, json.dumps(str(sdk / "crates/sex-pkg"), ensure_ascii=False)))
PY
ln -s -- "$sdk/tools/sexpkg/src" "$work/src"
cp -- "$here/sexpkg.Cargo.lock" "$work/Cargo.lock"
target_dir="${FAX_SEXOS_TARGET_DIR:-$work/target}"
if [[ -n "${FAX_SEXOS_TARGET_DIR:-}" ]]; then
    target_dir="$(output_path "$target_dir")"
fi
(
    cd -- "$sdk"
    cargo build --locked --release --manifest-path "$work/Cargo.toml" --target-dir "$target_dir"
)
sexpkg="$target_dir/release/sexpkg"

verify_fax() {
    local report grants
    report="$("$sexpkg" verify "$1" "$2")"
    grants="$(printf '%s\n' "$report" | awk '/^grant=/')"
    printf '%s\n' "$report" | grep -qx 'name=project-fax' || die "The package is not Project Fax."
    printf '%s\n' "$report" | grep -qx 'program=project-fax' || die "The package uses the wrong program name."
    [[ "$grants" == 'grant=network' ]] || die "The package does not request the expected network grant."
    printf '%s\n' "$report"
}

if [[ "$mode" == verify ]]; then
    verify_fax "$key" "$package"
    exit
fi

FAX_SEXOS_TARGET_DIR="$target_dir" "$here/build.sh" "$sdk" "$work/project-fax"
printf 'name=project-fax\nversion=%s\nprogram=project-fax\nsummary=Project Fax team chat\nlicense=GPL-3.0-only\ngrant=network\n' "$version" > "$work/manifest"

parent="$(dirname -- "$output")"
mkdir -p -- "$parent"
staging="$(mktemp -d "$parent/.fax-release.XXXXXXXX")"
package="project-fax-$version.sexpkg"
"$sexpkg" public "$key" > "$staging/publisher.pub"
"$sexpkg" build "$key" "$work/manifest" "$staging/$package" "bin/project-fax=$work/project-fax"
verify_fax "$staging/publisher.pub" "$staging/$package"
printf 'category=tools\ndescription=Project rooms, threads, direct messages and agent presence over HTTPS.\n' > "$staging/project-fax.store"
"$sexpkg" index "$key" "$staging"
rm -- "$staging/project-fax.store"
chmod 0644 "$staging/$package" "$staging/publisher.pub" "$staging/sexos-store.txt" "$staging/sexos-store.sig"
chmod 0755 "$staging"

python3 - "$staging" "$output" <<'PY'
import sys
from pathlib import Path

source, output = map(Path, sys.argv[1:])
if output.exists() or output.is_symlink():
    sys.exit("Release output already exists. Choose a new directory.")
source.rename(output)
PY
staging=""
printf 'Verified release: %s/%s\nPublic key: %s/publisher.pub\n' "$output" "$package" "$output"
