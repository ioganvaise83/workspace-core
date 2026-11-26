'use strict';

/**
 * Structural validation of the compose files and templates.
 *
 * Docker is not available inside the agent container, so `docker compose config`
 * cannot run here. This test parses the YAML and asserts the properties that
 * matter for safety, which is a different (and stricter) question than "would
 * compose accept it". It is NOT a substitute for running `docker compose config`
 * on the VM: the report says so explicitly.
 *
 * Run: node --test deploy/tests/compose.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Resolve the parser from the DSH installation: the repository has no
// package.json of its own, and adding one for a test would be disproportionate.
function loadYaml() {
  const candidates = [
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/yaml/dist/index.js',
    'yaml',
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* keep trying */
    }
  }
  throw new Error('no YAML parser available');
}

const YAML = loadYaml();
const ROOT = path.resolve(__dirname, '..', '..');
const IDENTITY = path.join(ROOT, 'deploy/identity/compose.yaml');
const SINGLE = path.join(ROOT, 'deploy/single-user/compose.yaml');
const BASE = path.join(ROOT, 'compose.yaml');

function load(file) {
  return YAML.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Parseability
// ---------------------------------------------------------------------------

test('identity compose parses', () => {
  const doc = load(IDENTITY);
  assert.ok(doc.services, 'has services');
  assert.ok(doc.services.postgres, 'has postgres');
  assert.ok(doc.services.keycloak, 'has keycloak');
});

test('single-user compose parses', () => {
  const doc = load(SINGLE);
  assert.ok(doc.services, 'has services');
  for (const name of ['nginx', 'oauth2-proxy', 'gateway']) {
    assert.ok(doc.services[name], `has ${name}`);
  }
});

test('base compose still parses and keeps its services', () => {
  const doc = load(BASE);
  assert.ok(doc.services.harness, 'harness present');
  assert.ok(doc.services['gmail-mcp'], 'gmail present');
  assert.ok(doc.services['mail-imap-mcp'], 'mail-imap present');
});

// ---------------------------------------------------------------------------
// Exposure
// ---------------------------------------------------------------------------

test('no service except nginx publishes a port', () => {
  const single = load(SINGLE);
  for (const [name, service] of Object.entries(single.services)) {
    if (name === 'nginx') continue;
    assert.equal(service.ports, undefined, `${name} must not publish ports`);
  }
  const identity = load(IDENTITY);
  assert.equal(identity.services.postgres.ports, undefined, 'postgres must not publish');
});

test('host services publish no ports', () => {
  const base = load(BASE);
  for (const name of ['gmail-mcp', 'mail-imap-mcp', 'mcp-token', 'mail-token']) {
    assert.equal(base.services[name].ports, undefined, `${name} must not publish ports`);
  }
});

test('nginx publishes only on a configured address, never a wildcard', () => {
  const single = load(SINGLE);
  const ports = single.services.nginx.ports;
  assert.ok(Array.isArray(ports) && ports.length === 1, 'exactly one published port');
  assert.match(ports[0], /^\$\{NGINX_BIND_ADDRESS/, 'address comes from configuration');
  assert.doesNotMatch(ports[0], /^0\.0\.0\.0/, 'must not bind the wildcard address');
});

test('identity keycloak binds loopback by default', () => {
  const identity = load(IDENTITY);
  const ports = identity.services.keycloak.ports;
  assert.ok(Array.isArray(ports) && ports.length === 1);
  assert.match(ports[0], /\$\{KC_BIND_ADDRESS:-127\.0\.0\.1\}/, 'defaults to loopback');
});

// ---------------------------------------------------------------------------
// Privileges
// ---------------------------------------------------------------------------

test('no service mounts the Docker socket', () => {
  for (const file of [IDENTITY, SINGLE, BASE]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /docker\.sock/, `${file} must not mount the Docker socket`);
  }
});

test('no service runs privileged', () => {
  for (const file of [IDENTITY, SINGLE]) {
    const doc = load(file);
    for (const [name, service] of Object.entries(doc.services)) {
      assert.notEqual(service.privileged, true, `${name} must not be privileged`);
    }
  }
});

test('every single-user service drops all capabilities', () => {
  const doc = load(SINGLE);
  for (const [name, service] of Object.entries(doc.services)) {
    assert.ok(Array.isArray(service.cap_drop), `${name} declares cap_drop`);
    assert.ok(service.cap_drop.includes('ALL'), `${name} drops ALL`);
  }
});

test('cap_add, when present, names specific capabilities', () => {
  const doc = load(SINGLE);
  const added = doc.services.nginx.cap_add ?? [];
  assert.ok(!added.includes('ALL'), 'nginx must not re-add ALL');
  assert.ok(!added.includes('SYS_ADMIN'), 'nginx must not request SYS_ADMIN');
  assert.ok(added.length <= 5, 'capability set stays small');
});

test('no-new-privileges is set everywhere', () => {
  for (const file of [IDENTITY, SINGLE]) {
    const doc = load(file);
    for (const [name, service] of Object.entries(doc.services)) {
      const opts = service.security_opt ?? [];
      assert.ok(opts.includes('no-new-privileges:true'), `${name} sets no-new-privileges`);
    }
  }
});

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

test('every secret is a file reference, never an inline value', () => {
  for (const file of [IDENTITY, SINGLE]) {
    const doc = load(file);
    const secrets = doc.secrets ?? {};
    for (const [name, secret] of Object.entries(secrets)) {
      assert.ok(secret.file, `${name} is a file secret`);
      assert.equal(secret.environment, undefined, `${name} is not an environment secret`);
    }
  }
});

test('secret paths are outside the repository or clearly host-provided', () => {
  const doc = load(SINGLE);
  for (const [name, secret] of Object.entries(doc.secrets)) {
    const value = secret.file;
    // Either a variable (set by the owner in .env) or an absolute host path.
    assert.ok(
      value.startsWith('${SECRETS_DIR') || value.startsWith('/'),
      `${name} must come from SECRETS_DIR or an absolute host path, got ${value}`,
    );
  }
});

test('oauth2-proxy config has no inline secret values', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'deploy/single-user/oauth2-proxy/oauth2-proxy.cfg'), 'utf8');
  assert.match(cfg, /client_secret_file\s*=/, 'client secret comes from a file');
  assert.match(cfg, /cookie_secret_file\s*=/, 'cookie secret comes from a file');
  assert.doesNotMatch(cfg, /^client_secret\s*=/m, 'no inline client secret');
  assert.doesNotMatch(cfg, /^cookie_secret\s*=/m, 'no inline cookie secret');
});

// ---------------------------------------------------------------------------
// Required configuration is demanded, not defaulted silently
// ---------------------------------------------------------------------------

test('security-critical variables fail closed when unset', () => {
  const text = fs.readFileSync(SINGLE, 'utf8');
  for (const variable of [
    'NGINX_BIND_ADDRESS',
    'DSH_HOSTNAME',
    'SECRETS_DIR',
    'TLS_DIR',
    'GATEWAY_ALLOWED_AUTHORITIES',
    'GATEWAY_ALLOWED_SUBJECTS',
  ]) {
    assert.match(
      text,
      new RegExp(`\\$\\{${variable}:[?]`),
      `${variable} must use the fail-closed \${VAR:?} form`,
    );
  }
});

test('the app network is external so the base project is not cloned', () => {
  const doc = load(SINGLE);
  assert.equal(doc.networks.app.external, true, 'app network is external');
});

// ---------------------------------------------------------------------------
// nginx template invariants
// ---------------------------------------------------------------------------

test('nginx template keeps auth_request on the application location', () => {
  const template = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template'), 'utf8');
  const httpsBlock = template.slice(template.indexOf('listen ${NGINX_HTTPS_PORT} ssl'));
  const appLocation = httpsBlock.slice(httpsBlock.indexOf('location / {'));
  const body = appLocation.slice(0, appLocation.indexOf('\n        }'));
  assert.match(body, /auth_request \/oauth2\/auth/, 'application location authenticates');
});


test('nginx log format cannot capture a query string', () => {
  const template = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template'), 'utf8');
  const format = template.slice(template.indexOf('log_format dsh_safe'), template.indexOf(';', template.indexOf('log_format dsh_safe')));
  for (const forbidden of ['$request_uri', '$args', '$http_cookie', '$http_authorization']) {
    assert.ok(!format.includes(forbidden), `log format must not include ${forbidden}`);
  }
  assert.ok(format.includes('$uri'), 'log format keeps the path for diagnostics');
});

// ---------------------------------------------------------------------------
// Identity assumptions
// ---------------------------------------------------------------------------

test('the OIDC issuer is configurable, so a corporate IdP can replace Keycloak', () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'deploy/single-user/oauth2-proxy/oauth2-proxy.cfg'), 'utf8');
  assert.match(cfg, /^oidc_issuer_url\s*=\s*"https:\/\//m, 'issuer is an explicit URL');
  assert.match(cfg, /insecure_oidc_skip_issuer_verification\s*=\s*false/, 'issuer verification is on');
});

test('email is never the admission rule', () => {
  // oauth2-proxy REQUIRES one of email_domains / authenticated_emails_file /
  // htpasswd_file, so "empty" is not an option. The only acceptable value is the
  // documented allow-all marker, because admission is decided by the IdP group and
  // the gateway's subject check — never by an email address or a domain suffix.
  const cfg = fs.readFileSync(path.join(ROOT, 'deploy/single-user/oauth2-proxy/oauth2-proxy.cfg'), 'utf8');
  const domainMatch = cfg.match(/^email_domains\s*=\s*\[(.*)\]\s*$/m);
  assert.ok(domainMatch, 'email_domains must be set, or oauth2-proxy refuses to start');
  assert.equal(
    domainMatch[1].trim(),
    '"*"',
    'email_domains must be the allow-all marker; a concrete domain would imply email-based admission',
  );
  assert.doesNotMatch(cfg, /^authenticated_emails_file\s*=/m, 'the email file must stay unset: it matches emails, not subjects');
});

test('realm template disables self-registration', () => {
  const realm = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/identity/config/personal-ai-realm.json'), 'utf8'));
  assert.equal(realm.registrationAllowed, false, 'self-registration is off');
  assert.equal(realm.resetPasswordAllowed, false, 'self-service password reset is off');
  assert.equal(realm.bruteForceProtected, true, 'brute-force protection is on');
  assert.equal(realm.clients[0].publicClient, false, 'client is confidential');
  assert.equal(realm.clients[0].directAccessGrantsEnabled, false, 'no password grant');
  assert.equal(realm.clients[0].standardFlowEnabled, true, 'authorization code flow is on');
});

// ---------------------------------------------------------------------------
// Realm import wiring
// ---------------------------------------------------------------------------

test('realm placeholders are supplied to the Keycloak container', () => {
  const realm = fs.readFileSync(path.join(ROOT, 'deploy/identity/config/personal-ai-realm.json'), 'utf8');
  const placeholders = [...realm.matchAll(/\$\{([A-Z0-9_]+)\}/g)].map((match) => match[1]);
  assert.ok(placeholders.length > 0, 'the template actually uses placeholders');

  const compose = fs.readFileSync(IDENTITY, 'utf8');
  for (const name of new Set(placeholders)) {
    assert.match(
      compose,
      new RegExp(`^\\s*${name}:`, 'm'),
      `${name} is referenced by the realm template but not passed to Keycloak`,
    );
  }
});

test('Keycloak imports the realm instead of requiring manual console work', () => {
  const doc = load(IDENTITY);
  assert.ok(
    doc.services.keycloak.command.includes('--import-realm'),
    'Keycloak starts with --import-realm',
  );
  const volumes = doc.services.keycloak.volumes.join(' ');
  assert.match(volumes, /:\/opt\/keycloak\/data\/import:ro/, 'import directory is mounted read-only');
});

// ---------------------------------------------------------------------------
// Header hygiene — regression guards for finding F-1
// ---------------------------------------------------------------------------

const NGINX_TEMPLATE = path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template');
const HYGIENE = path.join(ROOT, 'deploy/single-user/nginx/proxy-hygiene.conf');

/**
 * Split an nginx config into `location` blocks with their bodies. A tiny parser is
 * enough: our template uses consistent indentation and one level of nesting.
 */
function locationBlocks(text) {
  const blocks = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)location\s+(.+?)\s*\{/);
    if (!match) continue;
    const indent = match[1].length;
    const body = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (new RegExp(`^\\s{${indent}}\\}`).test(line)) break;
      body.push(line);
    }
    blocks.push({ selector: match[2], body: body.join('\n') });
  }
  return blocks;
}

test('header clears live in the include, not scattered across locations', () => {
  const hygiene = fs.readFileSync(HYGIENE, 'utf8');
  for (const header of [
    'X-Auth-Request-User',
    'X-Auth-Request-Email',
    'X-Auth-Request-Groups',
    'X-Forwarded-User',
    'X-Forwarded-Email',
    'Authorization',
  ]) {
    assert.match(hygiene, new RegExp(`proxy_set_header ${header}\\s+""`), `${header} is cleared in the include`);
  }
});

test('every proxying location includes the hygiene file', () => {
  // This is the check that would have caught F-1: nginx drops all inherited
  // proxy_set_header directives as soon as a location sets one of its own, so a
  // location without the include silently loses every clear.
  const template = fs.readFileSync(NGINX_TEMPLATE, 'utf8');
  const blocks = locationBlocks(template);
  assert.ok(blocks.length >= 4, `expected several locations, found ${blocks.length}`);

  for (const { selector, body } of blocks) {
    const proxies = /\bproxy_pass\b/.test(body);
    if (!proxies) continue;
    assert.match(
      body,
      /include \/etc\/nginx\/proxy-hygiene\.conf;/,
      `location ${selector} proxies upstream but does not include the hygiene file`,
    );
  }
});

test('no location sets a header the hygiene file clears, without also including it', () => {
  const template = fs.readFileSync(NGINX_TEMPLATE, 'utf8');
  const clearedHeaders = [
    'X-Auth-Request-User',
    'X-Auth-Request-Email',
    'X-Forwarded-User',
    'X-Forwarded-Email',
    'Authorization',
  ];
  for (const { selector, body } of locationBlocks(template)) {
    const sets = clearedHeaders.filter((header) => new RegExp(`proxy_set_header ${header}\\b`).test(body));
    if (sets.length === 0) continue;
    assert.match(
      body,
      /include \/etc\/nginx\/proxy-hygiene\.conf;/,
      `location ${selector} sets ${sets.join(', ')} but does not include the clears`,
    );
  }
});

test('the server block itself sets no proxy_set_header', () => {
  // A server-level proxy_set_header would be inherited only by locations that set
  // none — precisely the trap of F-1. Keeping the server block free of them makes
  // the include the single mechanism.
  const template = fs.readFileSync(NGINX_TEMPLATE, 'utf8');
  const httpsBlock = template.slice(template.indexOf('listen ${NGINX_HTTPS_PORT} ssl'));
  const serverBody = httpsBlock.slice(0, httpsBlock.indexOf('location = /oauth2/auth'));
  // Strip comments: this file documents the trap by naming the directive.
  const directives = serverBody
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(
    directives,
    /\bproxy_set_header\b/,
    "the server block must not set proxy_set_header; put it in the hygiene include",
  );
});

test('the application location forwards the browser Host', () => {
  // Finding F-2: without this, nginx sends `Host: dsh_gateway`, the gateway
  // refuses with 421, and a widened allowlist would bind the cookie to a name the
  // browser never uses.
  const template = fs.readFileSync(NGINX_TEMPLATE, 'utf8');
  // There are two `location /` blocks: the plain-HTTP redirect and the
  // application. The application one is the one that proxies.
  const app = locationBlocks(template).find(
    (block) => block.selector === '/' && /proxy_pass/.test(block.body),
  );
  assert.ok(app, 'the application location exists');
  assert.match(app.body, /proxy_set_header Host \$host;/, 'Host must be propagated to the gateway');
});

test('auth_request has timeouts so a hung proxy fails closed quickly', () => {
  const template = fs.readFileSync(NGINX_TEMPLATE, 'utf8');
  const auth = locationBlocks(template).find((block) => block.selector === '= /oauth2/auth');
  assert.ok(auth, 'the auth subrequest location exists');
  assert.match(auth.body, /proxy_read_timeout\s+\d+s;/, 'a read timeout bounds the subrequest');
  assert.match(auth.body, /internal;/, 'clients cannot call the subrequest directly');
});

// ---------------------------------------------------------------------------
// Gateway cookie delivery — regression guards for finding F-3
// ---------------------------------------------------------------------------

test('the gateway sends Set-Cookie to the browser', () => {
  // Finding F-3: DSH emits no Set-Cookie on an ordinary request, so a gateway
  // that only forwards the minted cookie upstream leaves the browser with no
  // session at all.
  const source = fs.readFileSync(path.join(ROOT, 'deploy/single-user/gateway/server.js'), 'utf8');
  assert.match(source, /'set-cookie'/, 'the gateway writes a set-cookie response header');
  assert.match(source, /function sessionCookie/, 'a session cookie builder exists');
  assert.match(source, /HttpOnly/, 'the cookie is HttpOnly');
  assert.match(source, /Secure/, 'the cookie is Secure');
  assert.match(source, /SameSite=Strict/, 'the cookie is SameSite=Strict');
});

test('the gateway never forwards a client bearer token upstream', () => {
  const source = fs.readFileSync(path.join(ROOT, 'deploy/single-user/gateway/server.js'), 'utf8');
  assert.match(source, /delete headers(\.|\[')authorization/, 'Authorization is stripped');
  assert.match(source, /delete headers(\.|\[')proxy/, 'Proxy is stripped');
});

test('the gateway requires its shared secret on both HTTP and upgrade paths', () => {
  const source = fs.readFileSync(path.join(ROOT, 'deploy/single-user/gateway/server.js'), 'utf8');
  const occurrences = source.match(/x-dsh-gateway-secret/g) ?? [];
  assert.ok(occurrences.length >= 2, 'both the request handler and the upgrade handler check it');
});

// ---------------------------------------------------------------------------
// Shared networks — regression guard for finding F-12
// ---------------------------------------------------------------------------

test('a network shared by two projects is external in both', () => {
  // Both identity and single-user attach to `edge`, and identity's lab overlay
  // attaches Keycloak to it too. Compose labels a network it creates with its own
  // project; the second project then refuses to start with "incorrect label
  // com.docker.compose.network". Only `external: true` makes both join without
  // owning. This happened on activation, hence the test.
  const identity = YAML.parse(fs.readFileSync(path.join(ROOT, 'deploy/identity/compose.lab.yml'), 'utf8'));
  const single = YAML.parse(fs.readFileSync(SINGLE, 'utf8'));

  const identityEdge = identity.networks?.edge;
  const singleEdge = single.networks?.edge;

  assert.ok(identityEdge, 'the identity lab overlay declares edge');
  assert.ok(singleEdge, 'the single-user project declares edge');
  assert.equal(identityEdge.external, true, 'identity lab must not own the shared network');
  assert.equal(singleEdge.external, true, 'single-user must not own the shared network');

  // Same concrete name in both, or they would silently be two networks.
  assert.equal(identityEdge.name, singleEdge.name, 'both must name the same shared network');
});

test('the application network is external and matches the base project', () => {
  const single = YAML.parse(fs.readFileSync(SINGLE, 'utf8'));
  const base = YAML.parse(fs.readFileSync(BASE, 'utf8'));
  assert.equal(single.networks.app.external, true, 'the Harness network is owned by the base project');
  // The default Compose network of a project is <project>_default.
  assert.equal(
    single.networks.app.name,
    '${APP_NETWORK:-personal-ai-workspace_default}',
    'must default to the base project network name',
  );
  assert.equal(base.name, 'personal-ai-workspace', 'base project name is the prefix of that network');
});

// ---------------------------------------------------------------------------
// Runtime readiness under read_only — regression guard for F-13..F-15
// ---------------------------------------------------------------------------

const fsMode = (file) => {
  const stat = fs.statSync(file);
  return (stat.mode & 0o777).toString(8);
};

test('every file bind-mounted into a container is world-readable', () => {
  // The container user is not the host owner. A bind mount preserves the host
  // mode, so a 0600 config becomes unreadable inside and the container
  // crash-loops with EACCES. This is exactly how all three services failed at
  // once: git and the editor left the files at 0600.
  const single = YAML.parse(fs.readFileSync(SINGLE, 'utf8'));
  const mounted = [];

  for (const [, service] of Object.entries(single.services)) {
    for (const volume of service.volumes ?? []) {
      const parts = String(volume).split(':');
      if (parts.length < 2) continue;
      const host = parts[0];
      // Only plain relative host paths; skip variables and secrets.
      if (host.startsWith('$') || host.includes('${') || host.startsWith('/')) continue;
      const absolute = path.resolve(path.dirname(SINGLE), host);
      if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) mounted.push(absolute);
    }
  }

  assert.ok(mounted.length >= 3, `expected several mounted files, found ${mounted.length}`);
  for (const file of mounted) {
    const mode = fsMode(file);
    const worldReadable = (parseInt(mode, 8) & 0o004) !== 0;
    assert.ok(worldReadable, `${path.relative(ROOT, file)} has mode ${mode}; the container user cannot read it (needs o+r)`);
  }
});

test('a read-only container only writes to declared tmpfs paths', () => {
  // nginx writes its rendered config, the secret include and the pid at start-up.
  // Under `read_only: true` any of those outside a tmpfs aborts the container.
  const single = YAML.parse(fs.readFileSync(SINGLE, 'utf8'));
  const entrypoint = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/entrypoint.sh'), 'utf8');

  const nginx = single.services.nginx;
  assert.equal(nginx.read_only, true, 'nginx is expected to run read-only');
  const tmpfsRoots = (nginx.tmpfs ?? []).map((entry) => String(entry).split(':')[0]);

  // Extract absolute write targets from the entrypoint's assignments.
  const writePaths = [...entrypoint.matchAll(/^(?:RENDERED|SECRET_INCLUDE)=(\/\S+)$/gm)].map((m) => m[1]);
  assert.ok(writePaths.length >= 2, 'expected the entrypoint to declare its write paths');

  for (const target of writePaths) {
    const covered = tmpfsRoots.some((root) => target === root || target.startsWith(`${root}/`));
    assert.ok(covered, `${target} is written but not on a tmpfs; the container will fail with "Read-only file system"`);
  }
});

test('nginx logs go to the container streams, not a read-only directory', () => {
  const template = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template'), 'utf8');
  assert.doesNotMatch(
    template,
    /access_log\s+\/var\/log\/nginx/,
    'access_log writes to /var/log/nginx, which is not writable when read_only is set',
  );
  assert.match(template, /access_log\s+\/dev\/stdout/, 'access log should go to stdout');
  assert.match(template, /error_log\s+\/dev\/stderr/, 'error log should go to stderr');
});

test('the nginx include paths match the paths the entrypoint writes', () => {
  const template = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template'), 'utf8');
  const entrypoint = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/entrypoint.sh'), 'utf8');
  const secretPath = entrypoint.match(/^SECRET_INCLUDE=(\/\S+)$/m)?.[1];
  assert.ok(secretPath, 'entrypoint declares SECRET_INCLUDE');
  assert.ok(template.includes(`include ${secretPath};`), `template must include the secret from ${secretPath}`);
});

// ---------------------------------------------------------------------------
// Configuration validity — regression guard for F-16..F-17
// ---------------------------------------------------------------------------

test('oauth2-proxy has an email-validation setting, or it refuses to start', () => {
  // Verified in pkg/validation/options.go: one of email_domains,
  // authenticated_emails_file or htpasswd_file must be present, or the process
  // exits with "missing setting for email validation". `["*"]` satisfies it and
  // means allowAll; the real gates are allowed_groups and the gateway subject.
  const cfg = fs.readFileSync(path.join(ROOT, 'deploy/single-user/oauth2-proxy/oauth2-proxy.cfg'), 'utf8');
  const active = (line) => new RegExp(`^${line}\\s*=`, 'm').test(cfg);

  const hasEmails = active('authenticated_emails_file');
  const hasHtpasswd = active('htpasswd_file');
  const domainMatch = cfg.match(/^email_domains\s*=\s*\[(.*)\]\s*$/m);
  const hasDomains = domainMatch !== null && domainMatch[1].trim() !== '';

  assert.ok(
    hasEmails || hasHtpasswd || hasDomains,
    'oauth2-proxy would exit at start-up: no email_domains, authenticated_emails_file or htpasswd_file',
  );

  // Admission must still come from the group gate, never from the email rule.
  assert.match(cfg, /^allowed_groups\s*=\s*\["[^"]+"\]/m, 'the group gate must remain configured');
});

test('an empty HSTS directive does not block nginx start-up', () => {
  // HSTS is opt-in. Treating an empty value as "missing" made nginx refuse to
  // start with a requirement the operator could not satisfy before HTTPS had
  // ever been verified.
  const entrypoint = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/entrypoint.sh'), 'utf8');
  const requiredLoop = entrypoint.match(/for name in ([^;]+); do\s*\n\s*eval/g);
  assert.ok(requiredLoop, 'the entrypoint validates required variables');

  for (const block of requiredLoop) {
    assert.ok(
      !block.includes('DSH_HSTS_DIRECTIVE'),
      'DSH_HSTS_DIRECTIVE must not be required: empty is the normal "no HSTS yet" state',
    );
  }
});

// ---------------------------------------------------------------------------
// Redirect port correctness — regression guard for F-18
// ---------------------------------------------------------------------------

test('nginx does not leak its internal container port into redirects', () => {
  // The container listens on 8443 while the owner reaches 443 (Docker maps
  // 443->8443). With the default `port_in_redirect on`, `return 302 /oauth2/start`
  // becomes `https://dsh.local:8443/oauth2/start`. The browser then lands on
  // PORT 8443, which is Keycloak, with an nginx path, and Keycloak answers
  // "Page not found". Verified on nginx 1.26.3.
  const template = fs.readFileSync(path.join(ROOT, 'deploy/single-user/nginx/nginx.conf.template'), 'utf8');
  assert.match(
    template,
    /^\s*port_in_redirect off;/m,
    'port_in_redirect must be off, or redirects carry the internal port',
  );

  // It must be inside the TLS server block, not the plain-HTTP redirect one,
  // because that is the block whose relative redirects the browser follows.
  const httpsIndex = template.indexOf('listen ${NGINX_HTTPS_PORT} ssl');
  const httpIndex = template.indexOf('listen ${NGINX_HTTP_PORT} default_server');
  const directiveIndex = template.indexOf('port_in_redirect off;');
  assert.ok(directiveIndex > httpsIndex, 'the directive belongs to the HTTPS server');
  assert.ok(httpIndex < httpsIndex, 'the plain-HTTP server comes first');
});

test('the proxy callback and the redirect URL agree on the origin', () => {
  // A mismatch here produces Keycloak's "Invalid parameter: redirect_uri".
  const cfg = fs.readFileSync(path.join(ROOT, 'deploy/single-user/oauth2-proxy/oauth2-proxy.cfg'), 'utf8');
  const redirect = cfg.match(/^redirect_url\s*=\s*"([^"]+)"/m)?.[1];
  assert.ok(redirect, 'redirect_url is set');
  assert.match(redirect, /^https:\/\/dsh\.local\/oauth2\/callback$/, 'callback uses the public origin with no port');

  const realm = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/identity/config/personal-ai-realm.json'), 'utf8'));
  // The realm template substitutes this from .env; the placeholder must exist so
  // an import cannot silently create a client with no redirect at all.
  assert.ok(
    realm.clients[0].redirectUris.some((uri) => uri.includes('OIDC_REDIRECT_URI')),
    'the realm template keeps the redirect parameterised',
  );
});

// ---------------------------------------------------------------------------
// Realm import completeness — regression guard for F-19
// ---------------------------------------------------------------------------

test('the realm template does not suppress Keycloak built-in client scopes', () => {
  // Keycloak creates basic/profile/email/roles ONLY when `clientScopes` is absent
  // or the realm attribute CreateDefaultClientScopes is "true"
  // (`RealmManager.isCreateDefaultClientScopes`). A template that supplies a
  // clientScopes array without that attribute produced a realm holding just the
  // custom scope; the client still referenced the built-ins, Keycloak logged one
  // warning per missing scope and carried on, and every login failed with
  //     invalid_scope: Invalid scopes: openid email profile groups
  // The message lists the whole scope, which made the cause hard to see.
  const realm = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/identity/config/personal-ai-realm.json'), 'utf8'));

  if (realm.clientScopes && realm.clientScopes.length > 0) {
    assert.equal(
      realm.attributes?.CreateDefaultClientScopes,
      'true',
      'a template with clientScopes must set attributes.CreateDefaultClientScopes=true, or the built-in scopes are never created',
    );
  }

  // Whatever the client declares as default must be provided by the template.
  const declared = realm.clients?.[0]?.defaultClientScopes ?? [];
  assert.ok(declared.length > 0, 'the client declares default scopes');

  const builtIn = new Set(['basic', 'profile', 'email', 'roles', 'offline_access']);
  const custom = new Set((realm.clientScopes ?? []).map((scope) => scope.name));

  for (const name of declared) {
    // Built-ins come from Keycloak itself when the attribute above is set; a
    // custom scope must exist in the template or the reference dangles.
    assert.ok(
      builtIn.has(name) || custom.has(name),
      `client declares default scope '${name}' which is neither a Keycloak built-in nor defined in clientScopes`,
    );
  }
});

test('the groups scope keeps its claim format', () => {
  // Full group path = Off emits `dsh-users`; On emits `/dsh-users`. oauth2-proxy's
  // allowed_groups must match exactly, and the repo uses the slashless form.
  const realm = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/identity/config/personal-ai-realm.json'), 'utf8'));
  const scope = (realm.clientScopes ?? []).find((entry) => entry.name === 'groups');
  assert.ok(scope, 'the groups scope is defined');

  for (const mapper of scope.protocolMappers ?? []) {
    if (mapper.protocolMapper === 'oidc-group-membership-mapper') {
      assert.equal(mapper.config['full.path'], 'false', 'full.path must be false so the claim is dsh-users');
      assert.equal(mapper.config['claim.name'], 'groups', 'the claim name must be groups');
    }
  }
});

// ---------------------------------------------------------------------------
// PowerShell script portability — regression guard for F-20
// ---------------------------------------------------------------------------

test('PowerShell scripts are ASCII with a UTF-8 BOM', () => {
  // PowerShell 5.1 (the default on Windows 10/11) decodes a .ps1 without a BOM
  // using the ANSI code page. A single em dash then became `вЂ”`, which split a
  // string and produced cascading parse errors:
  //     "Непредвиденная лексема" / "В строке отсутствует завершающий символ"
  // Reporting a broken script instead of a working one is worse than a syntax
  // error, because the owner cannot tell whether the script or the shell is at
  // fault. ASCII-only plus a BOM removes the whole class of problem.
  const scripts = [
    'deploy/single-user/scripts/new-local-ca.ps1',
  ];

  for (const relative of scripts) {
    const absolute = path.join(ROOT, relative);
    if (!fs.existsSync(absolute)) {
      assert.fail(`${relative} is missing`);
    }

    const bytes = fs.readFileSync(absolute);
    assert.ok(
      bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      `${relative} has no UTF-8 BOM; PowerShell 5.1 would read it as ANSI`,
    );

    const body = bytes.subarray(3);
    const offenders = [];
    body.forEach((byte, index) => {
      if (byte > 0x7f) offenders.push({ index, byte: `0x${byte.toString(16)}` });
    });
    assert.deepEqual(
      offenders,
      [],
      `${relative} contains non-ASCII bytes after the BOM, which PowerShell 5.1 mis-decodes`,
    );
  }
});

test('the scope repair script handles the no-merge endpoint correctly', () => {
  // Two failure modes this guards against, both seen during phase 1B:
  //  1. kcadm arguments beginning with `--` were re-tokenised by PowerShell and the
  //     script reported "No valid kcadm session" while the session was fine;
  //  2. the default-client-scopes endpoint has no GET, so a merging update fails.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  assert.match(script, /default-client-scopes\/\$scope_id/, 'attaches the scope to the client');
  assert.match(script, /-n >\/dev\/null|-\s*-n\b/, 'uses the no-merge flag for the PUT-only endpoint');
  assert.match(script, /make_scope/, 'creates scopes explicitly');
  assert.match(script, /-s 'attributes\."include\.in\.token\.scope"=true'/, 'sets include.in.token.scope so the scope is usable in the scope parameter');
  assert.doesNotMatch(script, /\$\{?REALM\}?\s*=\s*[^\s]+.*rm\b/, 'must not delete the target realm');
  // The target realm must never reach a delete command. Check every individual
  // delete INVOCATION, not per line: two calls can share one line, and a line-level
  // match would let a real deletion hide beside the legitimate one.
  // This version deletes nothing at all: every object is built with explicit -s
  // flags, so no reference realm is created and none needs removing.
  assert.doesNotMatch(
    script,
    /^\s*kc delete/m,
    'the repair script must not delete anything, including a scratch realm',
  );
  assert.doesNotMatch(
    script,
    /kc delete[^\n]*\$REALM/,
    'the script must never delete the target realm',
  );
});

test('documented commands work in PowerShell, not only in bash', () => {
  // Three separate times a documented command failed on Windows for a shell-syntax
  // reason rather than a real problem:
  //   - `Resolve-DnsName a, b` (a comma is a valid bash list, not a PS argument)
  //   - `<` redirection, which PowerShell reserves for future use
  //   - heredocs, which PowerShell 5.1 has none of
  // The documents are for a Windows owner, so a bash-only idiom in a PowerShell
  // example is a defect. This test scans the operational docs for the idiom that
  // actually broke, inside a PowerShell block.
  const docs = [
    'docs/security/deployment-guide.md',
    'deploy/identity/scripts/fix-missing-client-scopes.sh',
  ];

  for (const relative of docs) {
    const text = fs.readFileSync(path.join(ROOT, relative), 'utf8');

    // A `sh -s <` one-liner is fine when the surrounding text says "from bash".
    // It is a defect when presented as the command to run on Windows.
    const lines = text.split('\n');
    lines.forEach((line, index) => {
      // Skip prose: only flag lines that read as a command the owner would run.
      if (!/^\s*(\$\s*)?(docker|podman)\b.*exec -T\s+\S+\s+sh -s\s*</.test(line)) return;
      // Look back for a caveat that this is the bash form. The header grew, so the
      // window is generous.
      const context = lines.slice(Math.max(0, index - 20), index).join('\n');
      const caveat = /from bash|Git Bash|WSL|Linux|macOS|PowerShell reserves|not in PowerShell|also works|Copy it in/i.test(context);
      assert.ok(
        caveat,
        `${relative}:${index + 1} gives a bash-only '<' redirection without saying it will not work in PowerShell`,
      );
    });
  }
});

test('the scope repair never trusts an unsupported query filter', () => {
  // ClientScopesResource exposes findAll() with no query parameters, so
  // `kcadm get client-scopes -q name=X` ignores the filter and returns EVERY
  // scope. An earlier script version trusted it, concluded that all four scopes
  // already existed, created nothing, and attached wrong ids. The run reported
  // success while changing nothing user-visible.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  // Only executable lines count: the file explains the trap in a comment, and a
  // naive scan would flag the explanation instead of a real regression.
  for (const line of script.split('\n')) {
    const code = line.replace(/#.*$/, '');
    if (/kc[\s\S]*client-scopes[\s\S]*-q name=/.test(code) || /kcadm[\s\S]*-q name=/.test(code)) {
      assert.fail(`unsupported filter used in code: ${line.trim()}`);
    }
  }

  // The lookup must match names exactly against the full list.
  assert.match(script, /scope_id_of\(\)/, 'a dedicated id lookup helper exists');
  assert.match(script, /grep -qx "\$name"/, 'existence is checked with an exact whole-line match');

  // And the script must verify its own result rather than trusting the calls.
  assert.match(script, /still not attached/, 'the script fails when the end state is wrong');
});

test('the scope repair aborts on a scratch realm without the canonical scope', () => {
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');
  // The script no longer parses JSON at all: it asserts that each object it needs
  // exists before attaching, and treats a failed create as fatal.
  assert.match(script, /die "failed to create scope/, 'a failed scope creation is fatal');
  assert.match(script, /die "failed to create mapper/, 'a failed mapper creation is fatal');
  assert.match(script, /still not attached/, 'the final state is verified');
});

test('the scope repair uses only tools present in the Keycloak image', () => {
  // The image is ubi9-micro: a JVM and busybox-style sh, and it does NOT reliably
  // provide awk, python3, perl or jq. Three earlier versions of this script broke
  // at runtime on exactly that, after partially succeeding:
  //     /tmp/fix.sh: line 101: awk: command not found
  //     Created new client-scope ... (scopes created, mappers and bindings not)
  // so the realm ended up in a half-repaired state that looked like progress.
  //
  // The current version reads data through `kcadm --format csv --noquotes` and
  // processes it with sed/cut/grep/tr only.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  const forbidden = ['awk', 'python3', 'perl', 'jq'];
  for (const line of script.split('\n')) {
    // Strip comments: the header names these tools to explain why they are avoided.
    const code = line.replace(/(^|\s)#.*$/, '');
    if (code.trim() === '') continue;

    for (const tool of forbidden) {
      // An invocation looks like start-of-line, after a pipe, or after a semicolon.
      const invoked = new RegExp(`(^|[|;&(]\\s*)${tool}(\\s|$)`).test(code);
      assert.ok(!invoked, `${tool} is not available in the image, but is used here: ${line.trim()}`);
    }
  }

  // The data path must be the CSV form, which needs no parser at all.
  assert.match(script, /--format csv --noquotes/, 'reads kcadm output as CSV');
});

test('the scope repair can authenticate itself and never prints the password', () => {
  // kcadm's cached session expires (30 minutes by default), so a run started later
  // has no session even though an earlier one did. Requiring a manual login each
  // time is friction that leads to shortcuts; the container already holds the
  // bootstrap admin credentials from deploy/identity/.env.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  assert.match(script, /KCRAW_BOOTSTRAP_ADMIN_PASSWORD/, 'reads the password the container already has');
  assert.match(script, /kc config credentials --server "\$SERVER" --realm master/, 'authenticates when the session is gone');

  // Every command that carries the password must discard its output, or kcadm
  // could echo it into a log.
  for (const line of script.split('\n')) {
    if (!/--password "\$admin_pass"/.test(line)) continue;
    assert.match(line, />\/dev\/null/, 'password-carrying commands must discard output');
    assert.match(line, /2>&1/, 'password-carrying commands must discard stderr too');
  }

  // And no diagnostic may interpolate the password variable.
  for (const line of script.split('\n')) {
    if (!/die |warn |printf /.test(line)) continue;
    assert.doesNotMatch(line, /\$\{?admin_pass/, `diagnostic must not print the password: ${line.trim()}`);
  }
});

test('the scope repair cannot die silently under set -e', () => {
  // The script runs with `set -eu` inside the container. A helper whose last
  // command is a failing test aborts the whole script with no message. That is
  // exactly what happened once: output stopped right after
  //     ==> ensuring protocol mappers
  // with exit status 1 and nothing else, which looks like a hang or a truncated
  // log rather than a bug.
  //
  // Rules enforced here:
  //   1. readers that filter with grep must tolerate an empty result (`|| true`);
  //   2. no `test && action` as the final statement of a function or loop;
  //   3. each reader ends with an explicit success.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  assert.match(script, /^set -eu$/m, 'the script runs with set -e, so these rules matter');

  // grep pipelines in readers must not fail on no matches.
  const grepLines = script.split('\n').filter((line) => /\|\s*grep\s+-v/.test(line) && !/#/.test(line.split('|')[0]));
  assert.ok(grepLines.length > 0, 'readers use grep');
  for (const line of grepLines) {
    assert.match(line, /\|\|\s*true/, `a grep reader must tolerate an empty result: ${line.trim()}`);
  }

  // No short-circuit `[ ... ] && action` anywhere in executable code.
  for (const line of script.split('\n')) {
    const code = line.replace(/(^|\s)#.*$/, '');
    // Any `[ ... ] && <something>` is a hazard: when the test is false the whole
    // command returns 1, and under set -e that ends the script. `&& { ...; }` and
    // `&& if` are just as fatal as `&& continue`, so match the operator itself.
    // Inside an `if` condition the short-circuit is safe: the `if` consumes the
    // status. Only a bare statement whose failure would propagate is a hazard.
    if (/^\s*if\s/.test(code)) continue;
    assert.doesNotMatch(
      code,
      /^\s*\[\s[^\]]*\]\s*&&/,
      `a short-circuited test aborts the script under set -e: ${line.trim()}`,
    );
  }

  // scope_id_of must end with return 0, not with the pipeline's status.
  const body = script.slice(script.indexOf('scope_id_of() {'), script.indexOf('attached_names() {'));
  assert.match(body, /return 0/, 'scope_id_of ends with an explicit success');
});

test('no CSV reader drops the first row on faith', () => {
  // A lookup used `sed 1d` to skip a presumed CSV header. kcadm does not always
  // print one, and for `clients -q clientId=...` it returns a single row - so the
  // only row was discarded and the script reported
  //     client 'dsh-single-user' not found in realm 'personal-ai'
  // for a client that exists. This is the second time a header assumption caused a
  // false negative; the rule is now absolute.
  const script = fs.readFileSync(path.join(ROOT, 'deploy/identity/scripts/fix-missing-client-scopes.sh'), 'utf8');

  for (const line of script.split('\n')) {
    const code = line.replace(/(^|\s)#.*$/, '');
    assert.doesNotMatch(
      code,
      /\bsed\s+1d\b/,
      `dropping line 1 assumes a header kcadm may not print: ${line.trim()}`,
    );
  }

  // Every reader must filter header labels by value instead.
  const readers = script.match(/grep -vx '(id|clientId|name)'/g) ?? [];
  assert.ok(readers.length >= 3, 'readers skip header labels by comparing values');
});
