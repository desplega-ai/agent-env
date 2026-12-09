import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCli, fixture, freePort, run, sshOptions, subprocess, until } from './helpers.mjs';

const caddyFixture = JSON.parse(process.env.AGENT_ENV_TEST_CADDY || 'null');
assert.ok(process.env.AGENT_ENV_TEST_SSH, 'Set AGENT_ENV_TEST_SSH.');
assert.ok(caddyFixture?.dir && caddyFixture?.caddyfile && caddyFixture?.admin && caddyFixture?.caddy && caddyFixture?.httpsPort, 'Set AGENT_ENV_TEST_CADDY.');

const boxConfig = {
  dir: caddyFixture.dir,
  caddyfile: caddyFixture.caddyfile,
  admin: caddyFixture.admin,
  caddy: caddyFixture.caddy,
  httpsPort: caddyFixture.httpsPort,
};
const domain = `${randomBytes(4).toString('hex')}.env.test`;
const authPair = `${caddyFixture.user}:${caddyFixture.password}`;
const echoScript = `
const http = require('node:http');
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ headers: req.headers, env: { AGENT_ENV_PUBLIC_URL_WEB: process.env.AGENT_ENV_PUBLIC_URL_WEB } }));
}).listen(port, '0.0.0.0');
`.trim();

async function curlPublic(host, { auth, headers = [], method } = {}) {
  const args = [
    '-sk', '--max-time', '10',
    '-w', '\n%{http_code}',
    '--resolve', `${host}:${boxConfig.httpsPort}:127.0.0.1`,
  ];
  if (method) args.push('-X', method);
  if (auth) args.push('-u', auth);
  for (const header of headers) args.push('-H', header);
  args.push(`https://${host}:${boxConfig.httpsPort}/`);
  const result = await subprocess('curl', args, { timeout: 20000 });
  if (result.code !== 0) return { ok: false, code: result.code, status: 0, body: '', stderr: result.stderr };
  const idx = result.stdout.lastIndexOf('\n');
  const body = idx >= 0 ? result.stdout.slice(0, idx) : '';
  const status = Number(idx >= 0 ? result.stdout.slice(idx + 1).trim() : result.stdout.trim());
  return { ok: true, code: 0, status, body, stderr: result.stderr };
}

async function adminConfig() {
  return run('curl', ['-fsS', `http://${boxConfig.admin}/config/`]);
}

async function exists(path) {
  return stat(path).then(() => true, () => false);
}

const test = await fixture('public');
const { directory, cwd, home, cli, invoke } = test;
const ssh = sshOptions();

try {
  // 1. Validation refusals before anything is created
  const badCloud = await invoke(['up', '--name', 'bad-cloud', '--cloud', 'hetzner', '--public', domain, '--port', '3100', '--', 'node', '-e', echoScript], false);
  assert.notEqual(badCloud.code, 0);
  assert.match(badCloud.stderr, /--cloud|public/i);

  const badDomain = await invoke(['up', '--name', 'bad-domain', ...ssh, '--public', 'not a domain', '--port', '3100', '--', 'node', '-e', echoScript], false);
  assert.notEqual(badDomain.code, 0);
  assert.match(badDomain.stderr, /public\.domain/);

  // 2. Docker instance over SSH with --public
  const dockerDir = join(cwd, 'docker-app');
  await mkdir(dockerDir);
  const webPort = await freePort();
  await writeFile(join(dockerDir, 'server.cjs'), echoScript);
  await writeFile(join(dockerDir, 'agent-env.json'), JSON.stringify({
    public: { domain, box: boxConfig, tlsWaitSeconds: 30 },
    services: {
      web: { image: 'node:22-bookworm-slim', port: webPort, command: 'node server.cjs' },
    },
  }));

  const up = await cli(['up', '--name', 'pub-demo', ...ssh], { cwd: dockerDir });
  const expectedHost = `pub-demo.${domain}`;
  assert.equal(up.services.web.publicUrl, `https://${expectedHost}`);
  assert.equal(up.public.domain, domain);
  assert.equal(up.public.auth, 'on');

  const listed = await cli(['list'], { cwd: dockerDir });
  const entry = listed.find(item => item.name === 'pub-demo');
  assert.equal(entry.services.web.publicUrl, `https://${expectedHost}`);

  const owner = JSON.parse(await readFile(join(home, 'state.json'), 'utf8')).owner;
  const routeFile = join(boxConfig.dir, `${owner}--pub-demo.caddy`);
  assert.equal(await exists(routeFile), true, 'Route file must exist after up --public.');
  const routeBeforeStop = await readFile(routeFile, 'utf8');

  // Unauthenticated -> 401
  const unauth = await curlPublic(expectedHost);
  assert.equal(unauth.ok, true);
  assert.equal(unauth.status, 401);

  // Authenticated + same-origin Origin header -> 200 with expected headers
  const authed = await curlPublic(expectedHost, {
    auth: authPair,
    headers: [`Origin: https://${expectedHost}`],
  });
  assert.equal(authed.ok, true);
  assert.equal(authed.status, 200);
  const payload = JSON.parse(authed.body);
  assert.equal(payload.headers.host, `localhost:${webPort}`);
  assert.ok(
    payload.headers['x-forwarded-host'] === expectedHost || payload.headers['x-forwarded-host'] === `${expectedHost}:${boxConfig.httpsPort}`,
    `Unexpected x-forwarded-host: ${payload.headers['x-forwarded-host']}`,
  );
  assert.equal(payload.headers['x-forwarded-proto'], 'https');
  assert.equal(payload.headers.origin, `https://localhost:${webPort}`);

  // stop removes route file and stops routing; resume re-creates with new hostPort
  await cli(['down', 'pub-demo'], { cwd: dockerDir });
  assert.equal(await exists(routeFile), false, 'Route file must be deleted on down.');
  const afterDown = await curlPublic(expectedHost, { auth: authPair });
  assert.ok(!afterDown.ok || afterDown.status !== 200, `Stopped host must not return 200, got ${JSON.stringify(afterDown)}`);

  await cli(['up', 'pub-demo'], { cwd: dockerDir });
  assert.equal(await exists(routeFile), true, 'Route file must be re-created on resume.');
  const routeAfterResume = await readFile(routeFile, 'utf8');
  assert.notEqual(routeAfterResume, routeBeforeStop, 'Resume should update the published hostPort.');
  const afterResume = await curlPublic(expectedHost, { auth: authPair });
  assert.equal(afterResume.ok, true);
  assert.equal(afterResume.status, 200);

  await cli(['rm', 'pub-demo', '--purge'], { cwd: dockerDir });
  assert.equal(await exists(routeFile), false, 'Route file must be absent after rm.');

  // 3. Validate guard: missing (agent_env_auth) snippet
  const baseCaddyfile = await readFile(boxConfig.caddyfile, 'utf8');
  const noSnippetCaddyfile = join(directory, 'no-snippet.Caddyfile');
  await writeFile(noSnippetCaddyfile, baseCaddyfile.replace(/\(agent_env_auth\)\s*\{[\s\S]*?\n\}\n/, ''));
  const noSnippetDir = join(cwd, 'no-snippet-app');
  await mkdir(noSnippetDir);
  await writeFile(join(noSnippetDir, 'server.cjs'), echoScript);
  await writeFile(join(noSnippetDir, 'agent-env.json'), JSON.stringify({
    public: { domain, box: { ...boxConfig, caddyfile: noSnippetCaddyfile }, tlsWaitSeconds: 15 },
    services: { web: { image: 'node:22-bookworm-slim', port: await freePort(), command: 'node server.cjs' } },
  }));
  const configBeforeMissing = await adminConfig();
  const missingResult = await invoke(['up', '--name', 'pub-missing', ...ssh], false, { cwd: noSnippetDir });
  assert.notEqual(missingResult.code, 0);
  assert.match(missingResult.stderr, /Caddy config is invalid; nothing was reloaded:/);
  assert.equal(await exists(join(boxConfig.dir, `${owner}--pub-missing.caddy`)), false);
  assert.equal(await adminConfig(), configBeforeMissing, 'Live Caddy config must be byte-identical after failed validate.');
  const existingAfterMissing = await curlPublic('fixture-existing.test');
  assert.equal(existingAfterMissing.status, 200);
  assert.equal(existingAfterMissing.body, 'existing');
  await cli(['rm', 'pub-missing', '--purge'], { cwd: noSnippetDir });

  // 4. Validate guard: broken neighbour site
  const brokenSiteCaddyfile = join(directory, 'broken-site.Caddyfile');
  await writeFile(brokenSiteCaddyfile, `${baseCaddyfile}\nbroken.test {\n\tnot_a_directive\n}\n`);
  const brokenSiteDir = join(cwd, 'broken-site-app');
  await mkdir(brokenSiteDir);
  await writeFile(join(brokenSiteDir, 'server.cjs'), echoScript);
  await writeFile(join(brokenSiteDir, 'agent-env.json'), JSON.stringify({
    public: { domain, box: { ...boxConfig, caddyfile: brokenSiteCaddyfile }, tlsWaitSeconds: 15 },
    services: { web: { image: 'node:22-bookworm-slim', port: await freePort(), command: 'node server.cjs' } },
  }));
  const configBeforeBroken = await adminConfig();
  const brokenResult = await invoke(['up', '--name', 'pub-broken', ...ssh], false, { cwd: brokenSiteDir });
  assert.notEqual(brokenResult.code, 0);
  assert.match(brokenResult.stderr, /Caddy config is invalid; nothing was reloaded:/);
  assert.equal(await exists(join(boxConfig.dir, `${owner}--pub-broken.caddy`)), false);
  assert.equal(await adminConfig(), configBeforeBroken, 'Live Caddy config must be byte-identical after broken neighbour validate failure.');
  const existingAfterBroken = await curlPublic('fixture-existing.test');
  assert.equal(existingAfterBroken.status, 200);
  assert.equal(existingAfterBroken.body, 'existing');
  await cli(['rm', 'pub-broken', '--purge'], { cwd: brokenSiteDir });

  // 5. Validate guard on teardown
  const teardownCaddyfile = join(directory, 'teardown.Caddyfile');
  await writeFile(teardownCaddyfile, baseCaddyfile);
  const teardownDir = join(cwd, 'teardown-app');
  await mkdir(teardownDir);
  await writeFile(join(teardownDir, 'server.cjs'), echoScript);
  await writeFile(join(teardownDir, 'agent-env.json'), JSON.stringify({
    public: { domain, box: { ...boxConfig, caddyfile: teardownCaddyfile }, tlsWaitSeconds: 30 },
    services: { web: { image: 'node:22-bookworm-slim', port: await freePort(), command: 'node server.cjs' } },
  }));
  await cli(['up', '--name', 'pub-teardown', ...ssh], { cwd: teardownDir });
  const teardownRouteFile = join(boxConfig.dir, `${owner}--pub-teardown.caddy`);
  assert.equal(await exists(teardownRouteFile), true);
  // Now break the Caddyfile copy that this instance uses
  await writeFile(teardownCaddyfile, `${baseCaddyfile}\nbroken-teardown.test {\n\tnot_a_directive\n}\n`);
  const configBeforeTeardown = await adminConfig();
  const downBroken = await invoke(['down', 'pub-teardown'], false, { cwd: teardownDir });
  assert.equal(downBroken.code, 1);
  assert.match(downBroken.stderr, /public route removed, but Caddy was not reloaded:/);
  assert.equal(await exists(teardownRouteFile), false, 'Route file must stay deleted when teardown validate fails.');
  assert.equal(await adminConfig(), configBeforeTeardown, 'Live Caddy config must be unchanged when teardown validate fails.');
  const teardownListed = (await cli(['list'], { cwd: teardownDir })).find(item => item.name === 'pub-teardown');
  assert.equal(teardownListed.running, false, 'Containers must still be stopped.');
  await cli(['rm', 'pub-teardown', '--purge'], { cwd: teardownDir });

  // 6. auth: false
  const noAuthDir = join(cwd, 'no-auth-app');
  await mkdir(noAuthDir);
  await writeFile(join(noAuthDir, 'server.cjs'), echoScript);
  await writeFile(join(noAuthDir, 'agent-env.json'), JSON.stringify({
    public: { domain, auth: false, box: boxConfig, tlsWaitSeconds: 30 },
    services: { web: { image: 'node:22-bookworm-slim', port: await freePort(), command: 'node server.cjs' } },
  }));
  await cli(['up', '--name', 'pub-open', ...ssh], { cwd: noAuthDir });
  const openResp = await curlPublic(`pub-open.${domain}`);
  assert.equal(openResp.ok, true);
  assert.equal(openResp.status, 200);
  const plainList = (await invoke(['list'], true, { cwd: noAuthDir })).stdout;
  assert.match(plainList, /auth: off/);
  await cli(['rm', 'pub-open', '--purge'], { cwd: noAuthDir });

  console.log('PASS: Phase 1 public preview routes, auth, resume, validate guards, and opt-out.');

  // 7. Phase 2: Compose stack with two HTTP routes + one TCP route
  const composeDir = join(cwd, 'compose-app');
  await mkdir(composeDir);
  const composeWebPort = await freePort();
  const composeApiPort = await freePort();
  const composeTcpPort = await freePort();
  await writeFile(join(composeDir, 'server.cjs'), `
const http = require('node:http');
const net = require('node:net');
const mode = process.env.MODE || 'http';
const port = Number(process.env.PORT || 3000);
if (mode === 'tcp') {
  net.createServer(socket => { socket.end('tcp-ok'); }).listen(port, '0.0.0.0');
} else {
  http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ service: process.env.SERVICE_NAME, host: req.headers.host }));
  }).listen(port, '0.0.0.0');
}
`.trim());
  await writeFile(join(composeDir, 'compose.yaml'), `services:
  web:
    image: node:22-bookworm-slim
    working_dir: /workspace
    command: ["node", "server.cjs"]
    environment:
      PORT: "3000"
      SERVICE_NAME: web
    volumes:
      - .:/workspace:ro
    ports:
      - "127.0.0.1:${composeWebPort}:3000"
  api:
    image: node:22-bookworm-slim
    working_dir: /workspace
    command: ["node", "server.cjs"]
    environment:
      PORT: "8080"
      SERVICE_NAME: api
    volumes:
      - .:/workspace:ro
    ports:
      - "127.0.0.1:${composeApiPort}:8080"
  db:
    image: node:22-bookworm-slim
    working_dir: /workspace
    command: ["node", "server.cjs"]
    environment:
      MODE: tcp
      PORT: "5432"
    volumes:
      - .:/workspace:ro
    ports:
      - "127.0.0.1:${composeTcpPort}:5432"
`);
  await writeFile(join(composeDir, 'agent-env.json'), JSON.stringify({
    provider: 'compose',
    public: { domain, box: boxConfig, tlsWaitSeconds: 30 },
  }));

  const stackUp = await cli(['up', '--name', 'pub-stack', ...ssh], { cwd: composeDir });
  const stackWebHost = `pub-stack.${domain}`;
  const stackApiHost = `pub-stack--api.${domain}`;
  assert.equal(stackUp.services.web.publicUrl, `https://${stackWebHost}`);
  assert.equal(stackUp.services.api.publicUrl, `https://${stackApiHost}`);
  assert.equal(stackUp.services.db.publicUrl, undefined, 'TCP service must not have a publicUrl.');

  const stackRouteFile = join(boxConfig.dir, `${owner}--pub-stack.caddy`);
  const stackRouteBefore = await readFile(stackRouteFile, 'utf8');
  assert.ok(stackRouteBefore.includes(`${stackWebHost} {`));
  assert.ok(stackRouteBefore.includes(`${stackApiHost} {`));
  assert.ok(!stackRouteBefore.includes(`pub-stack--db.${domain}`), 'TCP route must not have a site block.');

  const stackWebResp = await curlPublic(stackWebHost, { auth: authPair });
  assert.equal(stackWebResp.status, 200);
  assert.equal(JSON.parse(stackWebResp.body).service, 'web');
  const stackApiResp = await curlPublic(stackApiHost, { auth: authPair });
  assert.equal(stackApiResp.status, 200);
  assert.equal(JSON.parse(stackApiResp.body).service, 'api');

  // stop then resume: ports change and both hosts return 200
  await cli(['down', 'pub-stack'], { cwd: composeDir });
  assert.equal(await exists(stackRouteFile), false);
  await cli(['up', 'pub-stack'], { cwd: composeDir });
  const stackRouteAfter = await readFile(stackRouteFile, 'utf8');
  assert.notEqual(stackRouteAfter, stackRouteBefore, 'Compose resume should update upstream hostPorts.');
  assert.equal((await curlPublic(stackWebHost, { auth: authPair })).status, 200);
  assert.equal((await curlPublic(stackApiHost, { auth: authPair })).status, 200);

  // Kill SSH tunnel -> maintenance reconnect -> mtime unchanged and "reload skipped" logged
  const mtimeBefore = (await stat(stackRouteFile)).mtimeMs;
  const hostPortMatch = /reverse_proxy 127\.0\.0\.1:(\d+)/.exec(stackRouteAfter);
  assert.ok(hostPortMatch, 'Route file must contain a reverse_proxy loopback port.');
  const psOutput = await run('ps', ['-eo', 'pid=,args=']);
  const tunnelPids = psOutput.split('\n')
    .filter(line => line.includes(`127.0.0.1:${hostPortMatch[1]}`) && line.includes('ssh'))
    .map(line => Number(line.trim().split(/\s+/)[0]))
    .filter(pid => Number.isInteger(pid) && pid > 1);
  assert.ok(tunnelPids.length >= 1, `Expected at least one SSH tunnel for port ${hostPortMatch[1]}.`);
  for (const pid of tunnelPids) process.kill(pid, 'SIGTERM');

  await until(async () => {
    const log = await readFile(join(home, 'daemon.log'), 'utf8').catch(() => '');
    if (!log.includes('reload skipped (unchanged)')) return false;
    const current = (await cli(['list'], { cwd: composeDir })).find(item => item.name === 'pub-stack');
    return !!current?.connected;
  }, 30000);
  const mtimeAfter = (await stat(stackRouteFile)).mtimeMs;
  assert.equal(mtimeAfter, mtimeBefore, 'Route file mtime must not change on idempotent reconnect.');

  // Cross-owner name collision: second AGENT_ENV_HOME with same instance name fails; first keeps serving
  const secondHome = join(directory, 'state-owner-2');
  const secondDir = join(cwd, 'collision-app');
  await mkdir(secondDir);
  await writeFile(join(secondDir, 'server.cjs'), echoScript);
  await writeFile(join(secondDir, 'agent-env.json'), JSON.stringify({
    public: { domain, box: boxConfig, tlsWaitSeconds: 15 },
    services: { web: { image: 'node:22-bookworm-slim', port: await freePort(), command: 'node server.cjs' } },
  }));
  const second = createCli(secondDir, secondHome);
  try {
    const collision = await second.invoke(['up', '--name', 'pub-stack', ...ssh], false);
    assert.notEqual(collision.code, 0);
    assert.match(collision.stderr, /published by another agent-env/);
    assert.equal((await curlPublic(stackWebHost, { auth: authPair })).status, 200);
  } finally {
    await second.invoke(['rm', '--all', '--purge'], false);
    await second.invoke(['daemon', 'stop'], false);
  }

  await cli(['rm', 'pub-stack', '--purge'], { cwd: composeDir });
  console.log('PASS: Phase 2 compose multi-service, resume, idempotent reconnect, and cross-owner collision.');
} finally {
  await test.cleanup();
}
