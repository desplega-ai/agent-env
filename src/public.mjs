import { readFileSync } from 'node:fs';
import { validName } from './config.mjs';
import { serviceAlias } from './runtime.mjs';
import { delay, run } from './system.mjs';

const { version: packageVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const PUBLIC_BOX_DEFAULTS = Object.freeze({
  dir: '/etc/caddy/agent-env.d',
  caddyfile: '/etc/caddy/Caddyfile',
  admin: 'localhost:2019',
  caddy: 'caddy',
  httpsPort: 443,
});

const DOMAIN_RE = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ABS_PATH_RE = /^\/[A-Za-z0-9_./-]+$/;
const ADMIN_RE = /^[A-Za-z0-9.-]+:[0-9]{1,5}$/;
const CADDY_TOKEN_RE = /^[A-Za-z0-9_./=:@-]+$/;
const OWNER_RE = /^[a-z0-9-]+$/;

const PUBLIC_KEYS = new Set(['domain', 'auth', 'tlsWaitSeconds', 'box']);
const BOX_KEYS = new Set(['dir', 'caddyfile', 'admin', 'caddy', 'httpsPort']);

const PUBLISH_SCRIPT = `set -eu
dir=$1; caddyfile=$2; admin=$3; caddy=$4; file=$5; shift 5
target="$dir/$file"
exec 9<"$dir"; flock -w 30 9 || { echo "agent-env: $dir is locked" >&2; exit 2; }
new=$(mktemp); trap 'rm -f "$new"' EXIT
cat > "$new"
if [ -f "$target" ] && cmp -s "$new" "$target"; then echo 'agent-env: reload skipped (unchanged)'; exit 0; fi
for host in "$@"; do
  for other in "$dir"/*.caddy; do
    [ -f "$other" ] && [ "$other" != "$target" ] || continue
    if grep -qxF "$host {" "$other"; then
      echo "$host is published by another agent-env ($(basename "$other" .caddy)). Rename this instance." >&2; exit 3
    fi
  done
done
cat "$new" > "$target"; chmod 0644 "$target"
if ! out=$($caddy validate --config "$caddyfile" --adapter caddyfile 2>&1); then rm -f "$target"; printf '%s\\n' "$out" >&2; exit 4; fi
if ! out=$($caddy reload --config "$caddyfile" --adapter caddyfile --address "$admin" 2>&1); then rm -f "$target"; printf '%s\\n' "$out" >&2; exit 5; fi
echo 'agent-env: reloaded'`;

const UNPUBLISH_SCRIPT = `set -eu
dir=$1; caddyfile=$2; admin=$3; caddy=$4; file=$5
target="$dir/$file"
exec 9<"$dir"; flock -w 30 9 || { echo "agent-env: $dir is locked" >&2; exit 2; }
if [ ! -f "$target" ]; then echo 'agent-env: already absent'; exit 0; fi
rm -f "$target"
if ! out=$($caddy validate --config "$caddyfile" --adapter caddyfile 2>&1); then printf '%s\\n' "$out" >&2; exit 4; fi
if ! out=$($caddy reload --config "$caddyfile" --adapter caddyfile --address "$admin" 2>&1); then printf '%s\\n' "$out" >&2; exit 5; fi
echo 'agent-env: reloaded'`;

const LIST_ROUTES_SCRIPT = `set -eu
dir=$1
[ -d "$dir" ] || exit 0
for f in "$dir"/*--*.caddy; do
  [ -f "$f" ] || continue
  printf '===AGENT_ENV_ROUTE:%s===\\n' "$(basename "$f")"
  cat "$f"
  printf '\\n'
done`;

const PRUNE_SCRIPT = `set -eu
dir=$1; caddyfile=$2; admin=$3; caddy=$4; shift 4
exec 9<"$dir"; flock -w 30 9 || { echo "agent-env: $dir is locked" >&2; exit 2; }
removed=0
for file in "$@"; do
  target="$dir/$file"
  if [ -f "$target" ]; then
    rm -f "$target"
    removed=1
  fi
done
if [ "$removed" -eq 0 ]; then echo 'agent-env: nothing removed'; exit 0; fi
if ! out=$($caddy validate --config "$caddyfile" --adapter caddyfile 2>&1); then printf '%s\\n' "$out" >&2; exit 4; fi
if ! out=$($caddy reload --config "$caddyfile" --adapter caddyfile --address "$admin" 2>&1); then printf '%s\\n' "$out" >&2; exit 5; fi
echo 'agent-env: reloaded'`;

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function errorDetail(error) {
  return String(error?.output ?? error?.stderr ?? error?.message ?? error).trim();
}

export function routeFilename(owner, name) {
  if (!OWNER_RE.test(owner ?? '')) throw new Error('Public routes require a valid owner identifier.');
  validName(name);
  return `${owner}--${name}.caddy`;
}

export function resolvePublic(configPublic, flagPublic, envPublic) {
  const envDomain = typeof envPublic === 'string' && envPublic.trim() ? envPublic.trim() : undefined;
  if (configPublic === undefined && flagPublic === undefined && envDomain === undefined) return undefined;
  if (configPublic !== undefined && typeof configPublic !== 'string' && !plainObject(configPublic)) return configPublic;
  const base = typeof configPublic === 'string' ? { domain: configPublic } : { ...(configPublic ?? {}) };
  const domain = flagPublic !== undefined ? flagPublic : (base.domain ?? envDomain);
  const box = base.box === undefined
    ? { ...PUBLIC_BOX_DEFAULTS }
    : plainObject(base.box) ? { ...PUBLIC_BOX_DEFAULTS, ...base.box } : base.box;
  return {
    ...base,
    domain,
    auth: base.auth ?? true,
    tlsWaitSeconds: base.tlsWaitSeconds ?? 60,
    box,
  };
}

export function validatePublicBox(box) {
  if (!plainObject(box)) throw new Error('public.box must be an object.');
  for (const key of Object.keys(box)) {
    if (!BOX_KEYS.has(key)) throw new Error(`Unknown option public.box.${key}.`);
  }
  for (const field of ['dir', 'caddyfile']) {
    if (typeof box[field] !== 'string' || !ABS_PATH_RE.test(box[field]) || box[field].split('/').includes('..')) {
      throw new Error(`public.box.${field} must be an absolute path matching ^/[A-Za-z0-9_./-]+$.`);
    }
  }
  if (typeof box.admin !== 'string' || !ADMIN_RE.test(box.admin)) {
    throw new Error('public.box.admin must match host:port.');
  }
  const adminPort = Number(box.admin.slice(box.admin.lastIndexOf(':') + 1));
  if (!Number.isInteger(adminPort) || adminPort < 1 || adminPort > 65535) {
    throw new Error('public.box.admin port must be an integer between 1 and 65535.');
  }
  if (typeof box.caddy !== 'string' || !box.caddy.trim() || /[\r\n\t]/.test(box.caddy)) {
    throw new Error('public.box.caddy must be a non-empty command prefix.');
  }
  const tokens = box.caddy.trim().split(/ +/);
  if (!tokens.length || tokens.some(token => !CADDY_TOKEN_RE.test(token))) {
    throw new Error('public.box.caddy tokens must match ^[A-Za-z0-9_./=:@-]+$.');
  }
  if (!Number.isInteger(box.httpsPort) || box.httpsPort < 1 || box.httpsPort > 65535) {
    throw new Error('public.box.httpsPort must be an integer between 1 and 65535.');
  }
  return box;
}

export function validatePublic(spec) {
  if (spec.public === undefined) return;
  if (spec.cloud) throw new Error('Public previews (public) are not supported with --cloud.');
  if (spec.provider === 'e2b') throw new Error('Public previews (public) are not supported with provider e2b.');
  if (spec.provider === 'devcontainer' && spec.host) throw new Error('Public previews (public) are not supported with devcontainer over --ssh.');
  const pub = spec.public;
  if (!plainObject(pub)) throw new Error('public must be a domain string or an object.');
  for (const key of Object.keys(pub)) {
    if (!PUBLIC_KEYS.has(key)) throw new Error(`Unknown option public.${key}.`);
  }
  if (typeof pub.domain !== 'string' || !DOMAIN_RE.test(pub.domain)) {
    throw new Error('public.domain must be a valid lowercase domain name.');
  }
  if (typeof pub.auth !== 'boolean') throw new Error('public.auth must be a boolean.');
  if (!Number.isInteger(pub.tlsWaitSeconds) || pub.tlsWaitSeconds < 0 || pub.tlsWaitSeconds > 3600) {
    throw new Error('public.tlsWaitSeconds must be an integer between 0 and 3600.');
  }
  validatePublicBox(pub.box);
}

export function publicHosts(handle) {
  const domain = handle.spec?.public?.domain;
  if (!domain) return [];
  const entries = Object.entries(handle.services ?? {})
    .filter(([, service]) => !service.internal && service.protocol === 'http' && service.port);
  if (!entries.length) return [];
  const primary = entries[0][0];
  return entries.map(([name, service]) => {
    const alias = serviceAlias(handle.spec.name, name, primary);
    const host = `${alias}.${domain}`;
    return {
      service: name,
      alias,
      host,
      url: `https://${host}`,
      hostPort: service.hostPort,
      port: service.port,
    };
  });
}

export function publicEnvVars(spec) {
  const domain = spec?.public?.domain;
  if (!domain || !spec?.services) return {};
  const entries = Object.entries(spec.services)
    .filter(([, service]) => !service.internal && (service.protocol ?? 'http') === 'http' && service.port);
  if (!entries.length) return {};
  const primary = entries[0][0];
  const env = {};
  for (const [name] of entries) {
    const alias = serviceAlias(spec.name, name, primary);
    const key = `AGENT_ENV_PUBLIC_URL_${name.toUpperCase().replaceAll('-', '_')}`;
    env[key] = `https://${alias}.${domain}`;
  }
  return env;
}

export function render(handle, owner, { created = handle.publicCreated ?? new Date().toISOString() } = {}) {
  validatePublic(handle.spec);
  if (!OWNER_RE.test(owner ?? '')) throw new Error('Public routes require a valid owner identifier.');
  validName(handle.spec.name);
  const hosts = publicHosts(handle);
  if (!hosts.length) return '';
  const authLine = handle.spec.public.auth ? '\timport agent_env_auth\n' : '';
  const header = `# agent-env owner=${owner} instance=${handle.spec.name} created=${created} version=${packageVersion}. Generated, do not edit.`;
  const blocks = hosts.map(({ host, hostPort, port }) => {
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      throw new Error(`Invalid hostPort for public service ${host}.`);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port for public service ${host}.`);
    }
    return `${host} {\n${authLine}\treverse_proxy 127.0.0.1:${hostPort} {\n\t\theader_up Host localhost:${port}\n\t\theader_up Origin "^https://${escapeRegex(host)}$" "https://localhost:${port}"\n\t}\n}`;
  });
  return `${header}\n${blocks.join('\n')}\n`;
}

export function execOnBox(provider, spec, args, options) {
  if (typeof provider?.command === 'function') return provider.command(spec, args, options);
  if (!spec.host) return run(args[0], args.slice(1), options);
  throw new Error(`Provider ${spec.provider} does not support remote public preview commands.`);
}

function mapScriptError(error) {
  const detail = errorDetail(error);
  if (error.exitCode === 2) return new Error(`Public route directory lock timed out: ${detail}`);
  if (error.exitCode === 3) return new Error(detail);
  if (error.exitCode === 4) return new Error(`Caddy config is invalid; nothing was reloaded: ${detail}`);
  if (error.exitCode === 5) return new Error(`Caddy reload failed: ${detail}`);
  return new Error(detail || 'Public route command failed.');
}

export async function waitForTls(provider, spec, hosts) {
  const waitSeconds = spec.public.tlsWaitSeconds ?? 60;
  if (!waitSeconds || !hosts.length) return undefined;
  const httpsPort = spec.public.box.httpsPort;
  const deadline = Date.now() + waitSeconds * 1000;
  const pending = new Set(hosts.map(item => item.host));
  while (pending.size > 0) {
    for (const host of [...pending]) {
      const ok = await execOnBox(provider, spec, [
        'curl', '-sk', '-o', '/dev/null', '--max-time', '5',
        '--resolve', `${host}:${httpsPort}:127.0.0.1`,
        `https://${host}:${httpsPort}/`,
      ]).then(() => true, () => false);
      if (ok) pending.delete(host);
    }
    if (!pending.size) return undefined;
    if (Date.now() >= deadline) return 'certificate pending';
    await delay(1000);
  }
  return undefined;
}

export async function publish(provider, handle, owner) {
  const hosts = publicHosts(handle);
  if (!hosts.length) return { hosts: [], skipped: true, warning: undefined };
  handle.publicCreated ??= new Date().toISOString();
  const rendered = render(handle, owner, { created: handle.publicCreated });
  const { dir, caddyfile, admin, caddy } = handle.spec.public.box;
  const file = routeFilename(owner, handle.spec.name);
  let output;
  try {
    output = await execOnBox(provider, handle.spec, [
      'sh', '-c', PUBLISH_SCRIPT, 'agent-env-public',
      dir, caddyfile, admin, caddy, file, ...hosts.map(item => item.host),
    ], { input: rendered });
  } catch (error) {
    throw mapScriptError(error);
  }
  const skipped = output.includes('reload skipped (unchanged)');
  const warning = skipped ? handle.publicWarning : await waitForTls(provider, handle.spec, hosts);
  return { hosts, skipped, warning };
}

export async function unpublish(provider, spec, owner) {
  if (!spec?.public) return { removed: false, reloaded: false, error: undefined };
  try {
    const { dir, caddyfile, admin, caddy } = spec.public.box;
    const file = routeFilename(owner, spec.name);
    const output = await execOnBox(provider, spec, [
      'sh', '-c', UNPUBLISH_SCRIPT, 'agent-env-public',
      dir, caddyfile, admin, caddy, file,
    ]);
    return {
      removed: !output.includes('already absent'),
      reloaded: output.includes('reloaded'),
      error: undefined,
    };
  } catch (error) {
    return {
      removed: error.exitCode === 4 || error.exitCode === 5,
      reloaded: false,
      error: mapScriptError(error).message,
    };
  }
}

export async function listRoutes(provider, spec) {
  const box = validatePublicBox({ ...PUBLIC_BOX_DEFAULTS, ...(spec?.public?.box ?? {}) });
  const output = await execOnBox(provider, spec, ['sh', '-c', LIST_ROUTES_SCRIPT, 'agent-env-public', box.dir]);
  if (!output) return [];
  const routes = [];
  const sections = output.split(/^===AGENT_ENV_ROUTE:([^=\n]+)===\n/m);
  for (let index = 1; index < sections.length; index += 2) {
    const file = sections[index];
    const body = sections[index + 1] ?? '';
    const fileMatch = /^([a-z0-9-]+)--([a-z][a-z0-9-]{0,47})\.caddy$/.exec(file);
    if (!fileMatch) continue;
    const headerLine = body.split('\n')[0] ?? '';
    const headerMatch = /^# agent-env owner=([a-z0-9-]+) instance=([a-z][a-z0-9-]{0,47})\b/.exec(headerLine);
    if (!headerMatch || headerMatch[1] !== fileMatch[1] || headerMatch[2] !== fileMatch[2]) continue;
    const ports = [];
    for (const match of body.matchAll(/reverse_proxy\s+127\.0\.0\.1:(\d+)\b/g)) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.push(port);
    }
    routes.push({ file, owner: fileMatch[1], instance: fileMatch[2], ports });
  }
  return routes;
}

export async function prune({ provider, spec, owner, instances = {}, isLive, allOwners = false, dryRun = false }) {
  const box = validatePublicBox({ ...PUBLIC_BOX_DEFAULTS, ...(spec?.public?.box ?? {}) });
  const targetSpec = { ...spec, public: { ...(spec?.public ?? {}), box } };
  const routes = await listRoutes(provider, targetSpec);
  const stale = [];
  const kept = [];
  const foreignPorts = new Map();

  async function livePortsFor(foreignOwner) {
    if (!foreignPorts.has(foreignOwner)) {
      const output = await execOnBox(provider, targetSpec, [
        'docker', 'ps', '--filter', `label=agent-env.owner=${foreignOwner}`, '--format', '{{.Ports}}',
      ]);
      const ports = new Set();
      for (const match of output.matchAll(/:(\d+)->/g)) ports.add(Number(match[1]));
      foreignPorts.set(foreignOwner, ports);
    }
    return foreignPorts.get(foreignOwner);
  }

  for (const route of routes) {
    if (route.owner === owner) {
      const handle = Object.hasOwn(instances, route.instance) ? instances[route.instance] : undefined;
      const sameBox = !!handle
        && (handle.spec?.host ?? '') === (targetSpec.host ?? '')
        && handle.spec?.public?.box?.dir === box.dir;
      const live = sameBox && (isLive ? isLive(route.instance, handle) : !!handle.running);
      if (live) kept.push(route);
      else stale.push(route);
    } else if (!allOwners) {
      kept.push(route);
    } else {
      const livePorts = await livePortsFor(route.owner);
      const alive = route.ports.length > 0 && route.ports.some(port => livePorts.has(port));
      if (alive) kept.push(route);
      else stale.push(route);
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      removed: [],
      wouldRemove: stale.map(item => item.file),
      kept: kept.map(item => item.file),
      reloaded: false,
    };
  }
  if (!stale.length) {
    return {
      dryRun: false,
      removed: [],
      wouldRemove: [],
      kept: kept.map(item => item.file),
      reloaded: false,
    };
  }
  let output;
  try {
    output = await execOnBox(provider, targetSpec, [
      'sh', '-c', PRUNE_SCRIPT, 'agent-env-public',
      box.dir, box.caddyfile, box.admin, box.caddy, ...stale.map(item => item.file),
    ]);
  } catch (error) {
    throw mapScriptError(error);
  }
  return {
    dryRun: false,
    removed: stale.map(item => item.file),
    wouldRemove: [],
    kept: kept.map(item => item.file),
    reloaded: output.includes('reloaded'),
  };
}
