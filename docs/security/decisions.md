# Architecture decisions — secure access

One decision per record. Each states the context, the choice, what it costs and
what would make us revisit it. Records are append-only: a superseded decision
stays, marked `Superseded by ADR-N`.

Status values match the roadmap: NOT_STARTED, IN_PROGRESS, IMPLEMENTED,
TESTED, VERIFIED, BLOCKED.

---

## ADR-1 — The container is the security boundary, not an in-process policy

**Status:** Accepted (VERIFIED by source audit)

**Context.** DSH 0.2.1-rc.3 contains an authorisation seam
(`@deepseek-ai/dsh-api-remote-access`) with roles, resource bindings and
per-method decisions, and a `Peer` carries a `principal`. It is tempting to read
that as multi-tenancy. The audit shows it is not: the only declared principal is
`{ kind: 'owner' }`, every authenticated browser connection shares one
`browserPeer`, and `bash` runs with the process's own authority. Sessions,
credentials, profiles, workspace registry and MCP connections all live in one
`$DSH_HOME`.

**Decision.** Isolation between people is achieved by **separate processes**
(containers), each with its own `$DSH_HOME`, workspace and credentials. We do not
attempt multi-tenant policy inside one DSH process.

**Consequences.** Each user costs a container and its memory. In exchange, an
authorisation bug cannot cross a user boundary, and prompt injection cannot reach
another person's mail.

**Revisit if** upstream ships per-user principals with per-user homes and a
supported external-authentication mode; even then, shell access would still
argue for container isolation.

---

## ADR-2 — One product, one identity, one instance per user

**Status:** Accepted

**Context.** The owner wants one address and one corporate login for colleagues
later, without a shared session.

**Decision.** The product surface is unified: one hostname pattern, one Keycloak
realm, one gateway. Underneath, routing is identity-aware and each identity maps
to its own Harness instance with its own home, workspace and mail credentials.
Phase 1 implements the single-user case of exactly this shape, so phase 3 adds
instances rather than re-architecting.

**Consequences.** The gateway must understand identity from day one, even while
it serves one person. That is a deliberate cost paid early to avoid a rewrite.

**Revisit never** unless DSH gains genuine in-process multi-tenancy (ADR-1).

---

## ADR-3 — Keycloak authenticates; it does not authorise data access

**Status:** Accepted

**Context.** A common misreading is that adding SSO makes an application
multi-user. It does not: SSO proves who is calling, not which rows they may read.

**Decision.** Keycloak's only job is authentication plus group membership. Data
authorisation is enforced by (a) the gateway's allowlist of `(issuer, sub)` and
(b) the per-user container boundary. A user passing Keycloak and failing the
allowlist gets 403 and never reaches DSH.

**Consequences.** Two places to change when adding a person (Keycloak group, and
the gateway allowlist). Accepted: a single switch is a single mistake away from
granting everyone.

---

## ADR-4 — Allowlist on a stable identifier, never on an email domain

**Status:** Accepted

**Context.** Domain-wide admission (`--email-domain=corp.example`) admits every
employee, including service accounts and future hires.

**Decision.** Admission requires an exact match on the stable pair
`(issuer, sub)`. `sub` is what oauth2-proxy puts into its session `User` claim by
default (`oidcUserClaim = "sub"`), so the identity carried to the gateway is
stable across email changes and renames. Email is treated as a display attribute
only. Where a group is used instead, membership must be confirmed by the IdP
(`--allowed-group` with a group-membership mapper), never inferred from a name.

**Consequences.** Onboarding a colleague is a deliberate edit. `sub` values are
not human-readable, so the allowlist carries a comment with the person's name.

**Revisit if** the corporate IdP cannot expose `sub` (it always can) or requires
group-only authorisation; then group membership becomes the primary key, still
verified server-side.

---

## ADR-5 — DSH cookie lifetime is capped in phase 1

**Status:** Accepted (VERIFIED experimentally)

**Context.** A DSH browser cookie lives `cookieMaxAgeDays`, default 30 days. It
is independent of Keycloak: removing a user from a group does not invalidate it.
For a single-owner instance a 30-day bearer token is a large blast radius.

**Decision.** Phase 1 sets `cookieMaxAgeDays` to a short value (default **1**
day) through a profile override, and revocation includes rotating the DSH signing
secret. Both are documented procedures, not assumptions.

**Consequences.** The owner re-authenticates daily through Keycloak (fast, SSO).
Restart-based revocation is heavy but correct.

**Verified.** On the installed binary: with `cookieMaxAgeDays: 1`, a cookie
minted with a 2-day lifetime is rejected (401), and `--trusted-host` still works
because the override restates `trustedHosts`.

**Revisit in phase 3**, where each user's instance can use a longer lifetime
because the container boundary — not the cookie — carries the isolation.

---

## ADR-6 — Only the gateway is published; DSH stays private

**Status:** Accepted

**Context.** DSH can execute code. Its own documentation warns that neither
`--public-url` nor the Host/Origin fence protects the port, and rejects
`--host 0.0.0.0`.

**Decision.** DSH binds a loopback or private interface inside its own network;
only `nginx` publishes a port, on one concrete address, with TLS. Every other
service (DSH, Gmail MCP, IMAP MCP, Keycloak, PostgreSQL, oauth2-proxy) has no
published port.

**Consequences.** Two-network design: an `edge` network between nginx,
oauth2-proxy and DSH, and an internal-only network for the rest. The owner must
supply a TLS certificate and a DNS name.

**Revisit never.**

---

## ADR-7 — The gateway mints the DSH cookie; the launch token never reaches a browser

**Status:** Accepted (VERIFIED experimentally)

**Context.** DSH authenticates browsers with a per-process launch token printed
at startup and exchanged for a signed cookie. Passing that token to every visitor
would give every visitor the same session — exactly what must not happen. The
alternatives were: (a) hand the token to the browser, (b) patch DSH, (c) find a
supported seam.

The audit found the seam. The cookie is `HMAC-SHA256(secret, body)` where `secret`
is the 32-byte `client-connection/browser-session` credential record in
`$DSH_HOME/.credentials.yaml`, and `body` is a base64url JSON payload of
`{version, authority, issuedAt, expiresAt}` with the cookie name
`dsh-auth-<sha256(authority)>`. DSH **reads** this record at activation and
generates it only when absent.

**Decision.** A small gateway component, after oauth2-proxy has authenticated the
request and the allowlist has matched, mints the DSH cookie for the exact
authority and sets it on the response. The signing secret is provisioned on the
host, shared read-only with both DSH and the gateway, and never leaves them. The
launch token is never printed to a browser and never appears in a URL.

**Consequences.** The gateway becomes security-critical: it holds the cookie
signing secret. It must therefore be small, auditable, and reachable only from
nginx. The secret must be rotated as part of revocation.

**Verified.** On the installed binary: a cookie minted offline from the stored
secret was accepted (200); a cookie minted for another authority was rejected
(401); an expired cookie and an over-long lifetime were rejected (401); a
pre-seeded secret was honoured rather than overwritten; WebSocket upgrade with a
minted cookie returned 101, without one 401.

**Revisit if** upstream ships a supported external-authentication mode, making
the minting unnecessary.

---

## ADR-8 — Phase 1 is explicitly single-owner and must not be reused as multi-user

**Status:** Accepted

**Context.** The gateway mints a cookie for "the" DSH instance. If two people
pass the allowlist, they share one home: one sessions list, one mail set, one
workspace.

**Decision.** Phase 1 admits exactly one `(issuer, sub)`. The allowlist parser
refuses more than one entry unless a future flag explicitly enables multi-instance
routing. Documentation states the limitation wherever the gateway is described.

**Consequences.** Adding a second colleague requires phase 3, not a config edit.
This is a feature: it makes the unsafe state hard to reach by accident.

**Revisit in phase 3**, when routing is per identity and the allowlist grows.

---

## ADR-9 — Keycloak is separate from the Harness compose project

**Status:** Accepted

**Context.** Identity infrastructure and the workload have different upgrade
cadences and different blast radii. Mixing them means a Harness change can log
everyone out, or a Keycloak upgrade can break the workspace.

**Decision.** Keycloak and PostgreSQL live in `deploy/identity/compose.yaml`, a
separate project with its own network, its own volumes and its own upgrade path.
The Harness deployment lives in `deploy/single-user/`. They share only the OIDC
issuer URL and the client secret.

**Consequences.** Two `docker compose` invocations, two `.env` files. Accepted for
independent lifecycle.

**Revisit never.**

---

## ADR-10 — Integrations and credentials stay per-instance

**Status:** Accepted

**Context.** Sharing a Gmail or IMAP bridge across users is the fastest way to
leak one person's mail to another.

**Decision.** Every bridge token, OAuth file and account list is minted and
mounted per instance. Phase 1 keeps today's single-owner paths unchanged; phase 3
parameterises the same layout by user id.

**Consequences.** No shared volumes between users, ever. The existing
`bootstrap-integrations.cjs` mechanism already writes tokens per `DSH_HOME`, so it
is reused, not replaced.

**Revisit never.**

---

## ADR-11 — Deployment files live in `deploy/`, never in `scripts/` or `docs/`

**Status:** Accepted (owner decision)

**Context.** The agent's container mounts only `docs/`, `scripts/`,
`integrations/`, `plugins/` and a few files read-write; the repository root is
read-only for it. The owner decided the deploy configuration is a first-class
directory.

**Decision.** `workspace-core/deploy/` holds `identity/` and `single-user/`. The
owner creates the directory on the host; the agent never writes deployment
configuration into `scripts/` or `docs/` as a workaround. Documentation stays in
`docs/security/`.

**Consequences.** The Harness container needs the bind mount
`./deploy:/workspace/core/deploy` so the agent can write deployment files
directly. The owner added it to the `harness` service volumes in `compose.yaml`;
it takes effect after that service is recreated (`docker compose up -d harness`).
Until then the directory is outside the agent's writable set and files would
have to be prepared elsewhere and moved by hand.

**Revisit never.**

---

## ADR-12 — The gateway holds the signing secret and nothing else

**Status:** Accepted (reviewed, offline-tested)

**Context.** Minting a DSH cookie requires the harness signing secret. The obvious
implementation mounts `dsh-home` and reads the credentials file. That would give
the gateway read access to the model API keys, the MCP bridge tokens and every
session transcript — a front-door component holding the entire vault.

**Decision.** The gateway mounts exactly two files as Docker secrets: the 32-byte
cookie secret and the nginx shared secret. It mounts no volume, no home
directory, no OAuth material and no workspace. It runs `read_only`,
`cap_drop: ALL`, `no-new-privileges`, with memory and pid limits.

**Consequences.** A gateway compromise yields the ability to mint a cookie for an
allowlisted subject — serious, but it does not disclose mail, sessions or the
model key. The cost is operational: the secret must be copied to the host and
kept in sync with DSH, which the deployment guide turns into an explicit,
verifiable step.

**Revisit if** DSH ships a supported external-authentication mode, at which point
the gateway disappears entirely.

## ADR-13 — Header hygiene is one included file, never repeated per location

**Status:** Accepted (empirically justified)

**Context.** The first version cleared client-supplied identity headers at nginx
server level. nginx does not inherit `proxy_set_header` into a location that
declares any of its own, so the clears were silently discarded in the application
location — the only place they mattered. A client-supplied `Authorization` and
`X-Forwarded-User` reached the upstream, verified on nginx 1.26.3.

**Decision.** All clears live in `deploy/single-user/nginx/proxy-hygiene.conf`,
included by every proxying location. The server block deliberately sets no
`proxy_set_header` at all, so the include is the single mechanism. The offline
suite parses locations and fails if any proxying location lacks the include.

**Consequences.** A new location must remember one line. That is enforced by a
test rather than by review, and the test was mutation-checked: removing the
include from one location fails the suite.

**Revisit never**; this is an nginx semantic, not a preference.

## ADR-14 — The gateway is version-coupled to DSH and that is a release gate

**Status:** Accepted

**Context.** The cookie format (`HMAC-SHA256` over a JSON body, name
`dsh-auth-<sha256(authority)>`, 32-byte secret) is an implementation detail of
`dsh-client-connection`, not a published contract. The gateway reproduces it.

**Decision.** Treat the coupling as an explicit release gate: every DSH upgrade
re-runs `deploy/tests/gateway.test.js` against the new image, including the two
contract tests that present a gateway-minted cookie to a real binary. A mismatch
fails loudly (401), never quietly.

**Consequences.** A DSH upgrade can break login until the suite is re-run. That is
accepted, because the alternative — trusting an unpublished format — fails
silently and only in production.

**Revisit if** upstream publishes an external-authentication mode or a documented
session API.

## ADR-15 — The shared secret is opaque; the cookie secret is canonical base64url

**Status:** Accepted

**Context.** The first gateway implemented validated both secret files as
base64url. That rejected legitimate random values for the nginx shared secret
(base64 containing `+` or `/`), forcing operators to weaken generators or debug a
confusing start-up failure found during the local end-to-end run.

**Decision.** Only the cookie secret is canonical base64url with an exact decoded
length, because two spellings there would mean two different HMAC keys. The shared
secret is an opaque string, required only to be non-empty and at least 32
characters, and compared in constant time.

**Consequences.** The two secrets have different validation rules, which is
documented at the reading function so a future reader does not "unify" them.

**Revisit never.**

---

## ADR-16 — One shared origin for Keycloak, with TLS on Keycloak itself

**Status:** Accepted (implemented, tested offline)

**Context.** The lab first used `http://127.0.0.1:8443` as the issuer. Inside a
container, `127.0.0.1` is that container, so oauth2-proxy could not reach Keycloak
at all, and "fixing" it by pointing the browser at one origin and the proxy at
another breaks the OIDC issuer check: the `iss` in the discovery document must
equal the URL the client was configured with, character for character.

The tempting workarounds are all unacceptable: disabling issuer verification,
skipping TLS verification, or publishing Keycloak on a network address.

**Decision.** Every component uses **one** origin: `https://keycloak.local:8443`.

- On Windows, `keycloak.local` resolves to `127.0.0.1` via the hosts file.
- Inside Docker, `keycloak.local` is a **network alias** of the Keycloak container
  on the shared `edge` network, so oauth2-proxy reaches it by name.
- Keycloak terminates TLS itself with a certificate for `keycloak.local`, signed
  by a local root CA that the host trusts and that oauth2-proxy trusts via
  `provider_ca_files`.

**Consequences.** The issuer is identical on every side, so no verification is
relaxed and no hostname rewriting is needed. The cost is two host-side
prerequisites, both requiring elevation once: import the root CA, and add two
hosts entries. The corporate migration is then a pure rename: real DNS, a real
certificate, the same configuration shape.

**Revisit never**; the alternative is disabling verification, which this project
forbids.

## ADR-17 — Local lab names, never the corporate placeholders

**Status:** Accepted

**Context.** The templates shipped `dsh.corp.example` and `id.corp.example`. These
do not resolve anywhere, so a "working" local test was impossible, and a developer
who made them work by editing `/etc/hosts` would then be testing a name that the
corporate deployment does not use either.

**Decision.** Templates default to `dsh.local` and `keycloak.local`, which are
explicitly lab names. The corporate migration replaces exactly three values —
`KC_HOSTNAME`, `DSH_HOSTNAME`, `OIDC_ISSUER_URL` — and nothing else. The env test
fails if a template reverts to a `*.corp.example` placeholder, so the difference
between "configured" and "pretending" stays visible.

**Consequences.** A local test proves the shape of the deployment, not the
corporate domain. That distinction is recorded in every status table.

**Revisit never.**

## ADR-18 — Admission is a group claim plus a subject check, never an email file

**Status:** Accepted (corrects a design error)

**Context.** The design assumed `authenticated_emails_file` enforces the subject
allowlist. It does not: oauth2-proxy calls `p.Validator(session.Email)`, so the
file is matched against the **email address**. A `sub` written there matches
nothing, which means it denies nobody — a control that looks present and enforces
nothing is worse than no control, because it stops further review.

**Decision.** Two gates, both verified:

1. `allowed_groups = ["dsh-users"]` on oauth2-proxy. Keycloak asserts membership in
   the `groups` claim; a non-member is refused at the proxy, before nginx proxies
   anything. The group name must exactly match the mapper output, which is
   `dsh-users` (no leading slash) because the realm uses `full.path=false`.
2. `GATEWAY_ALLOWED_SUBJECTS` on the gateway: the exact OIDC `sub` is compared
   before any cookie is minted.

The email file is not configured at all, because pointing it at a missing file
makes oauth2-proxy exit at start-up (`logger.Fatalf`), and pointing it at our
subject list would look like a working control.

**Consequences.** Denying a colleague requires either group removal (immediate, at
the IdP) or a subject edit plus a gateway restart. Both are explicit. The subject
is never an email, so a rename cannot move access.

**Revisit never.**

## ADR-19 — The realm import must never be able to destroy a live realm

**Status:** Accepted (critical fix)

**Context.** `--import-realm` runs the directory import on **every** start while
the import directory is configured. Keycloak's default strategy is
`OVERWRITE_EXISTING`, which removes the existing realm — users, MFA enrolments, the
client secret — before re-importing the template. Verified in 26.8.2
(`DirImportProviderFactory` default, `ImportUtils.importRealm` removing the realm).
A restart of the identity project would therefore have silently reset the owner's
account and wiped the MFA enrolment.

**Decision.** Pin `--spi-import--dir--strategy=IGNORE_EXISTING` in the compose
command, so a restart is a no-op once the realm exists. The env template defaults
the same value, and `check-env-templates.sh` fails if either is missing.

**Consequences.** Re-importing a changed template into an existing realm now
requires deleting the realm deliberately. That is the correct direction: a
destructive operation must be chosen, not inherited from a default.

**Revisit never.**

---

## ADR-20 — Lab prerequisites live in an overlay; the base file must stay startable

**Status:** Accepted (corrects a near-miss)

**Context.** Phase 1B needed three things in `deploy/identity/compose.yaml`: TLS
material mounted from the host, an external `edge` network, and an HTTPS listener.
Putting them in the base file would have made the owner's next ordinary
`docker compose up -d` fail — the certificates do not exist yet and the network has
not been created. A preparation step must never break the working installation.

**Decision.** The base file keeps working exactly as before. Everything the lab
needs goes into `deploy/identity/compose.lab.yml`, applied as an additional `-f`.

One thing is deliberately the exception: the `IGNORE_EXISTING` import strategy
stays in the **base** file. It is not a lab nicety, it is protection for the realm
that already exists — a restart without it can delete users, MFA enrolments and the
client secret (ADR-19). Protection belongs where it applies, not where it is
convenient.

**Consequences.** Two commands instead of one while testing SSO. In exchange, the
owner can enable and disable the lab without touching a working project, and
`check-security.sh` now fails if the base gains a required TLS path or an external
network.

**Revisit never.**

## ADR-21 — The lab repository does not fork into two compose files per project

**Status:** Accepted

**Context.** Splitting `deploy/single-user` the same way as identity was
considered and rejected: that project is *itself* opt-in, has no working
predecessor to protect, and is not started by anyone by accident. Splitting it
would double the file count for no safety gain.

**Decision.** Only `deploy/identity` gets an overlay, because only it has a
running installation behind it. `deploy/single-user` stays a single compose file.

**Consequences.** The rule is "an overlay exists where a working service must
survive the preparation", not "every project gets a lab variant".

**Revisit never.**

---

## ADR-22 — `email_domains = ["*"]` is mandatory plumbing, not an admission rule

**Status:** Accepted (corrects a design error found at activation)

**Context.** Phase 1B removed `authenticated_emails_file` because it matches the
email address, not the `sub` (ADR-18), and left `email_domains` empty. oauth2-proxy
then refused to start: `pkg/validation/options.go` requires at least one of
`email_domains`, `authenticated_emails_file` or `htpasswd_file`, with the message
*"missing setting for email validation"*. The proxy crash-looped.

**Decision.** Set `email_domains = ["*"]`. Verified in `pkg/validator.go`: a
literal `"*"` sets `allowAll = true` and skips domain matching entirely, so it
admits nobody by email — it only satisfies the start-up requirement. Admission
remains: `allowed_groups = ["dsh-users"]` at the proxy, and
`GATEWAY_ALLOWED_SUBJECTS` at the gateway.

The tempting alternatives are worse. A concrete corporate domain would look
tighter while being misleading: it denies nobody who matters and breaks legitimate
users whose email lives elsewhere.

**Consequences.** The config contains a wildcard that a reviewer will notice, so
the reason is written next to it in the file and repeated here. Two tests fail if
it is changed to a concrete domain or removed.

**Revisit if** upstream makes the email setting optional for group-only admission.

## ADR-23 — An empty HSTS directive is a valid state, never a missing variable

**Status:** Accepted

**Context.** The nginx entrypoint validated required variables by testing for
non-empty values, and `DSH_HSTS_DIRECTIVE` was in that list. Since HSTS is
deliberately off until HTTPS is verified, the correct configuration made the
container refuse to start: *"required variable DSH_HSTS_DIRECTIVE is empty"*. The
check rejected the safe state it was meant to protect.

**Decision.** Remove HSTS from the mandatory list. An empty value renders as a
blank line, which nginx accepts, so "not configured" and "deliberately off" behave
the same. In its place the entrypoint validates that both port variables are
numeric, so a typo produces a clear message rather than an nginx port error.

**Consequences.** Enabling HSTS later is a one-line change with no other effect,
and its absence can never block start-up.

**Revisit never.**

---

## ADR-24 — `port_in_redirect off` whenever the published port differs from the listen port

**Status:** Accepted (critical fix, reproduced on nginx 1.26.3)

**Context.** The nginx container listens on 8443, and Docker publishes it as 443.
nginx's `port_in_redirect` defaults to `on`, which makes it rewrite a *relative*
redirect into an absolute URL that includes the port it listens on:

```text
return 302 /oauth2/start?rd=...
   -> Location: https://dsh.local:8443/oauth2/start?rd=...
```

The browser follows that to port 8443 — which is Keycloak, not nginx — and
Keycloak answers "We are sorry... Page not found" because the path belongs to the
other service. The failure looks like an OIDC problem and is actually a port
rewrite.

Reproduced in isolation: with the directive absent, nginx emitted
`https://dsh.local:18443/target`; with it, `https://dsh.local/target`.

**Decision.** Set `port_in_redirect off` in the HTTPS server block. This is
required for any deployment where the published port differs from the listen port,
which is the normal case behind a proxy or a port mapping.

**Consequences.** Redirects carry only the authority the browser used, which is
also what the DSH cookie binding and the OIDC redirect URI expect. A test fails if
the directive is removed.

**Revisit never**; it is a correctness requirement, not a preference.

---

## ADR-25 — A realm template that ships `clientScopes` must request the built-ins

**Status:** Accepted (critical fix)

**Context.** Keycloak creates its built-in client scopes (`basic`, `profile`,
`email`, `roles`, …) only when the imported representation has no `clientScopes`
array, or when the realm attribute `CreateDefaultClientScopes` is `"true"`
(`RealmManager.isCreateDefaultClientScopes`). Our template supplied a `clientScopes`
array for the custom `groups` scope and did not set the attribute, so none of the
built-ins were created.

The client still declared all five as its default scopes. Keycloak's import then
logged one warning per missing scope — `"Referenced client scope 'profile' doesn't
exist"` — and continued. The realm came up looking healthy, the Admin Console showed
no error, and only the login failed:

```text
error=invalid_scope
error_description=Invalid scopes: openid email profile groups
```

That message prints the **whole** requested scope, not the rejected part
(`AuthorizationEndpointChecker`: `"Invalid scopes: " + request.getScope()`), so it
suggested everything was wrong while in fact `groups` existed and only the
built-ins were absent.

**Decision.** Set `attributes.CreateDefaultClientScopes = "true"` in the template,
and keep a test that fails if a template ships `clientScopes` without it. For realms
already created, `deploy/identity/scripts/fix-missing-client-scopes.sh` restores
the missing scopes by copying Keycloak's own definitions from a throwaway realm —
hand-written mappers drift (the `profile` scope alone carries fourteen) and a wrong
mapper yields a token without the needed claim.

**Consequences.** A new realm import is complete. An existing realm needs the
repair script once, because `IGNORE_EXISTING` correctly refuses to overwrite it.

**Revisit never.** This is a property of Keycloak's import, not a preference.

## ADR-26 — Realm template changes never reach an existing realm; that is by design

**Status:** Accepted

**Context.** Three separate defects in this phase (missing default scopes, the
`groups` claim format, the redirect URI) had the same shape: the tracked template
was correct, the running realm differed, and nothing reported the divergence. This
is a direct consequence of ADR-19: the import strategy must not overwrite a live
realm, so template edits are inert for an installation that already exists.

**Decision.** Treat the template as the definition of a NEW installation, never as
a migration mechanism. Every change to it gets a matching operational step in the
deployment guide and, where the API allows it, a small repair script under
`deploy/identity/scripts/`. Verification is always against the live realm through
`kcadm`, not against the file.

**Consequences.** Two artefacts to keep in step: the template and the repair
script. Accepted, because the alternative is auto-overwriting realms, which
destroys users and MFA.

**Revisit if** Keycloak ships declarative realm reconciliation.

---

## ADR-27 — PowerShell scripts in this repository are ASCII with a UTF-8 BOM

**Status:** Accepted

**Context.** A repair script failed to run on Windows with cascading parser
errors — `Непредвиденная лексема`, `В строке отсутствует завершающий символ` —
because PowerShell 5.1 decodes a `.ps1` without a BOM using the local ANSI code
page. Two em dashes in comments became mojibake that broke string literals, and the
failure pointed at unrelated lines. Diagnosing that costs more than the defect.

**Decision.** Every `.ps1` file here is pure ASCII with a UTF-8 BOM. Comments use
hyphens, not typographic dashes. A test reads the bytes and fails on a missing BOM
or any non-ASCII byte after it.

**Consequences.** No typographic punctuation in PowerShell comments — a small loss
for a whole class of Windows failure removed. Human-readable markdown keeps its
punctuation; only scripts are constrained.

**Revisit never** unless the repository drops Windows PowerShell 5.1 support.

---

## ADR-28 — Operational commands must be verified in the shell the owner uses

**Status:** Accepted

**Context.** The owner works in Windows PowerShell. Four documented commands in
this project failed there for shell-syntax reasons, not for real problems:

| Idiom | PowerShell behaviour |
|---|---|
| `Resolve-DnsName a, b` | a comma is an argument list in bash, a syntax error here |
| `sh -s < file` | `The '<' operator is reserved for future use` |
| heredoc `<<EOF` | not supported before PowerShell 7 |
| `--`-prefixed arguments through a helper function | re-tokenised, so the call silently changed shape |

Each failure looked like a defect in the deployment rather than in the
documentation, which is the expensive kind of wrong: the owner cannot tell whether
their system or the instructions are broken.

**Decision.** Every command in `docs/` and in script headers must be runnable in
Windows PowerShell 5.1 unless the text explicitly says "from bash". Prefer
copy-then-exec over redirection, and explicit `-Command` arguments over heredocs.
A test scans the guide and the repair script for the redirection idiom without a
bash caveat.

**Consequences.** Slightly more verbose instructions. In exchange, a command either
works or fails for a reason the owner can act on.

**Revisit never** while the deployment target is Windows.

---

## ADR-29 — Verification must come from the server, never from the script's own calls

**Status:** Accepted (critical fix)

**Context.** A repair run printed `present: basic`, `present: profile`, `present:
email`, `present: roles` and `attached: basic` … `attached: groups`, then finished
with "Done". The realm had not changed at all. Two independent bugs combined:

1. The lookup used `kcadm get client-scopes -q name=X`. The admin endpoint is
   `ClientScopesResource.findAll()` and takes **no** query parameters, so the filter
   was silently ignored and every scope was returned. A check for `"id"` anywhere in
   that output therefore always succeeded.
2. The JSON parser joined all lines before splitting objects. With one field per
   line, that put several objects on one line and a line-oriented reader kept only
   the last, so a scope present in the realm appeared absent.

Neither bug was visible in the output: the script reported the state it believed,
not the state the server held.

**Decision.** Two rules for operational scripts here:

1. **Verify against the server at the end.** After changing anything, re-read the
   authoritative collection and exit non-zero if the intended state is not there.
   The final check must not reuse the same helper that performed the change.
2. **Never trust a convenience filter.** If the endpoint does not document the
   parameter, assume it is ignored. Read the full collection and match exactly.

**Consequences.** Slightly more output and a second round-trip. In exchange, a
script either achieves the state or fails loudly, instead of reporting work it did
not do. Tests assert both the final verification and the absence of unsupported
filters.

**Revisit never.** A silent "success" is worse than an error, because it stops the
owner from looking.

---

## ADR-30 — Repair scripts must run with the image's own tools, not the host's

**Status:** Accepted (critical fix)

**Context.** The scope-repair script was developed against a normal Linux shell and
used `awk`. Run inside the Keycloak container it failed on every lookup:

```text
/tmp/fix.sh: line 101: awk: command not found
Created new client-scope with id '...'      <- scopes were created
==> ensuring protocol mappers                <- mappers and bindings were not
```

The image is `ubi9-micro`: a JVM, busybox-style `sh`, and very little else. No
`awk`, no `python3`, no `jq`, no `perl`. The result was worse than a clean failure
because it created four scopes and then stopped: the realm was half-repaired, which
looks like progress.

Three consecutive versions of this script had the same root cause — assuming tools
the runtime does not have (python3, then awk), and assuming an API behaviour the
endpoint does not have (`-q name=`).

**Decision.** Operationally, a script that runs inside a container may only use
tools that image is known to ship. Here that is `sh`, `sed`, `cut`, `grep`, `tr`
and `kcadm` itself. Data is taken via `kcadm --format csv --noquotes`, which is
plain text, so no JSON parser is needed at all. A test parses the script and fails
on `awk`, `python3`, `perl` or `jq` in any executable line.

**Consequences.** Slightly more verbose data handling. In exchange, the script's
dependencies are a documented, tested set rather than whatever the author's machine
happened to have.

**Revisit never** while the deployment uses this image. If a future image ships a
fuller userland, relaxing this is a deliberate decision with a test change.

---

## ADR-31 — Never drop the first CSV row on faith

**Status:** Accepted

**Context.** A reader stripped the first line of `kcadm --format csv` output,
assuming it was always a header. Whether kcadm emits a header depends on the build
and the endpoint, so on a build that does not, that line is the first real record —
silently lost.

**Decision.** Readers are header-agnostic: they compare field values and skip a line
only when the values read as header labels (for example an `id` column equal to the
literal `id`). No reader removes line 1 unconditionally.

**Consequences.** One extra comparison per line, and correctness regardless of the
build's header behaviour. The alternative fails in the worst way: a scope that
exists looks absent, so the script tries to create a duplicate or reports a state
it did not verify.

**Revisit never.**

---

## ADR-32 — A repair script authenticates itself from the container's own environment

**Status:** Accepted

**Context.** The scope-repair script required a manual `kcadm config credentials`
first. kcadm caches a token that expires after 30 minutes, so the same script that
worked an hour earlier refused to run — and the failure looked like a broken
script, not an expired session. Requiring a hand-typed login before every run also
invites pasting the admin password into a shell where it is captured by history.

**Decision.** The container already holds `KC_BOOTSTRAP_ADMIN_USERNAME` and
`KCRAW_BOOTSTRAP_ADMIN_PASSWORD`, supplied by compose from `deploy/identity/.env`.
The script uses them to re-authenticate when its session is gone, person and password
passed only as arguments to `kcadm`, with stdout and stderr discarded so nothing can
land in a log. If they are absent, it fails with the exact command to run.

**Consequences.** The script is self-sufficient and idempotent across time. The
admin password exists inside the container's environment, which it already did — the
script does not widen that exposure, and a test asserts the password never reaches a
diagnostic or an unredirected command.

**Revisit if** the admin account is rotated to something the container is not given,
at which point the manual path documented in the header applies again.

---

## ADR-33 — A `set -e` script must not end a helper on a failing test

**Status:** Accepted (critical fix)

**Context.** The repair script stopped mid-run with no message at all:

```text
==> ensuring protocol mappers
(exit 1, nothing else)
```

The cause was in a helper whose pipeline ended with `[ "$name" = "$1" ] && printf
...`. When the last row did not match, that command returned 1, and `set -e` ended
the script. A silent exit between two log lines is the worst failure shape: it looks
like a hang, a truncation, or an infrastructure problem, and it gives the owner
nothing to act on.

**Decision.** Three rules for scripts running with `set -e` here:

1. A helper that produces a filtered list ends with an explicit `return 0`.
2. Grep pipelines that may legitimately match nothing end with `|| true`.
3. A bare `[ ... ] && action` statement never appears outside an `if`; the `if`
   consumes the status, a bare statement propagates it.

A test parses the script and fails on a violating pattern, and the test itself was
narrowed once: it first flagged `if [ ] && [ ]`, which is safe, and would have
taught a future reader to disable it.

**Consequences.** Slightly more verbose conditions. In exchange, a failure either
reports itself or does not happen, and a partial run cannot look like a silent hang.

**Revisit never.**

---

## ADR-34 — Header assumptions are banned; label detection is by value

**Status:** Accepted (supersedes the narrower rule in ADR-31)

**Context.** ADR-31 said a reader must not drop line 1 assuming a header. The rule
was applied to the scope readers but not to the client lookup, which still began
with `sed 1d`. For `clients -q clientId=...` kcadm returns a single row and no
header, so that line removed the only match:

```text
==> attaching scopes to 'dsh-single-user'
fix-scopes: fatal: client 'dsh-single-user' not found in realm 'personal-ai'
```

The client existed; the lookup had deleted it.

**Decision.** No reader in an operational script may remove line 1. A header row is
recognised by its values — an `id` column reading `id`, a `name` column reading
`name` — and skipped on that basis alone. Every CSV reader in the script follows this,
and a test rejects `sed 1d` outright.

**Consequences.** One extra comparison per row, and lookups behave the same whether
or not the build prints a header. The narrower earlier rule is superseded: a
per-reader exception is what let this class of bug survive.

**Revisit never.**

---

## ADR-35 — A token claim can block a login even when every policy looks right

**Status:** Accepted (found during the first real login)

**Context.** The first successful SSO attempt ended in a bare
`403 You do not have permission to access this resource`. Every control appeared
correct: the client had the right scopes, the group claim carried `dsh-users`, `sub`
matched the allowlist, and TLS and the issuer agreed. The ID token showed why:

```json
{ "groups": ["dsh-users"], "email_verified": false }
```

oauth2-proxy refuses a session whose ID token says the email is unverified
(`providers/provider_data.go`, `ErrEmailNotVerified`). The realm template sets
`verifyEmail: false` and configures no SMTP, so nothing ever set the flag, and the
failure surfaced as a generic permission error with no mention of email.

**Decision.** Two changes:

1. Provisioning a user now sets `Email verified` on, and the deployment guide says
   why. For a corporate IdP this is unnecessary — the IdP asserts it — but a
   self-hosted lab realm with no SMTP must set it deliberately.
2. Do not "fix" this with `insecure_oidc_allow_unverified_email`. That disables the
   check for every user and turns a real signal into silence. Marking the account
   verified is narrower and keeps the check meaningful.

**Consequences.** One more step when creating a user, and a documented reason so it
is not skipped. The general lesson is recorded too: a 403 from the proxy is not
always about the group gate — read the token before changing configuration.

**Revisit if** the lab realm gains SMTP and real verification, at which point the
flag is set by the flow rather than by hand.
