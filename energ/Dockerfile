FROM --platform=$BUILDPLATFORM node:24-bookworm

ARG TARGETARCH

# ── Extra CA certificates (optional) ─────────────────────────────
# Deployment instructions (what to drop here, how to find/verify a CA):
# energ/certs/README.md. The folder is a gitignored drop folder;
# the build must succeed with ZERO certificates (the normal case).
#
# Load-bearing details of the loop below:
#   · rename to .crt — update-ca-certificates ignores other extensions.
#   · the Node bundle is created even when empty: Node ignores an empty
#     file silently, a MISSING one warns on every start (NODE_EXTRA_CA_CERTS).
#   · grep -e before every "-----" pattern — otherwise grep reads it as an
#     option, exits 2, and every file is silently skipped.
#   · files present but none usable → FAIL (a silently untrusted store
#     would look like success).
#   · content filter: update-ca-certificates appends whatever a .crt holds
#     without inspecting it, so reject keys / non-certificates here.
COPY energ/certs/ /tmp/agent-cas/
RUN set -eu; \
    bundle=/usr/local/share/ca-certificates/agent-extra-ca.pem; \
    : > "$bundle"; \
    found=0; seen=0; \
    for f in /tmp/agent-cas/*; do \
      case "$f" in *.pem|*.crt) ;; *) continue ;; esac; \
      [ -f "$f" ] || continue; \
      seen=$((seen + 1)); \
      name=$(basename "$f"); \
      if grep -qs -e "-----BEGIN .*PRIVATE KEY-----" "$f"; then \
        echo "CA: refusing $name — private key, not a certificate" >&2; \
        continue; \
      fi; \
      if ! grep -qs -e "-----BEGIN CERTIFICATE-----" "$f"; then \
        echo "CA: skipping $name — no PEM certificate in it" >&2; \
        continue; \
      fi; \
      dst="/usr/local/share/ca-certificates/${name%.*}.crt"; \
      if [ -e "$dst" ]; then \
        echo "CA: $dst already provided by another file — overwriting" >&2; \
      fi; \
      install -m 644 "$f" "$dst"; \
      cat "$f" >> "$bundle"; \
      found=$((found + 1)); \
    done; \
    if [ "$seen" -gt 0 ] && [ "$found" -eq 0 ]; then \
      echo "CA: ERROR — $seen file(s) in energ/certs/, none of them usable." >&2; \
      echo "    Each was reported above; a certificate must contain BEGIN CERTIFICATE." >&2; \
      exit 1; \
    fi; \
    if [ "$found" -gt 0 ]; then update-ca-certificates; fi; \
    rm -rf /tmp/agent-cas; \
    echo "CA: $found extra certificate file(s) trusted (0 = standard Debian store, fine)"
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/agent-extra-ca.pem

# ── Architecture mapping ───────────────────────────────────────
RUN if [ "$TARGETARCH" = "arm64" ]; then \
    NVIM_ARCH="arm64"; LUA_ARCH="arm64"; \
  else \
    NVIM_ARCH="x86_64"; LUA_ARCH="x64"; \
  fi \
  && echo "NVIM_ARCH=$NVIM_ARCH" >> /etc/environment \
  && echo "LUA_ARCH=$LUA_ARCH" >> /etc/environment

# ── System dependencies + gh CLI repo ──────────────────────────
# tini   → PID 1 init that reaps orphaned/zombie children (MCP servers,
#          browser helpers) which a plain `sleep infinity` PID 1 ignores.
# git-lfs → pull/push LFS-tracked assets in cloned repos.
# nginx  → run a repo's micro-frontend proxy config NATIVELY (no
#          docker-in-docker). Repos ship `nginx-local/conf.d/*.conf` written
#          for docker-compose; the devops agent rewrites the paths/hosts and
#          serves them with `nginx -c`.
RUN apt-get update && apt-get install -y --no-install-recommends \
  git git-lfs curl jq build-essential python3 unzip ripgrep fd-find fzf zsh \
  htop luarocks tini nginx-light \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && curl --retry 3 --retry-delay 5 --retry-all-errors -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# Go module proxy (and toolchain source). Default public; assemble.sh forwards
# the host $GOPROXY (e.g. a corporate Artifactory Go proxy exported in
# ~/.zshrc) so both `go install` modules and the toolchain itself come from
# there. The corporate URL stays in the host shell env, out of git — same
# pattern as the npm registry secret.
ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY}
# Artifactory's Go proxy serves a sumdb tree note Go cannot verify
# ("note has no verifiable signatures"), which blocks every go install.
# Disable the checksum database; integrity rests on the trusted proxy
# (corporate Artifactory or public proxy.golang.org). Override if needed.
ENV GOSUMDB=off

# ── Go toolchain ──────────────────────────────────────────────────
# Fetch the toolchain as the golang.org/toolchain module zip via GOPROXY
# (not go.dev/dl, which crawls on some corporate networks). The proxy —
# public proxy.golang.org or corporate Artifactory — serves the same bytes;
# the zip extracts to golang.org/toolchain@<ver>/, moved to /usr/local/go.
RUN . /etc/environment \
  && GO_VERSION=1.27.5 \
  && TC="v0.0.1-go${GO_VERSION}.linux-${TARGETARCH}" \
  && PROXY="${GOPROXY%%,*}" \
  && PROXY="${PROXY%%|*}" \
  && curl --retry 3 --retry-delay 5 --retry-all-errors -fsSL "${PROXY}/golang.org/toolchain/@v/${TC}.zip" -o /tmp/go.zip \
  && unzip -q /tmp/go.zip -d /tmp/gotc \
  && mv "/tmp/gotc/golang.org/toolchain@${TC}" /usr/local/go \
  && rm -rf /tmp/go.zip /tmp/gotc
ENV PATH="/usr/local/go/bin:${PATH}"

# ── Go tools (parallel) ────────────────────────────────────────
ENV GOBIN=/usr/local/bin
# Versions pinned, not @latest: the corporate Artifactory Go proxy caches
# stale @latest/@v/list metadata (gopls once resolved to ancient v0.13.2),
# and proxy.golang.org is unreachable from the build. Artifactory fetches
# pinned versions on demand; bump them like golangci-lint / lazygit below.
# gopls v0.24.0 needs Go >= 1.27, hence the 1.27.x toolchain above.
RUN for pkg in \
      github.com/go-delve/delve/cmd/dlv@v1.27.2 \
      golang.org/x/tools/cmd/goimports@v0.54.0 \
      golang.org/x/tools/gopls@v0.24.0 \
      github.com/parvez3019/go-swagger3@v1.2.3; do \
      for i in 1 2 3; do \
        go install "$pkg" && break; \
        echo "go install $pkg attempt $i failed, retrying..."; sleep 5; \
        [ "$i" -lt 3 ] || { echo "FATAL: go install $pkg failed after 3 attempts"; exit 1; }; \
      done; \
    done \
  # go-arch-lint: optional dev tool, known to lag behind bleeding-edge Go
  # releases. Try once; a failure must not block the image build.
  && go install github.com/fe3dback/go-arch-lint@latest \
     || echo 'WARNING: go-arch-lint not installed (likely Go version skew)' \
  # The compiled binaries live in $GOBIN; the module + build caches and the
  # /tmp/go-build* dirs the parallel installs left behind are ~850MB of pure
  # build residue. Clean them in THIS layer (a later rm would only whiteout).
  && go clean -cache -modcache \
  && rm -rf /tmp/go-build*

# ── golangci-lint ─────────────────────────────────────────────────
# Pinned tag (never releases/latest) with per-arch sha256 taken from the
# release's published golangci-lint-<ver>-checksums.txt, verified before the
# binary is extracted — the same fetch()/sha256sum pattern as the pi-lens aux
# binaries below. Best-effort: a failed fetch or a hash mismatch is WARN +
# skip, never a build failure. Bump the tag and both hashes together.
RUN GCI_TAG=v2.16.0; \
    case "${TARGETARCH}" in \
      amd64) GCI_SHA=9bb2f6f4a1d527a30f4dbf185efcb6435e86578f3bef62eb0a476467ca15e758 ;; \
      arm64) GCI_SHA=528fd13315d32c624407cbd1f8e0193cbb469c3911ff5c998fbc5a40091e1066 ;; \
      *) GCI_SHA=""; echo "WARN: golangci-lint publishes no asset for TARGETARCH=${TARGETARCH} — skipping" ;; \
    esac; \
    fetch() { curl -fL --connect-timeout 15 --max-time 600 "$1" -o "$2" \
      || { echo "WARN: golangci-lint fetch failed: $1"; rm -f "$2"; return 0; }; \
      printf '%s  %s\n' "$3" "$2" | sha256sum -c - >/dev/null 2>&1 \
      || { echo "WARN: golangci-lint sha256 mismatch: $1"; rm -f "$2"; }; }; \
    if [ -n "$GCI_SHA" ]; then \
      fetch "https://github.com/golangci/golangci-lint/releases/download/${GCI_TAG}/golangci-lint-${GCI_TAG#v}-linux-${TARGETARCH}.tar.gz" /tmp/golangci-lint.tar.gz "$GCI_SHA"; \
      if [ -f /tmp/golangci-lint.tar.gz ]; then \
        tar xzf /tmp/golangci-lint.tar.gz -C /usr/local/bin --strip-components=1 "golangci-lint-${GCI_TAG#v}-linux-${TARGETARCH}/golangci-lint" \
          || echo "WARN: golangci-lint extract failed"; \
        rm -f /tmp/golangci-lint.tar.gz; \
      fi; \
    fi

# ── lazygit ───────────────────────────────────────────────────────
# Pinned tag + per-arch sha256 from the release's published checksums.txt,
# verified before extraction — the same best-effort fetch() pattern as
# golangci-lint above (WARN + skip, never a build failure). Lazygit assets
# use a lowercase GOOS and its own arch names (`x86_64`, not `amd64`).
# Bump the tag and both hashes together.
RUN LG_TAG=v0.68.0; \
    case "${TARGETARCH}" in \
      amd64) LG_ARCH=x86_64; LG_SHA=a6d8b2b1e193f5a51cd69d7f33009d38842e57740a38099deb0a2865cd7c58a4 ;; \
      arm64) LG_ARCH=arm64; LG_SHA=13b33efd07da18bb72728c794aafbcd5a5f6dd21ad427a235e4edf161660ccce ;; \
      *) LG_ARCH=""; LG_SHA=""; echo "WARN: lazygit publishes no asset for TARGETARCH=${TARGETARCH} — skipping" ;; \
    esac; \
    fetch() { curl -fL --connect-timeout 15 --max-time 600 "$1" -o "$2" \
      || { echo "WARN: lazygit fetch failed: $1"; rm -f "$2"; return 0; }; \
      printf '%s  %s\n' "$3" "$2" | sha256sum -c - >/dev/null 2>&1 \
      || { echo "WARN: lazygit sha256 mismatch: $1"; rm -f "$2"; }; }; \
    if [ -n "$LG_SHA" ]; then \
      fetch "https://github.com/jesseduffield/lazygit/releases/download/${LG_TAG}/lazygit_${LG_TAG#v}_linux_${LG_ARCH}.tar.gz" /tmp/lazygit.tar.gz "$LG_SHA"; \
      if [ -f /tmp/lazygit.tar.gz ]; then \
        tar xzf /tmp/lazygit.tar.gz -C /usr/local/bin lazygit \
          || echo "WARN: lazygit extract failed"; \
        rm -f /tmp/lazygit.tar.gz; \
      fi; \
    fi

# ── Neovim (from official releases) ──────────────────────────────
RUN . /etc/environment \
  && curl --retry 3 --retry-delay 5 --retry-all-errors -fsSL "https://github.com/neovim/neovim/releases/download/stable/nvim-linux-${NVIM_ARCH}.tar.gz" \
  | tar xz -C /usr/local --strip-components=1

# ── Shared, world-readable caches for tools installed as root ────
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# Playwright browser CDN: cdn.playwright.dev (Azure Front Door) is blocked on
# some corporate networks; npmmirror mirrors the same builds. Overridable:
# --build-arg PLAYWRIGHT_DOWNLOAD_HOST= (empty) restores the default CDN.
ARG PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
ENV PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_DOWNLOAD_HOST}

# npm 11 (node:24) gates lifecycle scripts behind allow-scripts and blocks
# postinstalls by default; native packages need them (agent-browser's binary
# link, node-gyp prebuilds). Allow all scripts for this dev-tooling image —
# build steps and runtime pi installs alike.
ENV npm_config_dangerously_allow_all_scripts=true

# ── Node tools (LSP servers, formatters, linters) ────────────────
# npm (not bun): npm runs postinstalls — agent-browser links its own native
# binary (@agent-browser/cli-linux-<arch>-gnu) — and resolves node-ABI
# prebuilds correctly. bun blocked postinstalls (manual symlink workaround)
# and mishandled some native ABIs; the build is network-bound, so its faster
# resolve bought little. Registry/auth come from the secret .npmrc mounted
# below: host Artifactory when reachable, else public npmjs (see assemble.sh).
# PUPPETEER_SKIP_DOWNLOAD: puppeteer's postinstall would otherwise pull
# Chrome-for-Testing (~660MB); the image uses system Chromium instead.
# Retry loop: Angular publishes @angular/cli before its @angular-devkit/*
# deps, so an unversioned install can hit a registry-propagation window
# where `latest` resolves but the just-published transitive deps do not.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    for i in 1 2 3; do \
      PUPPETEER_SKIP_DOWNLOAD=1 NG_CLI_ANALYTICS=false npm install -g \
        eslint_d stylelint \
        typescript-language-server bash-language-server \
        vscode-langservers-extracted @angular/language-server \
        @angular/cli playwright puppeteer \
        agent-browser skills \
        && break; \
      echo "Node tools install attempt $i failed, retrying..."; sleep 5; \
      [ "$i" -lt 3 ] || { echo "FATAL: node tools install failed after 3 attempts"; exit 1; }; \
    done \
  && corepack enable \
  && npm cache clean --force

# ── Browser-automation browsers ────────────────────────────────
# Install apt libs via the globally-installed playwright CLI (no npx fetch).
RUN playwright install-deps chromium firefox webkit \
  && mkdir -p "$PLAYWRIGHT_BROWSERS_PATH" \
  && chmod 777 "$PLAYWRIGHT_BROWSERS_PATH" \
  && for i in 1 2 3; do \
       playwright install chromium firefox webkit && break; \
       echo "Playwright browser install attempt $i failed, retrying..."; sleep 5; \
       [ "$i" -lt 3 ] || { echo "FATAL: playwright install failed after 3 attempts"; exit 1; }; \
     done \
  # playwright install создаёт .links/ с правами 755 (root-only запись) —
  # без chmod -R последующие вызовы playwright install (в т.ч. из проектов,
  # где агент работает под uid 1000) падают с EACCES на .links/. Рекурсивный
  # chmod после установки чинит это для всех агентов в контейнере.
  && chmod -R 777 "$PLAYWRIGHT_BROWSERS_PATH" \
  # Puppeteer's Chrome-for-Testing would duplicate the Playwright Chromium
  # installed just above. The puppeteer API stays available, but resolves the
  # shared system Chromium via PUPPETEER_EXECUTABLE_PATH (set with the
  # agent-browser ENV further down) instead of downloading ~660MB more.
  #
  # agent-browser needs a discoverable Chrome/Chromium binary.
  # Chrome for Testing has no Linux ARM64 build, so install
  # system Chromium (Debian bookworm ships one) and point
  # agent-browser at it via AGENT_BROWSER_EXECUTABLE_PATH (set in
  # the ENV below).  Playwright's install-deps above already pulled
  # the shared libraries agent-browser expects.  Do NOT run
  # `agent-browser install` here: it only downloads Chrome for
  # Testing, which fails on ARM64.
  # Smoke-test the agent-browser→Chromium wiring now (`doctor` does a
  # live headless launch); --no-sandbox is required in containers.
  && apt-get update && apt-get install -y --no-install-recommends chromium \
  && AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
     AGENT_BROWSER_ARGS="--no-sandbox,--disable-dev-shm-usage" \
     agent-browser doctor --offline \
  && rm -rf /var/lib/apt/lists/*

# Browserless: separate service (browserless/chrome), not installed here.
#   Run alongside: docker run -p 3000:3000 browserless/chrome

# ── Lua LSP ──────────────────────────────────────────────────────
RUN . /etc/environment \
  && curl --retry 3 --retry-delay 5 --retry-all-errors -fsSL "https://github.com/LuaLS/lua-language-server/releases/download/3.14.0/lua-language-server-3.14.0-linux-${LUA_ARCH}.tar.gz" \
  | tar xz -C /usr/local/bin

# ── web-search-mcp ───────────────────────────────────────────────
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    git clone --depth 1 https://github.com/mrkrsl/web-search-mcp.git /opt/web-search-mcp \
  && cd /opt/web-search-mcp \
  # Skip playwright-core's postinstall browser download (npm runs postinstalls,
  # unlike bun): the global playwright above already installed the browsers and
  # the aliases below bridge this repo's pinned revision names onto them.
  && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=1 npm install \
  && npm run build \
  # This repo pins an older playwright-core, while the global playwright
  # above installed newer revisions into PLAYWRIGHT_BROWSERS_PATH. Skip the
  # duplicate browser download and alias the pinned revision names onto the
  # installed builds — Playwright resolves builds purely by directory name.
  # Both sides are derived at build time so a Playwright bump can't leave
  # the aliases dangling: the pinned names come from the repo's own
  # browsers.json, the targets are the newest installed dir of each kind.
  #
  # chromium needs extra care: versions ≥1.63 lay out the binary at
  # chrome-linux-arm64/chrome (or -x64), while 1.54.2 expects the generic
  # chrome-linux/chrome. A bare top-level symlink doesn't bridge the inner
  # arch-suffix. For chromium we create a thunk directory with inner aliases;
  # other browsers (firefox, webkit, ffmpeg) get a plain symlink.
  && PW_BROWSERS_JSON=/opt/web-search-mcp/node_modules/playwright-core/browsers.json \
  && cd "$PLAYWRIGHT_BROWSERS_PATH" \
  && jq -r '.browsers[] | select(.installByDefault) | "\(.name) \(.revision)"' \
       "$PW_BROWSERS_JSON" \
     | while read -r name rev; do \
         base="$(printf '%s' "$name" | tr '-' '_')"; \
         dir="${base}-${rev}"; \
         [ -e "$dir" ] && continue; \
         target="$(find . -maxdepth 1 -mindepth 1 -type d -name "${base}-*" | sort -V | tail -n1)"; \
         if [ -z "$target" ]; then continue; fi; \
         case "$base" in \
           chromium*) \
             # Inner layout changed from chrome-linux/{chrome,headless_shell}
             # to chrome-linux-<arch>/chrome with headless in a separate dir.
             # The headless_shell entry (chromium_headless_shell) also needs
             # a thunk — the 1.54.2 inner path chrome-linux/headless_shell
             # resolves to chrome-headless-shell-linux-<arch>/ in 1.63.
             # Try a thunk dir with inner aliases; if the expected layout is
             # absent, fall back to plain symlink so the build doesn't break.
             { mkdir -p "$dir/chrome-linux" && \
               if [ "$base" = "chromium" ]; then \
                 # Main chromium: chrome from own dir, headless_shell from
                 # the separate headless_shell dir
                 src_chrome="$(find "$target" -maxdepth 2 -name chrome \
                                -not -path '*/nacl*' | head -n1)" && \
                 hs_src_dir="$(find . -maxdepth 1 -type d \
                                -name 'chromium_headless_shell-*' | sort -V | tail -n1)"; \
               else \
                 # chromium_headless_shell: only headless_shell, from own dir
                 src_chrome=""; \
                 hs_src_dir="$target"; \
               fi && \
               { [ -z "$src_chrome" ] || \
                 ln -sf "../../${src_chrome#./}" "$dir/chrome-linux/chrome"; } && \
               src_hs="$(find "$hs_src_dir" -maxdepth 2 \
                          -name 'chrome-headless-shell' | head -n1)" && \
               [ -n "$src_hs" ] && \
               ln -sf "../../${src_hs#./}" "$dir/chrome-linux/headless_shell" && \
               echo "  alias $dir -> thunk"; } || \
             { rm -rf "$dir" && ln -sfn "${target#./}" "$dir" && \
               printf '  WARNING: chromium thunk failed for %s, fallback symlink %s -> %s\n' \
                 "$dir" "$dir" "${target#./}"; };; \
           *) \
             ln -sfn "${target#./}" "$dir" && \
             echo "  alias $dir -> ${target#./}";; \
         esac; \
       done

# ── UID/GID alignment with host ──────────────────────────────────
ARG AGENT_UID=1000
ARG AGENT_GID=1000

# PENDING (next deliberate full rebuild): add `-n agent` to groupmod so the
# group matches the user and `agent:agent` resolves. Without it the primary
# group stays `node` (gid 1000), and `chown -R agent:agent` in a RUN fails
# with "invalid group" — BuildKit only tolerates that string in
# `COPY --chown`, where it silently drops the group and writes agent:node.
# Deferred because this layer sits before every heavy install, so editing it
# invalidates the whole downstream cache. Ownership is correct either way:
# files land on $AGENT_UID / $AGENT_GID, i.e. the host user. Note that when
# AGENT_GID names an existing Debian group (the macOS default 20 = dialout),
# `id` prints that name — the gid is what matters, the name is cosmetic.
RUN groupmod -o -g $AGENT_GID node \
  && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node

# ── Pi coding agent ──────────────────────────────────────────────
# Point agent-browser at system Chromium (Chrome for Testing has no ARM64).
# --no-sandbox is required to launch Chromium inside a container.
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
    AGENT_BROWSER_ARGS="--no-sandbox,--disable-dev-shm-usage" \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    npm install -g @earendil-works/pi-coding-agent \
  && npm cache clean --force

USER agent
WORKDIR /home/agent
ENV GOPATH="/home/agent/go"
ENV PATH="/home/agent/go/bin:${PATH}"

# ── Seed pi config so package installs find the packages to install ──
# Host pi/settings.json is copied later (kept LAST so dotfile edits don't
# invalidate the heavy installs). Seed a minimal config now; the finalize
# step below merges the installed `packages` back in. No `npmCommand` is
# set, so pi falls back to its default `npm` backend.
# This seed list is AUTHORITATIVE: finalize overwrites the host's `packages`
# with what was installed here, so a package listed only in host
# pi/settings.json (e.g. pi-token-speed) silently never lands in the image.
RUN BASE_PKGS='{"packages":["npm:pi-lens","npm:@narumitw/pi-goal","npm:pi-memory","npm:pi-token-speed"]}' \
  && mkdir -p /home/agent/.pi/agent/npm /home/agent/.pi/agent/sessions \
               /home/agent/.pi/agent/memory \
  && printf '%s\n' "$BASE_PKGS" > /home/agent/.pi/agent/settings.json \
  && printf '%s\n' '{"name":"pi-extensions","private":true}' \
       > /home/agent/.pi/agent/npm/package.json

# ── Pi packages: ONE install of everything in settings.json ─────
# `pi update --extensions` resolves + installs every package listed in
# settings.json in a single `npm install` (the old approach ran 4× `pi
# install` + a separate update, each a full `npm install`).
RUN --mount=type=secret,id=npmrc,target=/home/agent/.npmrc,mode=0444 \
    for i in 1 2 3; do \
      pi update --extensions --no-approve && break; \
      echo "Pi packages attempt $i failed, retrying..."; sleep 5; \
      [ "$i" -lt 3 ] || { echo "FATAL: pi package install failed after 3 attempts"; exit 1; }; \
    done \
  # Drop install/download caches in the SAME layer that produced them (a
  # later `rm` only whiteouts and still ships the bytes). yarn/go-build are
  # defensive: today they are runtime caches, but if a future install step
  # populates them they must not be baked into the image.
  && rm -rf /home/agent/.npm /home/agent/.cache/yarn \
            /home/agent/.cache/go-build

# ── Remote skills: skills CLI (codeload tarballs) ─────────────────
# Format: repo:subpath; skill name = basename(subpath). preflight.sh
# parses this same list. The CLI fetches each repo as a codeload.github.com
# tarball (one CDN HTTPS GET) instead of the git protocol. The old
# parallel-git-clone block existed because early skills CLI versions hung in
# simple-git; v1.10+ is tarball-first (git clone is only its rate-limit
# fallback) and runs non-interactively with --global --yes. --bypass-audit
# keeps the build independent of skills.sh (audit + telemetry live there).
# `writing-great-skills` was renamed upstream to `writing-for-agents`
# (mattpocock/skills) — only the live name is listed; a missing/renamed skill
# exits 1 (SKILLS_NO_MATCHING_SKILLS) and the dir check below fails the build.
RUN git config --global protocol.version 2 \
  && git config --global --add safe.directory /home/agent/workspace \
  && export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/true \
  && mkdir -p "$HOME/.agents/skills" \
  && set -- \
       "vercel-labs/agent-browser:skills/agent-browser" \
       "juliusbrussee/caveman:skills/caveman" \
       "juliusbrussee/caveman:skills/ultracave" \
       "juliusbrussee/caveman:skills/megacave" \
       "mattpocock/skills:skills/engineering/domain-modeling" \
       "mattpocock/skills:skills/engineering/code-review" \
       "mattpocock/skills:skills/engineering/wayfinder" \
       "mattpocock/skills:skills/engineering/codebase-design" \
       "mattpocock/skills:skills/engineering/tdd" \
       # PR body shape — the original (credits: Dex Horthy / Humanlayer show-me).
       # Our own fork of it is gone: two versions of one contract drift silently.
       "mattpocock/skills:skills/engineering/pr" \
       "mattpocock/skills:skills/engineering/diagnosing-bugs" \
       "obra/superpowers:skills/verification-before-completion" \
       "mattpocock/skills:skills/engineering/retro" \
       # Interview-by-design-tree method; `wayfinder` calls Skill("grilling") in
       # four places, so installing the original repairs those references and
       # keeps upstream updates. `agent-skills/refine` is a thin adapter over it.
       "mattpocock/skills:skills/productivity/grilling" \
       "mattpocock/skills:skills/productivity/to-questionnaire" \
       "mattpocock/skills:skills/productivity/teach" \
       "mattpocock/skills:skills/productivity/writing-for-agents" \
       "vercel-labs/agent-skills:skills/web-design-guidelines" \
       "dietrichgebert/ponytail:skills/ponytail" \
       "anthropics/skills:skills/frontend-design" \
       "anthropics/skills:skills/theme-factory" \
       # Interactive-only: skill discovery via the `npx skills` CLI. Baked into
       # ~/.agents/skills so plain energiya pi sessions advertise it.
       # buran steps never load it: rpc-spawn always passes --no-skills
       # + PI_SKILL_ALLOW, and stepSkills never lists find-skills.
       "vercel-labs/skills:skills/find-skills" \
  && repos="" \
  && for entry; do \
       r="${entry%%:*}"; \
       case " $repos " in *" $r "*) ;; *) repos="$repos $r";; esac; \
     done \
  # One CLI call per repo with repeated --skill: the tarball is fetched once
  # per call, so all of a repo's skills ride a single download. Parallel across
  # repos; per-job logs keep the build output readable.
  && pids="" \
  && for repo in $repos; do \
       args=""; \
       for entry; do \
         [ "${entry%%:*}" = "$repo" ] || continue; \
         sub="${entry#*:}"; \
         if [ "$sub" = "." ]; then args="$args --skill ${repo##*/}"; \
         else args="$args --skill ${sub##*/}"; fi; \
       done; \
       skills add "$repo" $args --global --yes --bypass-audit \
         >"/tmp/skills-add-$(printf '%s' "$repo" | tr '/' '_').log" 2>&1 & \
       pids="$pids $!"; \
     done \
  && failed="" \
  && for p in $pids; do wait "$p" || failed="$failed $p"; done \
  # glyph: orchestkit is a huge repo — its whole-repo tarball took ~79s for one
  # 180K skill, so it is sparse-cloned (blobless, only glyph's files, ~3s).
  # Visual craft for human-facing artifacts. Portable (no MCP, no Claude-Code
  # frontmatter) — unlike orchestkit's `visualize-plan`, which needs
  # memory/page-serve/notebooklm MCP servers we do not ship.
  && git clone --depth 1 --filter=blob:none --sparse \
       https://github.com/yonatangross/orchestkit.git /tmp/orchestkit \
  && git -C /tmp/orchestkit sparse-checkout set src/skills/glyph \
  && cp -r /tmp/orchestkit/src/skills/glyph "$HOME/.agents/skills/glyph" \
  && rm -rf /tmp/orchestkit \
  # clean-code: a single SKILL.md from an aggregator — raw curl beats a tarball.
  && mkdir -p "$HOME/.agents/skills/clean-code" \
  && curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors \
       "https://raw.githubusercontent.com/sickn33/agentic-awesome-skills/main/skills/clean-code/SKILL.md" \
       -o "$HOME/.agents/skills/clean-code/SKILL.md" \
  # A failed job or a silently skipped skill must not drop doctrine: verify
  # every declared name landed, then fail loudly with the job logs.
  && missing="" \
  && for entry; do \
       sub="${entry#*:}"; \
       if [ "$sub" = "." ]; then skill="${entry%%:*}"; skill="${skill##*/}"; \
       else skill="${sub##*/}"; fi; \
       [ -f "$HOME/.agents/skills/$skill/SKILL.md" ] || missing="$missing $skill"; \
     done \
  && for skill in glyph clean-code; do \
       [ -f "$HOME/.agents/skills/$skill/SKILL.md" ] || missing="$missing $skill"; \
     done \
  && if [ -n "$failed" ] || [ -n "$missing" ]; then \
       echo "FATAL: remote skills failed (jobs:$failed) missing:$missing" >&2; \
       tail -n 15 /tmp/skills-add-*.log >&2; \
       exit 1; \
     fi \
  && rm -f /tmp/skills-add-*.log \
  && echo "remote skills installed"

# Stash the package state (tiny) so the host config COPY below can't drop it.
RUN jq -c '{packages: (.packages // [])}' \
    /home/agent/.pi/agent/settings.json > /tmp/pi-pkg-meta.json

# ── Host config (volatile — kept last among the config layers) ──
# Digest-based: touching anything under `common/pi/` changes this COPY's digest, so
# this layer rebuilds, and so do the few after it (pi-lens posture,
# trust.json, ENTRYPOINT) — while the heavy installs above stay cached.
COPY --chown=agent:agent common/pi/ /tmp/pi-config/
# GLOBAL_AGENTS.md must NOT land in /tmp/pi-config: `common/pi/AGENTS.md` is a
# symlink and `COPY common/pi/` restores it over any file we put there. Stage it
# separately and overwrite the symlink in the finalize step below.
COPY --chown=agent:agent GLOBAL_AGENTS.md /tmp/GLOBAL_AGENTS.md
# Container-wide rules: pi loads context files from the working directory and
# every parent, so /home/agent/AGENTS.md reaches every agent in this container
# (pipeline steps and their children included) and never the host.
COPY --chown=agent:agent CONTAINER_AGENTS.md /home/agent/AGENTS.md
COPY --chown=agent:agent common/nvim/ /home/agent/.config/nvim/
COPY --chown=agent:agent agent-skills/ /home/agent/.agents/skills/

# ── Finalize pi config → ~/.pi/agent/ ───────────────────────────
# Overwrite (or create) the web-search entry in the CONTAINER's config copy.
# The host mcp.json is host-specific (stale macOS paths, varies per
# machine, entry may be missing or disabled), so the image does not trust it.
# env points the server's bundled playwright at the shared browser cache
# (its pinned playwright-core resolves builds from PLAYWRIGHT_BROWSERS_PATH;
# without it it falls back to an empty ~/.cache/ms-playwright and every
# search dies with "Search engine: None; 0 results").
RUN jq '.mcpServers["web-search"] = {"command": "node", "args": ["/opt/web-search-mcp/dist/index.js"], "enabled": true, "env": {"PLAYWRIGHT_BROWSERS_PATH": "/opt/ms-playwright"}}' \
    /tmp/pi-config/mcp.json > /tmp/pi-config/mcp.json.new \
  && mv /tmp/pi-config/mcp.json.new /tmp/pi-config/mcp.json \
  && mkdir -p /home/agent/.pi/agent \
  # Copy host config but exclude any host-arch `npm/` (macOS binaries) so it
  # can't clobber the container packages installed above.
  && tar --exclude='./npm' -C /tmp/pi-config -cf - . \
     | tar -C /home/agent/.pi/agent -xf - \
  # Rewrite localhost/127.0.0.1 → host.docker.internal in mcp.json
  # URLs so MCP bridges running on the host are reachable from the container.
  && mv /home/agent/.pi/agent/mcp.json /tmp/mcp-in.json \
  && jq 'walk(if type == "object" and has("url") then .url |= gsub("://(?<host>localhost|127\\.0\\.0\\.1)(?<rest>[:/])"; "://host.docker.internal\(.rest)") else . end)' \
       /tmp/mcp-in.json > /home/agent/.pi/agent/mcp.json \
  && rm -f /tmp/mcp-in.json \
  # `pi/AGENTS.md` arrives as a symlink to ../GLOBAL_AGENTS.md — correct on
  # the host, dangling inside the image. A dangling rules file means every
  # agent silently runs with NO shared rules, so replace it with the real
  # file staged above.
  && cp --remove-destination /tmp/GLOBAL_AGENTS.md \
       /home/agent/.pi/agent/AGENTS.md \
  && rm -f /tmp/GLOBAL_AGENTS.md \
  # Host pi/ config may carry ~/.pi/agent/bin/{fd,rg} downloaded for the HOST
  # arch (e.g. macOS arm64 Mach-O). pi picks bin/ first by existence only,
  # so a wrong-arch binary shadows system fd/fdfind and silently breaks
  # @ file autocomplete (Exec format error, swallowed). Drop it; pi then
  # falls back to system fd (symlinked above) or re-downloads correctly.
  && rm -rf /home/agent/.pi/agent/bin \
  # Re-apply the packages installed during the build.
  && jq -s '.[0] * .[1]' \
       /home/agent/.pi/agent/settings.json /tmp/pi-pkg-meta.json \
       > /tmp/pi-settings.merged \
  && mv /tmp/pi-settings.merged /home/agent/.pi/agent/settings.json \
  && rm -rf /tmp/pi-config /tmp/pi-pkg-meta.json

# ── Active theme snapshot → pi theme ─────────────────────────────
# settings ask for "omarchy-system" (settings.partial.json / the baked
# settings.json). On Linux hosts `dot deploy` links it from the repo
# snapshot (manifests/linux.tsv); the container never runs `dot deploy`
# (no Omarchy state dir — platform detection says unknown) and the repo
# is not mounted in most containers, so bake the snapshot instead.
# Digest-based like the config COPY above: a theme change rebuilds this
# layer and the light layers after it.
COPY --chown=agent:agent theme/active/pi.json /home/agent/.pi/agent/themes/omarchy-system.json

# ── pi-lens posture + durable LSP toolchain ──────────────────────
# The config carries lsp.serverOverrides to pin each LSP server to an
# image-owned binary (and tsserver to the preinstalled npm store). pi-lens
# marks command-overridden builtins trustAllowed, so LSP also spawns in
# untrusted (--no-approve) sessions; workers themselves spawn under
# --approve. Auto-format stays OFF by default:
# pi-lens's formatter auto-detect would otherwise reformat files with its
# own Biome/Prettier fallback even when the project only declares eslint_d,
# so formatting is left to the project's own tooling. A repo can opt back
# in with `{"format": {"enabled": true}}` in its own `.pi-lens.json`.
# The typescript store and the aux binaries are preinstalled into the image
# so they survive a container rebuild without a first-use network fetch.
COPY --chown=agent:agent energ/pi-lens.config.json /home/agent/.pi-lens/config.json
RUN mkdir -p /home/agent/.pi-lens/tools \
  && printf '%s\n' '{"name":"pi-lens-tools","version":"1.0.0","dependencies":{"typescript":"5.9.3"}}' \
       > /home/agent/.pi-lens/tools/package.json \
  && npm install --prefix /home/agent/.pi-lens/tools
# Aux binaries are best-effort: a flaky/blocked GitHub must NOT fail the build.
# typescript (the primary LSP) comes from the npm store above + the image's
# typescript-language-server, so LSP is Active even if every aux fetch fails;
# pi-lens then installs the missing aux at first use in a trusted session.
# Releases are pinned to explicit tags (never /latest) and each download is
# sha256-verified against the digest GitHub published for that exact release
# asset before it is kept; a mismatch is treated like a failed fetch (WARN +
# drop), so nothing unverified ever reaches chmod +x. Bump tags and hashes
# together.
RUN arch="$(uname -m)"; \
    OG_TAG=v2.2.0; MM_TAG=2026-02-08; TY_TAG=v0.1.59; \
    case "$arch" in \
      aarch64) OG=opengrep_linux_aarch64; OG_SHA=135a399a546e555f386dec49fd66ccd4a569245d0e304b0109974c98d97470ca; \
               MM=marksman-linux-arm64; MM_SHA=db8e124527f7f8048e3e6c91821b9c52ef173d92c01e47d221bf1337afd962fb; \
               TY=aarch64-unknown-linux-gnu; TY_SHA=494871f9d95e146ebf1ad2ccdd5f0149729c68f2124d548f25f1d225b5b56e05 ;; \
      x86_64)  OG=opengrep_linux_x86; OG_SHA=c5c4eaa125fb86348107e90faedee4fb8dfcd69b02eede3d035a7dd798e73a74; \
               MM=marksman-linux-x64; MM_SHA=be5098e8213219269c47fc0d916a66fa31ce0602ec967475c722260aabf26087; \
               TY=x86_64-unknown-linux-gnu; TY_SHA=cdd113975772a51362b9a56a162c532ee75b73700bcb3c1205618ed9a4726d27 ;; \
      *) OG=""; MM=""; TY=""; echo "WARN: unsupported arch $arch — skipping pi-lens aux" ;; \
    esac; \
    mkdir -p /home/agent/.pi-lens/bin; \
    fetch() { curl -fL --connect-timeout 15 --max-time 600 "$1" -o "$2" \
      || { echo "WARN: pi-lens aux fetch failed: $1"; rm -f "$2"; return 0; }; \
      printf '%s  %s\n' "$3" "$2" | sha256sum -c - >/dev/null 2>&1 \
      || { echo "WARN: pi-lens aux sha256 mismatch: $1"; rm -f "$2"; }; }; \
    [ -n "$OG" ] && fetch "https://github.com/opengrep/opengrep/releases/download/${OG_TAG}/${OG}" /home/agent/.pi-lens/bin/opengrep "$OG_SHA"; \
    [ -n "$MM" ] && fetch "https://github.com/artempyanykh/marksman/releases/download/${MM_TAG}/${MM}" /home/agent/.pi-lens/bin/marksman "$MM_SHA"; \
    if [ -n "$TY" ]; then \
      fetch "https://github.com/tekumara/typos-lsp/releases/download/${TY_TAG}/typos-lsp-${TY_TAG}-${TY}.tar.gz" /tmp/typos-lsp.tar.gz "$TY_SHA"; \
      tmpd="$(mktemp -d)"; \
      tar -xzf /tmp/typos-lsp.tar.gz -C "$tmpd" 2>/dev/null \
        && find "$tmpd" -name typos-lsp -type f -exec mv {} /home/agent/.pi-lens/bin/ \; \
        || echo "WARN: typos-lsp extract skipped"; \
      rm -rf "$tmpd" /tmp/typos-lsp.tar.gz; \
    fi; \
    chmod +x /home/agent/.pi-lens/bin/* 2>/dev/null || true; \
    # Owner-only: there is no group named `agent` yet (see the groupmod note),
    # and the gid inherited from the mkdir already equals the host's.
    chown -R agent /home/agent/.pi-lens

# ── Pre-trust workspace + sessions/memory volumes ─────────────
# Mount sessions at runtime: -v agent-sessions:/home/agent/.pi/agent/sessions
# Mount memory at runtime:  -v agent-memory:/home/agent/.pi/agent/memory
#
# Both dirs MUST exist in the image before a volume is mounted over them:
# Docker seeds a new named volume from the image's content (ownership
# included), but a volume at a path the image lacks comes up root:root and
# the agent user cannot write to it.
#
# The memory dir is deliberately NOT ~/.pi/agent itself — a volume there
# would shadow the baked settings.json/models.json/mcp.json/npm
# and break the package setup installed above.
RUN mkdir -p /home/agent/.pi/agent/sessions /home/agent/.pi/agent/memory \
  && echo '{"/home/agent/workspace":true}' > /home/agent/.pi/agent/trust.json
# pi-memory stores MEMORY.md + daily logs here (env var, not config file).
ENV PI_MEMORY_DIR=/home/agent/.pi/agent/memory
# qmd is deliberately NOT installed: its GGUF embeddings peaked host CPU (no
# GPU passthrough from Docker Desktop on macOS), and with background indexing
# disabled even BM25 keyword search returned nothing. pi-memory's durable
# store, session-start context injection and scratchpad all work without it;
# memory_search is unavailable — grep ~/.pi/agent/memory for keyword retrieval.
VOLUME /home/agent/.pi/agent/sessions
VOLUME /home/agent/.pi/agent/memory

# ── PID 1 init ───────────────────────────────────────────────────
# tini as PID 1 reaps zombie children (chrome-devtools-mcp, browser helpers)
# that a plain `sleep infinity` init ignores. The launch scripts
# (bin/launch.sh / bin/dock.sh) override the ENTRYPOINT with
# `--entrypoint sleep`, so they pass `--init` instead to get the same
# docker-init (tini) reaper at PID 1. docker-compose.yml keeps the
# ENTRYPOINT below (it only overrides `command`).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]

