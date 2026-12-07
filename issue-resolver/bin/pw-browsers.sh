#!/usr/bin/env bash
set -euo pipefail

REPO="${1:-$PWD}"
REPO="$(cd "$REPO" && pwd)"

if [ ! -f "$REPO/package.json" ]; then
  echo "✗ $REPO — не похоже на репозиторий (нет package.json)" >&2
  exit 2
fi

probe() {
  ( cd "$REPO" && node -e '
    const { createRequire } = require("module");
    const req = createRequire(process.cwd() + "/");
    let pw;
    try { pw = req("playwright"); } catch { pw = req("@playwright/test"); }
    pw.chromium.launch()
      .then(async (b) => { await b.close(); })
      .catch((e) => {
        console.error(String(e.message || e).split("\n")[0]);
        process.exit(1);
      });
  ' )
}

version() {
  ( cd "$REPO" && node -e '
    const { createRequire } = require("module");
    const req = createRequire(process.cwd() + "/");
    for (const p of ["playwright", "@playwright/test"]) {
      try { console.log(req(p + "/package.json").version); process.exit(0); } catch {}
    }
    console.log("?");
  ' )
}

try_alias() {
  ( cd "$REPO" && node -e '
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    let core = null;
    for (const p of [
      "node_modules/playwright-core/browsers.json",
      "node_modules/playwright/node_modules/playwright-core/browsers.json",
      "node_modules/@playwright/test/node_modules/playwright-core/browsers.json",
    ]) {
      try { core = JSON.parse(fs.readFileSync(p, "utf8")); break; } catch {}
    }
    if (!core) process.exit(0);
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH ||
      path.join(os.homedir(), ".cache", "ms-playwright");
    for (const name of ["chromium", "chromium_headless_shell"]) {
      const entry = core.browsers.find((b) => b.name === name.replace(/_/g, "-"));
      if (!entry) continue;
      const dir = path.join(root, name + "-" + entry.revision);
      if (fs.existsSync(dir)) continue;
      const prefix = name + "-";
      const candidates = fs.readdirSync(root)
        .filter((d) => d.startsWith(prefix))
        .filter((d) => fs.statSync(path.join(root, d)).isDirectory())
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const target = candidates[candidates.length - 1];
      if (!target) continue;
      try {
        fs.symlinkSync(target, dir);
        console.log(dir);
      } catch {}
    }
  ' )
}

PW_VERSION="$(version)"
if [ "$PW_VERSION" = "?" ]; then
  echo "✗ в $REPO нет playwright / @playwright/test — нечего проверять" >&2
  exit 2
fi

if probe >/dev/null 2>&1; then
  echo "✅ playwright $PW_VERSION — браузер запускается, ничего не менял."
  exit 0
fi

ALIASED="$(try_alias 2>/dev/null || true)"
if [ -n "$ALIASED" ] && probe >/dev/null 2>&1; then
  echo "✅ playwright $PW_VERSION — alias на установленную ревизию браузера, запуск проходит."
  exit 0
fi
while IFS= read -r d; do
  [ -n "$d" ] && [ -L "$d" ] && rm -f "$d"
done <<< "$ALIASED"

echo "  → playwright $PW_VERSION: браузера нет в $PLAYWRIGHT_BROWSERS_PATH, ставлю…"
if ! ( cd "$REPO" && npx --no-install playwright install chromium ); then
  echo "  ⚠ 'playwright install chromium' не сработал, пробую полную установку…" >&2
  ( cd "$REPO" && npx --no-install playwright install ) || true
fi

if probe; then
  echo "✅ playwright $PW_VERSION — браузер доставлен, запуск проходит."
  exit 0
fi

echo "✗ playwright $PW_VERSION — браузер так и не запустился (см. ошибку выше)." >&2
exit 1