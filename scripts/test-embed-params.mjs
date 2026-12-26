// Static checks that title=0, bg=transparent, text=light|dark, and literal
// embed header rules are present. No Postgres, no deploy.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const js = readFileSync(join(root, "embed.js"), "utf8");
const css = readFileSync(join(root, "embed.css"), "utf8");
const md = readFileSync(join(root, "docs/EMBED.md"), "utf8");
const vercel = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));

assert.ok(js.includes('var TITLE = !/^(0|off|false|no|hide)$/i.test(P.title || "")'));
assert.ok(js.includes('var BG = String(P.bg || "").toLowerCase() === "transparent" ? "transparent" : "solid"'));
assert.ok(js.includes('var TEXT = /^(light|dark)$/i.test(P.text || "")'));
assert.ok(js.includes('if (head) head.hidden = true'));
assert.ok(js.includes('if (!TITLE) setMsg(note, "offline")'));
assert.ok(js.includes("title: TITLE, bg: BG, text: BG === \"transparent\" ? TEXT : null"));

assert.ok(css.includes(".e-head[hidden] { display: none; }"));
assert.ok(css.includes("html.bg-transparent,"));
assert.ok(css.includes("body.bg-transparent.text-light {"));
assert.ok(css.includes("body.bg-transparent.text-dark {"));

assert.ok(md.includes("title=0&bg=transparent&text=light"));
assert.ok(md.includes("`title`"));
assert.ok(md.includes("`bg`"));
assert.ok(md.includes("`text`"));

const literal = (vercel.headers || []).filter((h) => /embed/.test(h.source)).map((h) => h.source);
const want = ["/listhub/embed", "/listhub/embed.html", "/embed", "/embed.html"];
assert.deepEqual([...want].sort(), literal.filter((s) => want.includes(s)).sort());
assert.ok(literal.every((x) => !/[()?\\]/.test(x)), "embed header sources should be literal paths, not regex");

console.log("embed params present: title=0, bg=transparent, text=light|dark, 4 literal header rules");
