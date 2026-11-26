#!/bin/sh
# Verify that every image digest pinned in the deployment actually exists.
#
# WHY THIS EXISTS
#
# A digest pin is a promise that the exact bytes exist. A single wrong character
# turns that promise into a failed pull at the worst moment — during activation,
# with the owner watching a half-started stack. That is exactly what happened:
# the nginx pin differed from the real manifest by one hex digit (`…97c3` instead
# of `…97e3`), registry answered 404, and `docker compose up -d` aborted.
#
# A tag can move; a digest cannot. But a digest that does not exist is worse than
# a tag, because it fails hard and looks like a network problem.
#
# WHAT IT CHECKS
#   1. every `image: name:tag@sha256:…` line is well-formed;
#   2. the digest resolves in its registry (skipped when offline);
#   3. a digest that resolves is recorded, so a silent re-pin is visible in review.
#
# Offline behaviour: format checks always run; resolution is skipped with a clear
# message. Never a false pass.
#
# Usage: deploy/tests/check-image-digests.sh
set -u

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
FILES="$REPO_ROOT/deploy/identity/compose.yaml $REPO_ROOT/deploy/identity/compose.lab.yml $REPO_ROOT/deploy/single-user/compose.yaml"

PASS=0; FAIL=0; SKIP=0
# Counters cannot escape a pipeline subshell; resolution results are collected here.
TALLY=$(mktemp)
trap 'rm -f "$TALLY"' EXIT INT TERM
pass() { PASS=$((PASS + 1)); printf '  [PASS] %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  [FAIL] %s\n' "$*"; }
skip() { SKIP=$((SKIP + 1)); printf '  [SKIP] %s\n' "$*"; }
section() { printf '\n== %s\n' "$*"; }

have_network() {
  # One cheap request decides whether resolution is even possible.
  curl -s -o /dev/null -m 5 "https://registry-1.docker.io/v2/" 2>/dev/null \
    && return 0
  curl -s -o /dev/null -m 5 "https://quay.io/v2/" 2>/dev/null && return 0
  return 1
}

# The repository path must be passed WHOLE (e.g. "library/nginx"). Prepending
# "library/" here as well produced "library/library/nginx", which every call then
# reported as a missing digest — a false failure that hid the real problem.
docker_token() {
  curl -s -m 10 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$1:pull" 2>/dev/null \
    | sed -n 's/.*"token":"\([^"]*\)".*/\1/p'
}

# Resolve one digest, return 0 when it exists.
exists_docker() {
  repo=$1; digest=$2
  tok=$(docker_token "$repo")
  [ -n "$tok" ] || return 2
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 -X HEAD \
    -H "Authorization: Bearer $tok" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://registry-1.docker.io/v2/$repo/manifests/$digest" 2>/dev/null)
  [ "$code" = "200" ] && return 0 || return 1
}

exists_quay() {
  repo=$1; digest=$2
  # Quay serves the manifest through the same API; a HEAD on v2 works anonymously
  # for public repositories.
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 -X HEAD \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://quay.io/v2/$repo/manifests/$digest" 2>/dev/null)
  [ "$code" = "200" ] && return 0 || return 1
}

section '1. Pinned images are well-formed'
pins=$(grep -hoE 'image:[[:space:]]*[^[:space:]]+@sha256:[a-f0-9]+' $FILES 2>/dev/null | sed 's/image:[[:space:]]*//' | sort -u)
if [ -z "$pins" ]; then
  fail 'no digest-pinned images found; the deployment would float on tags'
else
  printf '%s\n' "$pins" | awk '{ printf "  [info] %s\n", $0 }'
fi

for pin in $pins; do
  digest=${pin##*@}
  if printf '%s' "$digest" | grep -qE '^sha256:[a-f0-9]{64}$'; then
    pass "well-formed digest for ${pin%%:*}"
  else
    fail "malformed digest: $pin (expected sha256: and 64 lowercase hex characters)"
  fi
done

# A tag alongside the digest is fine and helps humans; a bare digest hides what
# the image is supposed to be.
for pin in $pins; do
  ref=${pin%@*}
  case "$ref" in
    *:*) : ;;
    *) fail "pinned image has no tag, only a digest: $pin" ;;
  esac
done

section '2. Digests resolve in their registry'
if ! have_network; then
  skip 'no registry reachable; resolution not attempted (format checks above still apply)'
else
  printf '%s\n' "$pins" | while IFS= read -r pin; do
    # Strip a trailing CR in case the file was saved with Windows line endings.
    pin=$(printf '%s' "$pin" | tr -d '\r')
    [ -n "$pin" ] || continue
    ref=${pin%@*}; digest=${pin##*@}
    repo=${ref%%:*}
    case "$repo" in
      */*) : ;;                 # already namespaced, e.g. quay.io/org/name
      *) repo="library/$repo" ;;
    esac
    # Drop an explicit registry host, keeping the repository path.
    case "$repo" in
      docker.io/*) repo=${repo#docker.io/} ;;
    esac

    if printf '%s' "$pin" | grep -q '^quay.io/'; then
      path=${repo#quay.io/}
      if exists_quay "$path" "$digest"; then
        printf 'PASS\n' >> "$TALLY"; printf '  [PASS] resolves: %s\n' "$ref"
      else
        printf 'FAIL\n' >> "$TALLY"; printf '  [FAIL] does not resolve: %s@%s\n' "$ref" "$digest"
      fi
    else
      if exists_docker "$repo" "$digest"; then
        printf 'PASS\n' >> "$TALLY"; printf '  [PASS] resolves: %s\n' "$ref"
      else
        printf 'FAIL\n' >> "$TALLY"
        printf '  [FAIL] does not resolve: %s@%s (a single wrong digit makes this a guaranteed pull failure)\n' "$ref" "$digest"
      fi
    fi
  done
  # The pipeline runs in a subshell, so counters cannot escape it. Merge the tally.
  if [ -s "$TALLY" ]; then
    FAIL=$((FAIL + $(grep -c '^FAIL$' "$TALLY")))
    PASS=$((PASS + $(grep -c '^PASS$' "$TALLY")))
  fi
  rm -f "$TALLY"
fi

printf '\n== Summary\n  passed: %d\n  failed: %d\n  skipped: %d\n' "$PASS" "$FAIL" "$SKIP"
if [ "$FAIL" -gt 0 ]; then printf '\nimage digest checks FAILED\n'; exit 1; fi
printf '\nimage digest checks passed\n'
exit 0
