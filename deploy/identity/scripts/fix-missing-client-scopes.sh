#!/bin/sh
# Restore the client scopes a realm is missing, and the mappers a login needs.
#
# HOW TO RUN IT FROM POWERSHELL (Windows)
#
# PowerShell reserves `<` for future use, so `exec -T keycloak sh -s < script.sh`
# fails with "The '<' operator is reserved for future use". Copy it in and run it:
#
#   docker compose -f deploy/identity/compose.yaml cp deploy/identity/scripts/fix-missing-client-scopes.sh keycloak:/tmp/fix.sh
#   docker compose -f deploy/identity/compose.yaml exec keycloak sh /tmp/fix.sh
#
# FROM BASH (Git Bash, WSL, Linux, macOS) the pipe form also works.
#
# WHAT IT FIXES
#
# A realm template that supplies a `clientScopes` array suppresses Keycloak's
# built-in scopes unless the realm attribute `CreateDefaultClientScopes` is "true"
# (RealmManager.isCreateDefaultClientScopes). The realm ends up holding only the
# custom scopes while the client still references basic/profile/email/roles.
# Keycloak writes one warning per missing scope and continues, so the realm looks
# healthy and only the login fails:
#
#   error=invalid_scope
#   error_description=Invalid scopes: openid email profile groups
#
# ENVIRONMENT CONSTRAINT THAT SHAPES THIS SCRIPT
#
# The Keycloak image is ubi9-micro. It has a JVM and busybox-style sh, and it does
# NOT reliably provide awk, python3 or jq. Three earlier versions of this script
# broke on exactly that: one used python3, one used awk for JSON, one trusted a
# query filter the endpoint ignores.
#
# So this version:
#   * reads data through `kcadm --format csv --noquotes`, which is plain
#     comma-separated text - no JSON parsing at all;
#   * uses only `sed`, `cut`, `grep` and `tr`, which are present;
#   * builds every object with explicit `-s` flags instead of exporting and
#     re-importing JSON;
#   * verifies the end state by re-reading the server, and exits non-zero if the
#     realm is not in the intended state.
#
# SAFETY
#
# Creates scopes, mappers and client-scope bindings. Deletes nothing. Touches no
# users, groups, MFA or other clients. Idempotent: an already-correct realm is left
# untouched.
#
# Environment overrides: REALM, CLIENT_ID
set -eu

REALM=${REALM:-personal-ai}
CLIENT_ID=${CLIENT_ID:-dsh-single-user}

KCADM=/opt/keycloak/bin/kcadm.sh
SERVER=http://127.0.0.1:8080

log() { printf '==> %s\n' "$*"; }
ok() { printf '    %s\n' "$*"; }
warn() { printf '    %s\n' "$*" >&2; }
die() { printf 'fix-scopes: fatal: %s\n' "$*" >&2; exit 1; }

kc() { "$KCADM" "$@"; }

# Strip one layer of surrounding quotes, which kcadm adds unless --noquotes is
# honoured by the build in use.
unquote() { sed 's/^"//; s/"$//'; }

# Print every client-scope name in the realm, one per line.
scope_names() {
  kc get client-scopes -r "$REALM" --fields name --format csv --noquotes \
    | unquote | grep -v '^$' | grep -vx 'name' || true
}

# Print the id of scope $1, or nothing.
#
# Whether kcadm prints a CSV header depends on the build, so the first field is
# never dropped unconditionally: a line whose id column reads "id" is a header and
# is skipped by the name comparison itself, which keeps every real record.
scope_id_of() {
  kc get client-scopes -r "$REALM" --fields id,name --format csv --noquotes \
    | while IFS=, read -r id name; do
        id=$(printf '%s' "$id" | unquote)
        name=$(printf '%s' "$name" | unquote)
        # Every branch is an explicit `if`, never `test && action`. Under `set -e`
        # a short-circuited `test` returns 1, which aborts the whole subshell and
        # silently truncates the output - the failure mode that once killed this
        # script between two log lines with no message.
        if [ "$id" != "id" ] && [ "$name" = "$1" ]; then
          printf '%s\n' "$id"
        fi
        continue
      done
  return 0
}

# Print every scope name attached to the client as a default scope.
attached_names() {
  kc get "clients/$client_id/default-client-scopes" -r "$REALM" \
     --fields name --format csv --noquotes \
    | unquote | grep -v '^$' | grep -vx 'name' || true
}

# Print every mapper name on scope $1.
mapper_names() {
  scope_id=$(scope_id_of "$1")
  [ -n "$scope_id" ] || return 0
  kc get "client-scopes/$scope_id/protocol-mappers/models" -r "$REALM" \
     --fields name --format csv --noquotes 2>/dev/null \
    | unquote | grep -v '^$' | grep -vx 'name' || true
}

make_scope() {
  name=$1
  if scope_names | grep -qx "$name"; then ok "present:  $name"; return 0; fi
  kc create client-scopes -r "$REALM" \
    -s name="$name" \
    -s protocol=openid-connect \
    -s 'attributes."include.in.token.scope"=true' \
    -s 'attributes."display.on.consent.screen"=false' \
    >/dev/null || die "failed to create scope '$name'"
  ok "created:  $name"
}

make_mapper() {
  scope=$1; mapper=$2; shift 2
  if mapper_names "$scope" | grep -qx "$mapper"; then
    ok "  mapper:   $scope/$mapper (present)"; return 0
  fi
  scope_id=$(scope_id_of "$scope")
  [ -n "$scope_id" ] || die "scope '$scope' missing while adding mapper '$mapper'"
  kc create "client-scopes/$scope_id/protocol-mappers/models" -r "$REALM" \
    -s name="$mapper" -s protocol=openid-connect "$@" >/dev/null \
    || die "failed to create mapper '$mapper' on '$scope'"
  ok "  mapper:   $scope/$mapper"
}

# --- admin session ---------------------------------------------------------
# kcadm caches a session token that expires (Keycloak default: 30 minutes), so a
# run started later than that has no session even though an earlier run did. Rather
# than making the owner re-authenticate by hand every time, this tries the bootstrap
# admin credentials that the container already has in its environment.
#
# Those come from deploy/identity/.env through compose, as
# KC_BOOTSTRAP_ADMIN_USERNAME and KCRAW_BOOTSTRAP_ADMIN_PASSWORD. The password is
# passed as an argument to kcadm inside this process and is never echoed.
has_session() { kc get realms/"$REALM" --fields realm >/dev/null 2>&1; }

if ! has_session; then
  admin_user=${KC_BOOTSTRAP_ADMIN_USERNAME:-kc-admin}
  admin_pass=${KCRAW_BOOTSTRAP_ADMIN_PASSWORD:-${KC_BOOTSTRAP_ADMIN_PASSWORD:-}}

  if [ -n "$admin_pass" ]; then
    log "no session; authenticating as '$admin_user'"
    if ! kc config credentials --server "$SERVER" --realm master \
         --user "$admin_user" --password "$admin_pass" >/dev/null 2>&1; then
      die "authentication failed for '$admin_user'. Check KC_BOOTSTRAP_ADMIN_PASSWORD in deploy/identity/.env (the password is never printed)."
    fi
    has_session || die "authenticated but the realm '$REALM' is not readable"
  else
    die "no kcadm session and no admin password in the environment. Authenticate first:
  docker compose -f deploy/identity/compose.yaml exec keycloak $KCADM config credentials --server $SERVER --realm master --user kc-admin --password <password>"
  fi
fi

log "scopes currently in '$REALM'"
scope_names | sed 's/^/      /'

# --- scopes ---------------------------------------------------------------
log "ensuring scopes exist"
for name in basic profile email roles; do
  make_scope "$name"
done

# --- mappers --------------------------------------------------------------
# Only what a login needs. `email` is mandatory: oauth2-proxy fails with
# "neither the id_token nor the profileURL set an email" without it.
log "ensuring protocol mappers"
make_mapper profile preferred_username \
  -s protocolMapper=oidc-usermodel-attribute-mapper \
  -s 'config."user.attribute"=username' \
  -s 'config."claim.name"=preferred_username' \
  -s 'config."jsonType.label"=String' \
  -s 'config."id.token.claim"=true' \
  -s 'config."access.token.claim"=true' \
  -s 'config."userinfo.token.claim"=true'

make_mapper profile full_name \
  -s protocolMapper=oidc-full-name-mapper \
  -s 'config."id.token.claim"=true' \
  -s 'config."access.token.claim"=true' \
  -s 'config."userinfo.token.claim"=true'

make_mapper email email \
  -s protocolMapper=oidc-usermodel-attribute-mapper \
  -s 'config."user.attribute"=email' \
  -s 'config."claim.name"=email' \
  -s 'config."jsonType.label"=String' \
  -s 'config."id.token.claim"=true' \
  -s 'config."access.token.claim"=true' \
  -s 'config."userinfo.token.claim"=true'

make_mapper email email_verified \
  -s protocolMapper=oidc-usermodel-property-mapper \
  -s 'config."user.attribute"=emailVerified' \
  -s 'config."claim.name"=email_verified' \
  -s 'config."jsonType.label"=boolean' \
  -s 'config."id.token.claim"=true' \
  -s 'config."access.token.claim"=true' \
  -s 'config."userinfo.token.claim"=true'

# --- attach to the client -------------------------------------------------
log "attaching scopes to '$CLIENT_ID'"
# The client id is read from the CSV row whose value is a real id. Line 1 is NOT
# dropped blindly: whether kcadm prints a header depends on the build, and with a
# single matching client that assumption loses the only row and reports
# "client not found" for a client that exists. This failed once exactly that way.
client_id=$(kc get clients -r "$REALM" -q clientId="$CLIENT_ID" --fields id \
  --format csv --noquotes \
  | cut -d, -f1 | unquote \
  | grep -v '^$' | grep -vx 'id' | grep -vx 'clientId' | head -1 || true)
[ -n "${client_id:-}" ] || die "client '$CLIENT_ID' not found in realm '$REALM'"

current=$(attached_names)
for name in basic profile email roles groups; do
  if printf '%s\n' "$current" | grep -qx "$name"; then
    ok "attached: $name"; continue
  fi
  scope_id=$(scope_id_of "$name")
  if [ -z "$scope_id" ]; then warn "skip, no such scope: $name"; continue; fi
  # `-n` is a no-merge PUT; this endpoint exposes no GET, so a merging update fails.
  kc update "clients/$client_id/default-client-scopes/$scope_id" -r "$REALM" -n >/dev/null \
    || die "failed to attach '$name' (scope id $scope_id)"
  ok "attached: $name"
done

# --- verify against the server -------------------------------------------
# The check re-reads the client, not the loop's own bookkeeping. An earlier version
# reused a helper that had already been proven wrong and reported success while
# changing nothing.
log "verification"
final=$(attached_names)
printf '%s\n' "$final" | sed 's/^/      /'

missing=""
for name in basic profile email roles groups; do
  printf '%s\n' "$final" | grep -qx "$name" || missing="$missing $name"
done
[ -z "$missing" ] || die "still not attached:$missing"

for pair in profile:preferred_username profile:full_name email:email email:email_verified; do
  scope=${pair%%:*}; mapper=${pair#*:}
  mapper_names "$scope" | grep -qx "$mapper" || die "mapper '$mapper' missing on scope '$scope'"
done
log "all required scopes and mappers are in place"

cat <<'NOTE'

Retry the login at https://dsh.local/ in a private window.

If the next error is 403 "not in group":
  - workspace-owner must be a member of the group dsh-users;
  - the groups mapper must have Full group path = Off, or the claim is /dsh-users
    and does not match allowed_groups = ["dsh-users"].
NOTE
