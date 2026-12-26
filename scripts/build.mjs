// Tiny no-dependency build for Vercel: copies the static app into dist/ with
// content-hashed asset filenames so browsers (iPhone Safari especially) can never
// run a stale app.js/styles.css. index.html itself is served with no-cache.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

function loadConfig() {
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || "").trim();
  if (supabaseUrl && supabaseAnonKey) return { supabaseUrl, supabaseAnonKey };
  if (existsSync("config.js")) {
    const src = readFileSync("config.js", "utf8");
    const m = src.match(/window\.LH_CONFIG\s*=\s*(\{[\s\S]*?\});/);
    if (m) {
      const obj = Function(`"use strict"; return (${m[1]});`)();
      if (obj.supabaseUrl && obj.supabaseAnonKey && !/YOUR_PROJECT_REF|YOUR_SUPABASE_ANON_KEY/.test(obj.supabaseUrl + obj.supabaseAnonKey)) {
        return { supabaseUrl: String(obj.supabaseUrl), supabaseAnonKey: String(obj.supabaseAnonKey) };
      }
    }
  }
  throw new Error("Missing SUPABASE_URL and SUPABASE_ANON_KEY. Set them on Vercel, or copy config.example.js to config.js.");
}

const cfg = loadConfig();
const cfgSrc = `window.LH_CONFIG = {\n  supabaseUrl: ${JSON.stringify(cfg.supabaseUrl)},\n  supabaseAnonKey: ${JSON.stringify(cfg.supabaseAnonKey)}\n};\n`;

const out = "dist";
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/assets`, { recursive: true });

const hashed = {};
for (const [src, base, ext] of [
  ["categories.js", "categories", "js"],
  ["rename-item.js", "rename-item", "js"],
  ["find-status.js", "find-status", "js"],
  ["space-area.js", "space-area", "js"],
  ["auth-url.js", "auth-url", "js"],
  ["app.js", "app", "js"],
  ["styles.css", "styles", "css"],
  ["embed.js", "embed", "js"],
  ["embed.css", "embed", "css"]
]) {
  const buf = readFileSync(src);
  const h = createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const name = `assets/${base}.${h}.${ext}`;
  writeFileSync(`${out}/${name}`, buf);
  hashed[src] = name;
}
{
  const h = createHash("sha256").update(cfgSrc).digest("hex").slice(0, 12);
  const name = `assets/config.${h}.js`;
  writeFileSync(`${out}/${name}`, cfgSrc);
  hashed["config.js"] = name;
}

const pages = {
  "index.html": ["config.js", "auth-url.js", "categories.js", "rename-item.js", "find-status.js", "space-area.js", "app.js", "styles.css"],
  "embed.html": ["config.js", "categories.js", "embed.js", "embed.css"]
};
const sha = (process.env.VERCEL_GIT_COMMIT_SHA || "local").slice(0, 7);
for (const [page, assets] of Object.entries(pages)) {
  let html = readFileSync(page, "utf8");
  for (const src of assets) {
    const name = hashed[src];
    const re = new RegExp(`(src|href)="${src.replace(".", "\\.")}"`, "g");
    if (!new RegExp(re.source).test(html)) throw new Error(`${page} does not reference ${src}`);
    html = html.replace(re, `$1="${name}"`);
  }
  html = html.replace(/<link rel="preconnect" href="" data-lh-preconnect([^>]*)>/,
    `<link rel="preconnect" href="${cfg.supabaseUrl}"$1>`);
  html = html.replace("<title>", `<meta name="list-hub-commit" content="${sha}">\n  <title>`);
  writeFileSync(`${out}/${page}`, html);
}
console.log("built", hashed, "pages", Object.keys(pages), "commit", sha);
