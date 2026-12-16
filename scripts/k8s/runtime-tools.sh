#!/usr/bin/env bash
set -euo pipefail

# The digest travels through a job output separately from the artifact.
# Bind both named binaries to the exact checkout before importing either.
source_sha="$(git rev-parse HEAD)"
[[ "$source_sha" =~ ^[a-f0-9]{40}$ ]]
sha=(sha256sum)
if ! command -v sha256sum >/dev/null; then sha=(shasum -a 256); fi
for tool in runtime-tools/helm runtime-tools/kubectl; do
  [[ -f "$tool" && -s "$tool" && ! -L "$tool" ]] || exit 1
done
digest="$({ printf '%s\n' "$source_sha"; "${sha[@]}" runtime-tools/helm runtime-tools/kubectl; } | "${sha[@]}" | cut -d' ' -f1)"
[[ "$digest" =~ ^[a-f0-9]{64}$ ]]
case "${1:-}" in
  digest) echo "$digest" ;;
  verify)
    [[ "$digest" == "${EXPECTED_TOOL_DIGEST:?missing hosted runtime tool digest}" ]] || {
      echo 'Runtime tool source or contents differ from the hosted build' >&2
      exit 1
    }
    ;;
  *) exit 2 ;;
esac
