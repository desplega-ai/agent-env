import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';

const instance = process.env.AGENT_SWARM_INSTANCE ?? 'swarm-example';
const apiKey = process.env.AGENT_SWARM_API_KEY;
assert.ok(apiKey, 'Provide a test-only AGENT_SWARM_API_KEY.');
const readOnly = process.argv.includes('--read-only');
const publicMode = process.argv.includes('--public');
const path = '/api/kv/_/agent-env-example/persistence';
const value = 'agent-env-local-persistence-check';

function request(port, reqPath, { method = 'GET', authenticated = false, body, named = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method,
      headers: {
        host: `${named ? `${instance}.localhost` : 'localhost'}:${port}`,
        ...(authenticated ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text, headers: response.headers }));
    });
    req.setTimeout(15000, () => req.destroy(new Error('The local HTTP request timed out.')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function requestPublic(baseUrl, reqPath, { method = 'GET', bearer = false, basicAuth, body } = {}) {
  const url = new URL(reqPath, baseUrl);
  const port = process.env.AGENT_ENV_PUBLIC_HTTPS_PORT ? Number(process.env.AGENT_ENV_PUBLIC_HTTPS_PORT) : (url.port ? Number(url.port) : 443);
  const resolveIp = process.env.AGENT_ENV_PUBLIC_RESOLVE || undefined;
  const insecure = process.env.AGENT_ENV_PUBLIC_INSECURE === '1';
  const hostHeader = port === 443 ? url.hostname : `${url.hostname}:${port}`;
  const headers = {
    host: hostHeader,
    ...(bearer ? { authorization: `Bearer ${apiKey}` } : {}),
    ...(basicAuth ? { authorization: `Basic ${Buffer.from(basicAuth).toString('base64')}` } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: resolveIp ?? url.hostname,
      port,
      servername: url.hostname,
      rejectUnauthorized: !insecure,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, text, headers: response.headers }));
    });
    req.setTimeout(15000, () => req.destroy(new Error('The public HTTPS request timed out.')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

if (publicMode) {
  const domain = process.env.AGENT_ENV_PUBLIC_DOMAIN;
  const apiUrl = process.env.AGENT_ENV_PUBLIC_API_URL ?? (domain ? `https://${instance}.${domain}` : undefined);
  const uiUrl = process.env.AGENT_ENV_PUBLIC_UI_URL ?? (domain ? `https://${instance}--ui.${domain}` : undefined);
  assert.ok(apiUrl && uiUrl, 'Provide AGENT_ENV_PUBLIC_DOMAIN or both AGENT_ENV_PUBLIC_API_URL and AGENT_ENV_PUBLIC_UI_URL.');
  const basicAuth = process.env.AGENT_ENV_PUBLIC_AUTH;

  const health = await requestPublic(apiUrl, '/health', { bearer: true });
  assert.equal(health.status, 200, 'The public API health request with Bearer auth must succeed.');
  assert.equal(JSON.parse(health.text).status, 'ok');

  if (!readOnly) {
    const write = await requestPublic(apiUrl, path, { method: 'PUT', bearer: true, body: { value } });
    assert.equal(write.status, 200, 'The public API write with Bearer auth must succeed.');
    assert.equal(JSON.parse(write.text).value, value);
  }
  const read = await requestPublic(apiUrl, path, { bearer: true });
  assert.equal(read.status, 200, 'The public API read with Bearer auth must succeed.');
  assert.equal(JSON.parse(read.text).value, value);

  if (basicAuth) {
    const unauthUi = await requestPublic(uiUrl, '/');
    assert.equal(unauthUi.status, 401, 'The public dashboard must require team credentials without basic auth.');
  }
  const ui = await requestPublic(uiUrl, '/', { basicAuth });
  assert.equal(ui.status, 200, 'The public dashboard document must load with team credentials.');
  assert.match(ui.text, /\/src\/main\.tsx/);
  const module = await requestPublic(uiUrl, '/src/main.tsx', { basicAuth });
  assert.equal(module.status, 200, 'Vite must transform the real application entry through the public route.');
  assert.match(module.headers['content-type'], /javascript/);

  console.log(`PASS: public preview ${readOnly ? 'retained KV value' : 'KV write/read'}, API Bearer bypass, UI team auth, dashboard HTML, and transformed entry.`);
  process.exit(0);
}

for (const named of [true, false]) {
  const health = await request(4313, '/health', { named });
  assert.equal(health.status, 200, 'The API health request must succeed.');
  assert.equal(JSON.parse(health.text).status, 'ok');
}
assert.equal((await request(4313, path)).status, 401, 'The API must require authentication.');
if (!readOnly) {
  const write = await request(4313, path, { method: 'PUT', authenticated: true, body: { value } });
  assert.equal(write.status, 200, 'The API write must succeed.');
  assert.equal(JSON.parse(write.text).value, value);
}
for (const port of [4313, 4574]) {
  const read = await request(port, path, { authenticated: true });
  assert.equal(read.status, 200, 'The direct or proxied API read must succeed.');
  assert.equal(JSON.parse(read.text).value, value);
}
const ui = await request(4574, '/');
assert.equal(ui.status, 200, 'The dashboard document must load.');
assert.match(ui.text, /\/src\/main\.tsx/);
const module = await request(4574, '/src/main.tsx');
assert.equal(module.status, 200, 'Vite must transform the real application entry.');
assert.match(module.headers['content-type'], /javascript/);
assert.equal((await request(4574, '/health')).status, 200, 'The dashboard proxy must reach the API.');
console.log(`PASS: ${readOnly ? 'retained KV value' : 'KV write/read'}, authentication, named and selected localhost API routes, dashboard HTML, transformed entry, and dashboard API proxy.`);
