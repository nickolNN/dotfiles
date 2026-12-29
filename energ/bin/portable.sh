#!/usr/bin/env bash
# Portable helpers for the host launch path: bash 3.2, BSD or GNU userland.
# Source-only: defines functions, requires no caller variables, sets no
# shell options.

# Absolute physical path of a directory, without realpath(1).
# Returns nonzero when the argument is not an existing directory.
abspath_dir() {
  (cd -P "$1" 2>/dev/null && pwd)
}

# SHA-256 hex digest of stdin, or of FILE when one is given. Prefers
# sha256sum (GNU coreutils), falls back to shasum -a 256 (macOS) and
# openssl dgst. The tool is detected once per shell and cached.
# shellcheck disable=SC2120,SC2119 # optional FILE arg; hash8 uses stdin mode
hash256() {
  if [ -z "${_PORTABLE_HASH256_TOOL:-}" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
      _PORTABLE_HASH256_TOOL=sha256sum
    elif command -v shasum >/dev/null 2>&1; then
      _PORTABLE_HASH256_TOOL=shasum
    elif command -v openssl >/dev/null 2>&1; then
      _PORTABLE_HASH256_TOOL=openssl
    else
      echo "ERROR: need sha256sum, shasum or openssl to hash" >&2
      return 1
    fi
  fi
  case "${_PORTABLE_HASH256_TOOL}" in
  sha256sum) sha256sum "$@" | cut -d' ' -f1 ;;
  shasum) shasum -a 256 "$@" | cut -d' ' -f1 ;;
  openssl) openssl dgst -sha256 "$@" | sed -e 's/^.* //' ;;
  esac
}

# First 8 hex chars of the SHA-256 of a string (callsign suffix).
hash8() {
  printf '%s' "$1" | hash256 | cut -c1-8
}