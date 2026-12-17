#!/usr/bin/env bash
# Fails when the raw app signing key appears in a built executable.
#
# build.rs (emit_app_signing_key) stores PARLEY_APP_SIGNING_KEY XORed with a
# random pad, so the plain string must never be in the binary — not in the
# cloud edition that carries the key, and not in the OSS edition that never
# gets it. Skipped when the secret is empty (that build signs nothing).
#
# Env: PARLEY_APP_SIGNING_KEY (the secret), EXE (the executable to check).
set -euo pipefail

if [[ -z "${PARLEY_APP_SIGNING_KEY:-}" ]]; then
  echo "No app signing key configured; nothing to check."
  exit 0
fi
if [[ ! -f "${EXE}" ]]; then
  echo "::error title=App signing key check::${EXE} not found"
  exit 1
fi
# grep -c exits 1 on zero matches; that is the passing case.
count="$(grep -c -a -F -- "${PARLEY_APP_SIGNING_KEY}" "${EXE}" || true)"
if [[ "${count}" != "0" ]]; then
  echo "::error title=App signing key leaked::the raw key appears ${count} time(s) in ${EXE}"
  exit 1
fi
echo "OK: the raw app signing key does not appear in ${EXE}."
