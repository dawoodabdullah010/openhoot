# openhoot

Schedule Instagram posts, reels and stories. Free, self-hosted, no subscription.

```
pick a file  →  write a caption  →  choose a time  →  it posts itself
```

Hootsuite charges **$99/month** for this. In 2022 the same entry plan was $5.99, and the free tier was removed in 2023. This is the part people actually use, in a few hundred lines, on free infrastructure.

It also reads your own numbers back — reach, engagement rate, saves, shares — so you don't need their analytics either.

> ### 👉 Don't set this up by hand. Give the repo to your AI assistant.
>
> Clone it, open it in Claude Code (or paste it into Claude / Cursor / whatever you use), and tell it to read **[AGENTS.md](AGENTS.md)** and do everything.
>
> Roughly 90% of the work is clicking through Meta's dashboard, where four separate steps fail with **no useful error message**. That file knows where they are and what each one actually means.

---

## What you need

| | |
|---|---|
| Instagram | a **Professional** account (Business or Creator). Personal accounts are blocked from the API. |
| Facebook | an account, to create the Meta app. Instagram's API runs through Facebook's developer system. |
| Hosting | Vercel free tier |
| Storage | Vercel Blob free tier — holds the queue and your media |
| Scheduler | a free Supabase project (see below) |
| Money | none |
| Time | ~30 minutes, most of it in Meta's dashboard |

**You do NOT need:** App Review, business verification, a Facebook Page, a database you manage, or a credit card.

Publishing to **your own account** only needs Standard Access, which requires no App Review. Advanced Access — and its 2–6 week review — is only for posting to accounts you don't own.

---

## How Instagram publishing actually works

Three calls, not one:

1. **Create a container** — you hand Meta a **public URL** to your file plus the caption. You cannot upload a file to them; Meta cURLs the URL from its own servers. That is why your media has to be hosted somewhere reachable.
2. **Wait.** Video containers process asynchronously. Measured on a real account: `IN_PROGRESS` for about **28 seconds**, then `FINISHED`. Publishing before it finishes fails.
3. **Publish** the finished container.

A tick runs every minute, finds whatever is due, and walks those three steps.

---

## The scheduler — read this bit

**The app does not post on its own. Something has to call `/api/tick`.** This is the single thing most likely to waste your evening, so here is what does and does not work:

| option | verdict |
|---|---|
| **Supabase `pg_cron` + `pg_net`** | ✅ **use this.** Every minute, free, no new account if you already have a Supabase project |
| Vercel Cron | ❌ Hobby is capped at **once per day**. A more frequent expression is rejected at deploy time |
| GitHub Actions `cron` | ⚠️ throttled on quiet repos. Measured on a sibling project: `*/5` fired at 15:34, 16:29, 17:28, 18:25 — roughly **hourly** |
| cron-job.org | ✅ works, every minute, free — needs an account |

Setting up the Supabase scheduler, once:

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Store the secret in Vault rather than in the job body, so it is not sitting
-- in cron.job in plaintext.
select vault.create_secret('YOUR_CRON_SECRET', 'hoot_cron_secret', 'openhoot tick');

select cron.schedule('hoot-tick', '* * * * *', $job$
  select net.http_get(
    url     := 'https://YOUR-APP.vercel.app/api/tick',
    headers := jsonb_build_object(
      'x-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'hoot_cron_secret')
    ),
    timeout_milliseconds := 55000
  );
$job$);
```

Check it is working:

```sql
select status_code, created, left(content, 120)
from net._http_response order by created desc limit 5;
```

**Timing.** The cron fires on the minute, so a post scheduled 1 minute out can land up to 60 seconds late, plus ~28s of Instagram processing. Schedule 2 minutes out if you want it to feel prompt.

---

## Limits worth knowing before they bite

- **100 API-published posts per rolling 24 hours.** A carousel counts as one. The app checks your remaining quota before each run.
- **Captions are capped in bytes, not characters.** The limit is 2200 bytes and an emoji costs 4, so 600 emoji are rejected while looking like 600 characters.
- **Your access token expires every 60 days.** This bites everyone eventually.
- **Stories need the right field.** Meta wants `image_url` for a photo story and `video_url` for a video one, and there is no way to tell them apart except the file extension. Guess wrong and you get `36001 — The image format is not supported`.
- **A reel reads back as `VIDEO`, not `REELS`.** The write shape and the read shape disagree; `media_product_type` is the honest field.
- Reels have codec and aspect requirements. A rejected export fails at container creation, not at publish.

---

## Configuration

| | |
|---|---|
| `IG_ACCESS_TOKEN` | from the Meta dashboard |
| `IG_USER_ID` | your Instagram user id |
| `CRON_SECRET` | any long random string; must match the one in your scheduler |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob, for the queue and your media |
| `HOOT_PASSWORD` | optional. Set it and the whole site sits behind a password |

---

## Things that cost real time to find out

Every one of these was hit for real while building this.

**The queue cannot be one file.** It started as a single JSON array that every writer read, edited and wrote back whole. There is no locking and Vercel Blob has no compare-and-swap, so two schedules seconds apart meant the second erased the first. Ten scheduled posts became one. It is now one file per post, which removes the class of bug rather than narrowing it.

**Uploads cannot go through the API route.** Vercel caps a serverless request body at **4.5MB**. Uploading through the function works perfectly on localhost, where no limit exists, and fails in production with `413 FUNCTION_PAYLOAD_TOO_LARGE` for any real video. The browser now uploads straight to Blob and the route only issues a token.

**Your media becomes public.** Meta fetches it from its own servers, so the URL has to be reachable by anyone who has it. There is no private option Instagram can read.

**Don't read env vars at module scope.** `next build` imports every route to collect page data, so a module-level env check turns a missing variable into a failed build rather than a failed request.

**Instagram's own docs omit working parameters.** `thumb_offset` and `cover_url` both set a reel's cover and appear nowhere in the documented parameter list. They were found by firing them at the API and watching it return a container id.

---

## MIT

Do what you like with it.
