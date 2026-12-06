# PLAN — R2 as edge cache (no Worker per image)

Status: **LIVE 2026-12-06** — phase 1 #25, phase 2 #26 + #27 (watcher fix), phase 3 #28 + #29. Built and verified by CLAUDE (i9 was off).
Owner: CLAUDE (spec) → DeepSeek (build, on PC i9) → CLAUDE (verify) → Rafi (approve deploy).

## 1. Incident (why)

- 2026-12-06 ~10:00–11:30 MYT: `johorstudio.com/s/*` returned Cloudflare **Error 1027** (Workers Free 100k requests/day exceeded).
- Worker `johorstudio-gallery`: ~180k invocations / 24 h (+1629 %). ~89 % of logged requests were `GET /s/t/<derivKey>/300.webp`, rest `1600.webp` + `/s/api/o/*`.
- Root cause: every thumbnail is served **through the Worker** (`worker/src/index.ts`, THUMB_PATH → R2). A Worker route runs before the CDN cache, so even cached images count 1 request each. 1 album × 300 photos × 600 visitors ≈ 180k.
- DRIFT: `docs/SPEC.md` + `AGENTS.md` §8 say "Thumbnails served from R2 **custom domain**". The build serves them via the Worker route instead. This plan restores the spec intent.

## 2. Rafi's decisions (2026-12-06)

1. Images (300, 1600 **and originals**) served straight from R2 + CDN, never through the Worker.
2. Lazy loading in the grid (only images near the viewport are requested).
3. **New album: every file in R2 for 60 days** from first push. After 60 days → delete everything from R2.
4. **Miss after expiry**: file not in R2 → upload again from tnas; that second copy lives **30 days**.
5. **Any change on tnas** (update / delete / move / add) must reach R2 right away.
6. Budget: Workers Paid USD 5 + R2, **total ≤ USD 10 / month**.
7. Typical event: 1–2 GB.

DRIFT vs SPEC (needs SPEC update when built):
- SPEC: "Originals are never cached on Cloudflare" → now originals ARE cached in R2 (60 d / 30 d).
- SPEC: thumbnails R2 lifecycle 60 d by **upload age** (`recency.ts`, bucket rule) → now 60 d for first push, 30 d for re-push, tracked per asset in DB.
- SPEC phase 3 "SSD hot cache 30 d / 80 GB" → **kept** (Rafi 2026-12-06). SSD hot cache = fast tnas-side source for pushes/re-pushes and origin fallback; R2 = edge cache. Two caches, separate expiry.

## 3. Target design

```
visitor ──HTML/API──▶ Worker (johorstudio.com/s/*) ──VPC tunnel──▶ app on tnas   (few req / visit)
visitor ──images────▶ cdn.johorstudio.com/<key>  ── R2 public custom domain + CDN      (0 Worker req)
tnas app ──push/delete──▶ R2 (S3 API, R2_MODE=s3)                               (no Worker)
```

### 3.1 Keys (R2)
- `t/<derivKey>/300.webp`, `t/<derivKey>/1600.webp` (unchanged)
- `o/<okey>/<original-filename>` — `okey` = HMAC-SHA256(`R2_KEY_SALT`, derivKey) truncated (not guessable from a path). Only for albums with `allow_download = true`.
- derivKey already changes when path/size/mtime changes (SPEC § derivKey), so a move or edit = new key automatically; the old key must be deleted (see 3.4).

### 3.2 DB (new migration, forward-only)
- `asset.r2_until timestamptz NULL` — when the R2 copy expires (NULL = not in R2).
- `asset.r2_pushes smallint NOT NULL DEFAULT 0` — 0 = never, 1 = first (60 d), ≥2 = re-push (30 d).
- `asset.r2_orig_ok boolean NOT NULL DEFAULT false`
- `r2_delete(key text PRIMARY KEY, due_at timestamptz)` — outbox of keys to remove (moves, deletes, expiry).
- Partial indexes on `r2_until` and `r2_delete.due_at`.

### 3.3 Serving (server decides URL)
- API returns per asset: `src = CDN_BASE + key` when `r2_until > now()`, else `/s/t/...` (Worker → origin fallback) **and** enqueue a re-push (TTL 30 d).
- Originals: CDN URL when `r2_orig_ok`, else `/s/api/o/:id` (origin) + enqueue re-push.
- Web: `loading="lazy"` + IntersectionObserver in `JustifiedGrid` (virtual list already exists — verify it does not prefetch off-screen rows).

### 3.4 Sync tnas → R2 ("right away")
- Watcher on the source mount (chokidar / inotify, read-only) → triggers incremental scan of that folder within ~10 s. Periodic full rescan stays as safety net.
- Add / edit: new derivKey → push (if album is "hot") ; old key → `r2_delete` outbox.
- Move / rename: same as edit (new key, old key deleted).
- Delete on tnas: asset `deleted_at` set → all its keys to outbox with `due_at = now()` (**immediate**, Rafi 2026-12-06). After R2 delete, purge the CDN URL (Cloudflare purge-by-URL API, token with Cache Purge only) so the edge copy goes too.
- Same purge after edit/move for the old key.
- Source stays read-only (AGENTS §2.8): the app only reads source, writes only to R2 + DB.

### 3.5 Expiry
- First push: `r2_until = now() + 60 d`. Re-push: `r2_until = now() + 30 d`.
- Daily job on tnas: `r2_until < now()` → keys to outbox, `r2_until = NULL`.
- Outbox worker deletes from R2 (S3 DeleteObjects, batches of 1000).
- Remove the age-based bucket lifecycle rule once the DB-driven expiry is live (else it deletes re-pushed files early). Keep a **90-day** bucket rule as a safety net for orphans.

### 3.6 tnas offline (required — Rafi: ZIP must work with tnas OFF)
- tnas pushes an album manifest `m/<slug>.json` (asset list, keys, sizes, allow_download) to R2 on every album change.
- Worker: origin down/timeout (3 s) → serve album page + API from the manifest in R2.
- ZIP: Worker builds a **streamed STORE (no compression) ZIP** from R2 originals listed in the manifest (JPEG/WebP need no compression; low CPU). 1 Worker request per ZIP.
- Limit: works only while originals are in R2 (60 d / 30 d). Expired + tnas OFF → clear message "Fail sedang disediakan, cuba sebentar lagi", no broken ZIP.

## 4. Cost check (R2 Standard, Cloudflare pricing 2026-12)
- Storage USD 0.015 / GB-month, first 10 GB free. Class A 1M/mo free, Class B 10M/mo free, egress free.
- 1–2 GB per event → 5–10 hot events inside the free 10 GB.
- Budget: USD 10 − 5 (Workers Paid) = USD 5 for R2 → ≈ 340 GB hot at once.
- Alert: Cloudflare notification at 80 % Worker requests and R2 > 200 GB.
- After this change Workers Paid may no longer be needed (≈ few req / visitor). Re-check usage 2 weeks after deploy.

## 5. Tasks (DeepSeek, one PR each)

| # | Task | Acceptance |
|---|---|---|
| T1 | R2 custom domain `cdn.johorstudio.com` (Rafi creates in dashboard) + `CDN_BASE` env | `curl -I` on a known key → 200 from R2, `cf-cache-status` present |
| T2 | Migration 00X + `r2_until`, `r2_pushes`, `r2_orig_ok`, `r2_delete` | migration test on real Postgres |
| T3 | Server URL selection (3.3) + re-push enqueue | vitest: hot → CDN URL, expired → fallback + job queued |
| T4 | Originals push (allow_download only) + HMAC key | vitest + no original pushed for allow_download=false |
| T5 | Watcher + outbox delete (3.4) | integration: add/edit/move/delete a fixture file → R2 (miniflare/S3 mock) matches within 30 s |
| T6 | Expiry job (3.5) + remove age lifecycle | vitest with fake clock: 60 d / 30 d |
| T7 | Web lazy load | Playwright: album of 300 → < 40 image requests before scroll |
| T8 | Worker: keep `/s/t/*` fallback, drop nothing else | worker tests green; Worker req per album view ≤ 5 |
| T9 | Album manifest push + Worker offline fallback (3.6) | miniflare: origin down → album page served from manifest |
| T10 | Worker ZIP from R2 (STORE, streamed) | miniflare: 200-file album → valid ZIP, `unzip -t` OK, origin never called |
| T11 | CDN purge after delete/move (3.4) | vitest: delete → R2 DeleteObjects + purge call with old URL |

Deploy order: T1 → T2 → T3+T7 (biggest win) → T4 → T5+T11 → T6 → T9 → T10. Rafi approves each live change.

## 6. Decided (Rafi 2026-12-06)
1. CDN hostname: `cdn.johorstudio.com`.
2. SSD hot cache (phase 3): keep, alongside R2.
3. ZIP must work with tnas OFF → T9 + T10.
4. Delete on tnas → R2 delete + CDN purge immediately (no 7-day delay). Risk accepted: a mistaken delete on tnas removes the client copy at once; tnas snapshots are the undo.

## 7. Result (2026-12-06)

| Item | State | Evidence |
|---|---|---|
| Images via CDN, not Worker | live | album 754 photos: 500/500 thumb URLs on cdn.johorstudio.com, page loads, no CSP error |
| Originals in R2 (album photos, R2_MODE=worker) | live | `originalCdn` on API, 5304×7952 decoded from CDN |
| 60 d / 30 d TTL, expiry + outbox delete | live | migrations 011/012, tests `r2-sync`, `r2-cache` |
| NAS change → R2 within ~10 s | live | watcher: 43 album folders, full scan 1.7 s |
| CDN purge after delete | waiting | Rafi sets Worker secret `CF_PURGE_TOKEN` (Zone > Cache Purge) |
| Offline API + SPA shell + ZIP from R2 | live | 18 manifests + web shell in R2; Worker tests (ZIP64 `unzip -t`) |

Incident during rollout: recursive `fs.watch` over the whole HDD blocked the
server start (502 for ~3 min, 14:52–14:55 MYT). Fixed in #27: one plain watch
per hot album folder, started after `listen()`.

Deviations from § 3: originals + deletes go through the Worker (no R2 S3 token
on the NAS); purge happens in the Worker. ZIP is served from R2 whenever every
requested original is cached (not only when the NAS is off).
