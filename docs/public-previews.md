# Public preview domains

## What you get

`agent-env up --public <domain>` publishes every HTTP service of an instance at `https://<instance>.<domain>` for the primary HTTP service and `https://<instance>--<service>.<domain>` for every additional HTTP service.
HTTP Basic auth is enabled by default through a box-owned Caddy snippet; the default snippet exempts `OPTIONS` preflights and requests carrying an `Authorization: Bearer ...` header (see [Preview password](#preview-password) for the caveat and strict variant).
`agent-env` writes one site file per instance in `/etc/caddy/agent-env.d/`, validates the full Caddy config before reloading, reloads Caddy, and deletes the file on `down` or `rm`.
Default localhost routing and the `.localhost` proxy stay unchanged.

## Requirements

- A Linux host with a public IPv4 address and ports 80 and 443 open.
- Docker (and Docker Compose if you run Compose stacks) on the host.
- SSH access for `agent-env` (or running `agent-env` directly on the host).
- `flock` and `curl` installed on the host.
- Caddy 2.8 or later running on the host network (systemd service, or a container with `--network host` and the same `/etc/caddy` paths mounted). Caddy must reach `127.0.0.1:<hostPort>` published by Docker on the host.

## Caddy: install or reuse

### Install Caddy on a fresh box

Install from the official Caddy apt repository on Debian or Ubuntu:

```sh
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update
sudo apt-get install -y caddy
```

Create a minimal `/etc/caddy/Caddyfile` with your email, the auth snippet (for stacks with Bearer-auth APIs such as the Agent Swarm example; see [Preview password](#preview-password) for the strict variant), and the route import:

```caddyfile
{
	email ops@example.com
}

(agent_env_auth) {
	@team_gate {
		not method OPTIONS
		not header Authorization "Bearer *"
	}
	basic_auth @team_gate {
		preview <bcrypt hash from caddy hash-password>
	}
}

import /etc/caddy/agent-env.d/*
```

### Reuse an existing Caddy

Run these four preflight checks on the box before editing `/etc/caddy/Caddyfile`:

1. Confirm Caddy is 2.8 or later (required for `basic_auth`; 2.10 or later is only needed for the wildcard TLS upgrade):

   ```sh
   caddy version
   ```

2. Confirm the admin API listens on `localhost:2019` (`admin off` in global options blocks reloads):

   ```sh
   curl -fsS http://localhost:2019/config/ >/dev/null
   ```

3. Check for load-time environment placeholders in the existing Caddyfile:

   ```sh
   grep -n '{\$' /etc/caddy/Caddyfile
   ```

   `caddy validate` and `caddy reload` adapt the Caddyfile inside the SSH user's process.
   Any `{$VAR}` placeholder resolves from the SSH user's environment rather than the systemd service environment, which can alter unrelated sites on reload.
   Convert hits to runtime `{env.VAR}` placeholders, or configure `public.box.caddy` to run with the service's environment.

4. Confirm validation succeeds as the exact SSH user `agent-env` will use, before making any edits:

   ```sh
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   ```

   Validation provisions modules and may open log files, so fix any permission or binary mismatch before proceeding. If the service runs a custom Caddy build or needs a wrapper (such as `sudo -n -u caddy /usr/bin/caddy`), set `public.box.caddy` in `agent-env.json` to that command prefix.

After all four checks pass, add the `(agent_env_auth)` snippet and `import /etc/caddy/agent-env.d/*` at the top level of `/etc/caddy/Caddyfile` after the global options block, without changing existing sites. The snippet must appear above the `import` line.

Validate, reload, and verify that existing sites still answer:

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

## Route directory

Create `/etc/caddy/agent-env.d` owned by group `caddy` and add the SSH user to that group:

```sh
sudo install -d -m 2775 -o root -g caddy /etc/caddy/agent-env.d
sudo usermod -aG caddy <ssh-user>
```

Reconnect SSH sessions so the new group membership takes effect.

`agent-env` only writes or deletes `<owner>--<instance>.caddy` files inside this directory.
Every publish, unpublish, and prune acquires `flock` on the directory, runs `caddy validate` on the full `/etc/caddy/Caddyfile`, and reloads Caddy only if validation passes.
If validation fails during publish, `agent-env` deletes the route file it just wrote, skips the reload, and exits non-zero so the running Caddy keeps its last good config.

## Wildcard DNS

Create one static `A` record pointing `*.<domain>` at the box's public IPv4 address (and an `AAAA` record if the box has IPv6).
`agent-env` never writes DNS records.

Verify resolution:

```sh
dig +short anything.<domain>
```

## Preview password

Generate a bcrypt hash interactively so the plaintext stays out of shell history:

```sh
caddy hash-password
```

Paste the hash into the `(agent_env_auth)` snippet in `/etc/caddy/Caddyfile` and store the plaintext password in your team password manager.
`agent-env` never sees or stores the credential.

Rotate the password by replacing the hash in `/etc/caddy/Caddyfile`, validating, and reloading Caddy.

The snippet above is for stacks whose APIs authenticate with their own Bearer token (such as the Agent Swarm example): it exempts `OPTIONS` preflight requests and any request carrying `Authorization: Bearer ...`.
Because Caddy does not validate the token, sending `Authorization: Bearer <anything>` is a one-header bypass around Basic auth for every service that does not validate Bearer tokens itself (for example, an unauthenticated web UI). `OPTIONS` requests also reach the upstream unauthenticated.

On boxes whose previews have no Bearer-auth API, use this strict variant instead (same snippet, without the `Bearer` exemption):

```caddyfile
(agent_env_auth) {
	@team_gate {
		not method OPTIONS
	}
	basic_auth @team_gate {
		preview <bcrypt hash from caddy hash-password>
	}
}
```

To disable auth for a single instance, set `"public": { "domain": "<domain>", "auth": false }` in `agent-env.json`.
There is no CLI flag to disable auth; `agent-env list` marks those instances with `auth: off`.

### Upgrading auth to SSO (`forward_auth`)

To replace the shared password with GitHub org SSO or another identity provider (for example, `oauth2-proxy` with cookie domain `.<domain>`), replace the body of `(agent_env_auth)` in `/etc/caddy/Caddyfile` with a `forward_auth` directive and reload Caddy.
No `agent-env` configuration change or release is needed.

## Use it

Pass `--public <domain>` on startup, or configure `public` in `agent-env.json` (or `AGENT_ENV_PUBLIC_DOMAIN` in your shell):

```sh
agent-env up --name demo --ssh <box> --public <domain>
```

Or in `agent-env.json`:

```json
{
  "public": {
    "domain": "<domain>"
  }
}
```

Check auth and routing:

```sh
curl -I https://demo.<domain>
# HTTP/2 401

curl -I -u preview:<password> https://demo.<domain>
# HTTP/2 200
```

Stop or remove the instance to delete its route file and reload Caddy:

```sh
agent-env down demo
agent-env rm demo
```

### Public URL environment variables

When `public` is enabled, `agent-env` injects `AGENT_ENV_PUBLIC_URL_<SERVICE>` into `spec.env` for every HTTP service (service name uppercased, `-` replaced with `_`), for example `AGENT_ENV_PUBLIC_URL_WEB=https://demo.<domain>` and `AGENT_ENV_PUBLIC_URL_API=https://demo--api.<domain>`.
Docker services receive these variables directly, and Compose interpolation picks them up (for example `CORS_ALLOWED_ORIGINS: http://localhost:4574${AGENT_ENV_PUBLIC_URL_UI:+,${AGENT_ENV_PUBLIC_URL_UI}}` and `APP_URL: ${AGENT_ENV_PUBLIC_URL_UI:-http://localhost:4574}`).
These URLs are not treated as secrets.

### Cleaning up stale routes (optional box cron)

Daemon startup reconciles its own stale routes automatically.
To sweep routes left behind by vanished controllers across all owners, run:

```sh
agent-env public prune --all-owners --dry-run
agent-env public prune --all-owners
```

`--all-owners` deletes another owner's route file only when `docker ps --filter label=agent-env.owner=<owner>` shows no running container publishing any of that file's upstream loopback ports.
On a shared box where `agent-env` is installed locally, you can run `agent-env public prune --all-owners` from an hourly cron job or systemd timer as the box user.

## When things fail

- **`Caddy config is invalid; nothing was reloaded:`** `caddy validate` failed on `/etc/caddy/Caddyfile` (for example, `(agent_env_auth)` is missing or another site in the Caddyfile has a syntax error). `agent-env` deleted the route file it just wrote and did not touch the running Caddy. Fix the Caddyfile and retry.
- **`<host> is published by another agent-env (<owner>--<instance>). Rename this instance.`** Another controller already owns that hostname on the box. Use a different `--name`.
- **Stale routes after a controller crash:** run `agent-env public prune --ssh <box>` (or `--all-owners` to remove routes whose Docker containers are gone, checked via `agent-env.owner` labels; add `--dry-run` to inspect first).
- **Certificate issuance rate limits:** v1 issues one certificate per preview hostname through HTTP-01 (re-using an instance name reuses its cached certificate). Let's Encrypt limits new certificates to 50 per registered domain per 7 days. If you create more than ~20 new preview hostnames per week or see rate-limit errors in Caddy logs, upgrade the box Caddyfile (Caddy 2.10+) with a DNS-01 wildcard site block:

  ```caddyfile
  *.<domain> {
  	tls {
  		dns <provider> <token>
  	}
  	abort
  }
  ```

  Caddy 2.10+ automatically serves matching individual subdomain blocks with that managed wildcard certificate without changing `agent-env`.

## Our setup

We point `*.env.desplega.sh` at `desplega-main`, reusing its existing Caddy.
Previews never run on the production swarm box.

```json
{
  "public": {
    "domain": "env.desplega.sh"
  }
}
```
