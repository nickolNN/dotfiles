---
name: devops-recipes
description: Use when the devops step finds the repository is a shell / micro-frontend workspace or sits behind a proxy — recipes for nginx non-root, docker-compose translation, proxy config, recognising the micro-frontend shape.
---

# DevOps recipes: micro-frontend workspaces

On-demand recipes for the devops step. The devops prompt owns the universal
rules — the port contract, the entry-repo rule, the docker-in-docker ban, the
standalone `DEV_SERVER.sh`. Read only the section your situation matches; a
standalone repo needs none of this.

Two terms the recipes use:

- **entry port** — the single public workspace port the devops prompt names.
  The engine passes it as `$PORT` to the entry repo's `DEV_SERVER.sh`; write
  the concrete number wherever a template below says `<entry-port>`.
- **workspace root** — the parent of the repository directory.
  `WORKSPACE_INSTRUCTIONS.md` and `nginx-workspace.conf` live there, outside
  every repo's git tree.

## Recognise the micro-frontend shape

Many enterprise frontends are **not** one app. They are a *shell* plus N
*remotes/services*, each a separate repository, each served under its own URL
path prefix, all reachable through one origin. Signals that you are looking at
such a set:

- `nginx-local/`, `nginx.conf`, `default.conf`, `docker-compose.yaml` in a repo
  root — a committed local proxy setup.
- `servePath` / `baseHref` in `angular.json`, or `base:` in `vite.config.*`, set
  to a subpath such as `/services/drive/` — the app is mounted below `/`.
- Module Federation: `remoteEntry.js`, `exposes`/`remotes` in
  `webpack.config.*`/`vite.config.*`, or a `remoteComponentsUrl`-style runtime
  key in `src/assets/vars.json` / `config.json`.
- A repo that renders only a login/navigation frame while everything else is
  loaded at runtime — that repo is the **shell**.

Consequence: to make such a workspace *usable*, all services must run **at the
same time** behind one proxy. "Run them one by one on the same port" is a
failure, not a workaround — the shell would load with every remote missing.

## Translate docker-compose into a native nginx run

The task container cannot run docker (the devops prompt owns that ban); run the
same proxy **natively** — nginx is available. Translate the committed compose
file with this table:

| docker-compose says | native equivalent |
| --- | --- |
| `ports: - 4300:4300` | nginx `listen 4300;` (the port is already the container's) |
| `volumes: - ./conf.d/:/etc/nginx/conf.d` | keep the `server{}` blocks, `include` them from your own `nginx.conf` |
| `volumes: - ../dist/app/browser:/usr/share/nginx/html/app` | point `alias`/`root` at the **real build output path** in this workspace |
| `proxy_pass http://host.docker.internal:4201` | `proxy_pass http://127.0.0.1:4201` — nginx now shares the network namespace with the dev servers |
| `extra_hosts: host.docker.internal:host-gateway` | drop it; nothing to map |
| `image: nginx:latest` | the local `nginx` binary (`nginx -v` to confirm) |

Everything else in the config (locations, rewrites, `try_files`, WebSocket
upgrade headers, cache-control for `remoteEntry.js`) carries over unchanged —
preserve it, it encodes the real routing contract.

## Proxy config (devops step 7)

Derive the config from the committed `nginx-local/conf.d/*.conf` using the
translation table above. Store it **outside** the repositories — at the
workspace root as `nginx-workspace.conf` — so no repo's git tree is polluted.
Route only to services that are actually running here; for a service whose repo
is cloned but not installed, emit the `location` block commented out with a
one-line reason.

## Non-root nginx config

You run as an unprivileged user: no `/var/log/nginx`, no `/var/lib/nginx`, no
`user` directive, no ports < 1024. Put every writable path under the workspace
or `/tmp`. Substitute `<repo-name>` and `<entry-port>`; the `alias` path is the
shell's real build output, and each service port is the one recorded in
`WORKSPACE_INSTRUCTIONS.md`:

```nginx
pid        /tmp/nginx-<repo-name>.pid;
error_log  /tmp/nginx-<repo-name>.error.log warn;

events { worker_connections 1024; }

http {
    client_body_temp_path /tmp/nginx-<repo-name>-client;
    proxy_temp_path       /tmp/nginx-<repo-name>-proxy;
    fastcgi_temp_path     /tmp/nginx-<repo-name>-fastcgi;
    uwsgi_temp_path       /tmp/nginx-<repo-name>-uwsgi;
    scgi_temp_path        /tmp/nginx-<repo-name>-scgi;
    access_log            /tmp/nginx-<repo-name>.access.log;

    include       /etc/nginx/mime.types;
    default_type  application/octet-stream;

    server {
        listen       <entry-port>;
        server_name  _;

        location / {
            alias /abs/path/to/shell/dist/;
            try_files $uri $uri/ /index.html;
        }

        location /services/service {
            proxy_pass http://127.0.0.1:4201;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection "upgrade";
        }
    }
}
```

One `location` per service, ports as recorded in `WORKSPACE_INSTRUCTIONS.md`.

Validate before starting, and always pass a prefix so relative paths resolve:

```bash
nginx -t -c /abs/path/nginx.conf -p /abs/path
nginx    -c /abs/path/nginx.conf -p /abs/path
nginx -s stop -c /abs/path/nginx.conf -p /abs/path
```

If `mime.types` is not at `/etc/nginx/mime.types`, find it
(`find / -name mime.types -path '*nginx*' 2>/dev/null`) or drop the `include`
and set `default_type text/html` — a missing MIME map breaks CSS/JS loading, not
routing.

## No nginx binary?

Prefer nginx when present. If it is genuinely unavailable, write a small Node
reverse proxy instead (node is always installed) — one `http.createServer`, a
path-prefix → `http://127.0.0.1:PORT` map, pipe both directions, and forward
the `upgrade` event for WebSockets. Keep it in the workspace, document it, and
say in `## Notes` that nginx was missing. Do not spend the run trying to
install nginx.

## DEV_SERVER.sh variants (devops step 6)

The universal rules stay in the devops prompt: foreground, `0.0.0.0`,
`chmod +x`, the entry script honors `$PORT`, and only the entry repo's script
is adopted by the engine. These are the workspace-shaped variants.

Shell of a micro-frontend set — point the config at the entry port, then run
the proxy in the foreground. The config lives at the workspace root, one level
above the repo:

```bash
#!/bin/bash
set -e
cd "$(dirname "$0")"
WORKSPACE_ROOT="$(cd .. && pwd)"
ENTRY_PORT="${PORT:-<entry-port>}"
sed -i "s/^listen .*/listen ${ENTRY_PORT};/" "$WORKSPACE_ROOT/nginx-workspace.conf"
nginx -c "$WORKSPACE_ROOT/nginx-workspace.conf" -p "$WORKSPACE_ROOT" -g 'daemon off;'
```

Upstream service — its **own** claimed port, never the entry port. Upstreams
ignore `$PORT` (only the entry script honors it), so the script unsets it and
an inherited value cannot leak into the upstream's port. `<this-repo-port>` is
the free port claimed in `WORKSPACE_INSTRUCTIONS.md`, outside the allocator
range:

```bash
#!/bin/bash
cd "$(dirname "$0")"
unset PORT
npx ng serve --host 0.0.0.0 --port <this-repo-port>
```

No dev server in the project — serve the built output or the static files.
Entry repo:

```bash
python3 -m http.server "${PORT:-<entry-port>}" --bind 0.0.0.0
```

An upstream serving static files uses its own claimed port instead of `$PORT`.