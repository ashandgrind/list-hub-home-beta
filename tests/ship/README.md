# List Hub ship tests

Playwright suite at six viewports. **Scratch mock data only.** It never talks to the production Supabase project (`mysuljzsvmnkqpwzdyqs`) and does not need secrets in the repo.

The runner injects a fake `window.supabase` plus a test account (`ship-test@example.test` / `scratch-pass-only`). Ellen isolation uses `?ellen=1` (`ship-ellen@example.test`). Seeds: `?seed=empty|one|many`.

## Viewports

| id | size | engine |
| --- | --- | --- |
| 1440x900 | 1440×900 | Chromium |
| 1024x768 | 1024×768 | Chromium |
| 820x1180 | 820×1180 | Chromium (touch) |
| 1180x820 | 1180×820 | Chromium (touch) |
| 390x844-webkit-iphone | 390×844 | WebKit, iPhone UA |
| 390x844-chromium-android | 390×844 | Chromium, Pixel UA |
| 360x640 | 360×640 | Chromium (touch) |

## Local (repo files, no preview)

```
npm install
npx playwright install chromium webkit
node tests/ship/run.mjs
```

Screenshots of failures and `matrix.json` / `matrix.md` go to `SHIP_OUT` (default `/opt/cursor/artifacts/ship`).

One scenario:

```
node tests/ship/run.mjs --only sign-in
```

## Against main's preview (still mock auth)

Fetches the preview HTML, strips the real config + supabase-js, injects the mock, and proxies hashed assets from the preview. Still no production writes.

```
LH_SHIP_URL=https://list-hub-live-v6.vercel.app node tests/ship/run.mjs
```

## Prove a test fails when scroll is broken

```
LH_SHIP_BREAK_SCROLL=1 node tests/ship/run.mjs --only scroll-keeps-place
```

This wraps `window.__lh.api.render` so every re-render jumps to the top. The scroll scenario must FAIL; the process then exits 0 (the proof succeeded). If scroll still PASSes, the process exits 1.

## CI

`.github/workflows/test.yml` job `ship` runs the suite with the mock (no secrets). Job `ship-break` runs the forced-scroll proof.

BUG vs FAIL:

- **FAIL** — regression the suite treats as broken (overflow, isolation leak, console errors, jump-to-top). CI exits 1.
- **BUG** — known gap on main that the product spec asked for (item delete has no `confirm()`; triple-click Add can insert twice). Recorded, screenshotted, CI stays green.

Against main's Vercel preview (`LH_SHIP_URL=https://list-hub-live-v6.vercel.app`), Playwright WebKit iPhone (390×844) could not move `scrollY` off 0 even though the list is long. Chromium at the same size passes. Local WebKit against repo files passes. Treat that as a preview/WebKit finding, not a CI fail.

Do not point this suite at production with a real session.
