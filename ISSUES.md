# ISSUES

Symptom → root cause → fix. Only verified fixes go in here.

---

**Reaper tests passed with the stuck-threshold set to 30 days**
→ Found by mutation testing, not by the suite. The reaper tests built their fixture with `claim(post, T - STUCK_AFTER_MS - MINUTE)`, so every timestamp moved with the constant and no value of `STUCK_AFTER_MS` could ever fail them. Changing 15 minutes to 30 days broke 1 unrelated test instead of the 3 that should have caught it.
→ Fixed at `lib/__tests__/queue.test.ts:190` — fixture hard-codes 16 minutes, plus an explicit `expect(STUCK_AFTER_MS).toBe(15 * 60 * 1000)` at `lib/__tests__/queue.test.ts:193`. Verified: the same 30-day mutation now fails 3 tests, and reverting returns the suite to 61 passed.

**`@vercel/blob` writes a NEW file on every save unless told not to**
→ `addRandomSuffix` defaults to `true` (confirmed in the installed SDK's own types, `node_modules/@vercel/blob/dist/create-folder-CqdraABG.d.ts`: `@defaultvalue true`). A queue kept at a fixed path would fork into `queue-a1b2c3.json`, `queue-d4e5f6.json`… and every read would return the original empty file forever. Note v0.27.3 has no `allowOverwrite` option — overwriting the same pathname is allowed and needs no flag.
→ Fixed at `lib/store.ts:81`. Guarded by a test asserting the option is passed. The forked-queue symptom itself was NOT reproduced — no blob token is available in this environment, so the whole blob path is exercised against a mock.

**ffmpeg.wasm "needs COOP/COEP headers" — adding them would have broken the queue's thumbnails**
→ Only the MULTI-threaded core (`@ffmpeg/core-mt`) needs SharedArrayBuffer, and only SharedArrayBuffer needs cross-origin isolation. `Cross-Origin-Embedder-Policy: require-corp` blocks every cross-origin subresource that lacks a CORP header — which includes the `<img>`/`<video>` thumbnails the queue loads from `*.public.blob.vercel-storage.com`. The header would have fixed nothing and broken a working screen.
→ Fixed by pinning the single-threaded core instead, at `lib/video.ts:197`; `next.config.ts` is deliberately untouched. Verified in a real browser with NO COOP/COEP headers set: a 1920x1080 source cropped to 9:16 produced a 608x1080 H.264 MP4 (`ftypisom` brand) that a `<video>` element decoded, and pixel samples of the output were white at left/centre/right where the source was ember/white/ink — i.e. the centre crop landed where `crop=608:1080:656:0` says it should.
