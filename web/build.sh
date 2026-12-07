#!/usr/bin/env bash
# Build the lodalite-sql browser demo WASM and publish it under web/.
#
#   ./web/build.sh          # build, optionally optimise, copy, report
#   ./web/build.sh --check  # rebuild and fail unless it matches web/lodalite_sql.wasm
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
manifest="$here/wasm/Cargo.toml"
built="$here/wasm/target/wasm32-unknown-unknown/release/lodalite_sql_web.wasm"
dest="$here/lodalite_sql.wasm"
tmp="$here/.lodalite_sql.build.wasm"
check=0

if [[ "${1:-}" == "--check" ]]; then
  check=1
elif [[ -n "${1:-}" ]]; then
  echo "usage: $0 [--check]" >&2
  exit 2
fi

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Ensure the sample DBs are published alongside the demo.
mkdir -p "$here/samples"
cp "$root/tests/fixtures/happy_v0.db" "$here/samples/happy_v0.db"
cp "$root/tests/fixtures/grail.db" "$here/samples/grail.db"

cargo build --release --target wasm32-unknown-unknown --manifest-path "$manifest"

cp "$built" "$tmp"
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Oz --all-features "$tmp" -o "$tmp"
  echo "wasm-opt: $(wasm-opt --version 2>&1 | head -1)"
else
  echo "wasm-opt: not found; using unoptimised release output"
fi

size=$(wc -c < "$tmp" | tr -d ' ')
hash=$(sha256 "$tmp")
echo "wasm: $size bytes"
echo "sha256: $hash"

if [[ $check -eq 1 ]]; then
  if [[ ! -f "$dest" ]]; then
    echo "check failed: $dest is missing" >&2
    rm -f "$tmp"
    exit 1
  fi
  old_size=$(wc -c < "$dest" | tr -d ' ')
  old_hash=$(sha256 "$dest")
  echo "committed: $old_size bytes, sha256 $old_hash"
  if cmp -s "$tmp" "$dest"; then
    echo "check: OK (byte-identical)"
    rm -f "$tmp"
  else
    echo "check failed: committed WASM differs from a fresh build" >&2
    rm -f "$tmp"
    exit 1
  fi
else
  mv "$tmp" "$dest"
  echo "wrote $dest"
fi
