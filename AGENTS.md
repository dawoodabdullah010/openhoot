# AGENTS.md — instructions for the assistant setting this up

You are helping someone deploy openhoot. They may not be a developer. Most of
this job is Meta's dashboard, not code, and four separate steps there fail with
no useful error message.

## How to behave

- **One step at a time.** Give a single instruction, then wait. Do not paste a
  numbered list of twelve things.
- **If they say a screen doesn't look like you described, ask for a screenshot.**
  Meta redesigns this dashboard constantly. Do not guess and do not insist.
- **Name the button, not the concept.** "Click the blue *Generate token* button
  on the right" beats "generate an access token".
- **No jargon.** If you must use a word like *webhook* or *container*, explain it
  in plain English in the same sentence.
- **Never ask them to paste their access token into the chat.** Have them put it
  straight into the environment variable. If you need to check it works, have
  them run a command whose output does not include the token.
- **Never enter passwords or accept terms on their behalf.**
- **Verify after each stage with a command**, rather than assuming it worked.
  Every stage below has one.

---

## Step 0 — check what they have

Ask, and stop until you have answers:

- Is their Instagram account **Professional** (Business or Creator)? Personal
  accounts cannot use this API at all.
- Do they have a Facebook account? Instagram's API runs through Facebook's
  developer system — this surprises people.
- Do they have a Vercel account? A Supabase account?

If the Instagram account is Personal, that is the first job: Settings →
Account type → switch to Professional. Nothing else works until then.

## Step 1 — register as a Meta developer

`developers.facebook.com/apps`

**This is separate from having a Facebook account.** If they say "there is no
Create App button", it is because they have not registered as a developer. That
is the answer nearly every time.

## Step 2 — create the app

Type: **Business**.

On the use-case screen, Instagram is **not** among the featured options. They
have to filter to **Business messaging** to find it. People give up here.

## Step 3 — add the Instagram product

Choose **"API setup with Instagram login"**, not the Facebook one. The Facebook
path requires a Page and business verification. The Instagram path does not.

## Step 4 — permissions

Add:
- `instagram_business_basic`
- `instagram_business_content_publish`

`content_publish` is the one that matters. **Standard Access is enough for their
own account** — no App Review. Advanced Access, and its 2–6 week review, is only
for posting to accounts they do not own. If they are being told to submit for
review, they have taken the Facebook Login path by mistake.

## Step 5 — add themselves as a tester, and ACCEPT

Add their Instagram account as an **Instagram Tester**, then have them accept
the invite at `instagram.com/accounts/manage_access/` → Tester Invites.

**This is where `Insufficient Developer Role` comes from.** The invite is sent
but not accepted. There is no error explaining this.

## Step 6 — generate the token

Copy it straight into `.env.local`. Do not have them paste it in chat.

**Verify** (prints their username, never the token):

```bash
curl -s "https://graph.instagram.com/v23.0/me?fields=id,username&access_token=$IG_ACCESS_TOKEN"
```

If this returns their username, the token works. Put the `id` it returns into
`IG_USER_ID`.

## Step 7 — publish the app

Development → **Live**, at the top of the dashboard. It is a form, not a review.

**Do not skip this and do not let them talk you out of it.** In Development mode
some endpoints return `{"data":[]}` with HTTP 200 and no error at all. The app
looks like it is working and quietly does nothing. This wasted an entire evening
on a sibling project.

## Step 8 — storage

Vercel Blob, free tier. It holds both the queue and the media.

```bash
npx vercel blob create-store openhoot-media --access public --yes
```

It must be **public**: Meta fetches the media from its own servers, so the URL
has to be reachable by anyone holding it. There is no private option Instagram
can read. Tell them that plainly rather than letting them discover it.

**Watch out:** the Vercel CLI rewrites `.env.local` when it touches a project,
and it has been observed wiping other variables in the process. Check the file
afterwards and restore anything missing.

## Step 9 — deploy

```bash
npx vercel deploy --prod
```

Then set `IG_ACCESS_TOKEN`, `IG_USER_ID` and `CRON_SECRET` in the project's
environment variables and redeploy.

**Verify:**

```bash
curl -s -H "x-cron-secret: $CRON_SECRET" https://THEIR-APP.vercel.app/api/tick
```

Expect `{"ok":true,...,"log":["0 in queue, 0 due"]}`.

## Step 10 — THE SCHEDULER. Do not skip this.

**Nothing posts by itself until something calls `/api/tick` on a schedule.**

If you stop before this step, they will schedule a post, watch it sit at
`upcoming` forever, and conclude the app is broken. That exact thing happened
during development, twice.

**What does not work, so you do not waste their time discovering it:**

- **Vercel Cron** — the Hobby plan is capped at **once per day**. Anything more
  frequent is rejected at deploy time with a plan error.
- **GitHub Actions `cron`** — throttled on low-activity repos. Measured: a `*/5`
  schedule fired at 15:34, 16:29, 17:28, 18:25. Roughly hourly.

**What works: Supabase `pg_cron` + `pg_net`.** Free, every minute, and it runs
inside a database rather than needing another service. In the Supabase SQL
editor:

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('THEIR_CRON_SECRET', 'hoot_cron_secret', 'openhoot tick');

select cron.schedule('hoot-tick', '* * * * *', $job$
  select net.http_get(
    url     := 'https://THEIR-APP.vercel.app/api/tick',
    headers := jsonb_build_object(
      'x-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'hoot_cron_secret')
    ),
    timeout_milliseconds := 55000
  );
$job$);
```

**Verify it is actually reaching the app** — a scheduled job that runs and gets a
401 looks identical to one that works, from the database's side:

```sql
select status_code, created, left(content, 120)
from net._http_response order by created desc limit 5;
```

You want `status_code = 200` and a body containing `"ok":true`. If you see 401,
the secret does not match. If you see nothing at all, the job is not running.

**Do not tell them it works until you have seen a 200 in that table.**

## Step 11 — an actual end-to-end test

Have them schedule something **2 minutes out**, not 1. The cron fires on the
minute and Instagram takes ~28 seconds to process a video, so a 1-minute
schedule can look alarmingly late.

Then watch. If it does not post, check in this order:

1. `net._http_response` — is the cron reaching the app at all?
2. `/api/tick` by hand with the secret — does it see the post as due?
3. The `error` field on the post in the queue — Meta's own message is in there.

---

## Failures you will actually meet

| symptom | cause |
|---|---|
| `Insufficient Developer Role` | tester invite sent but never accepted (step 5) |
| Endpoint returns `{"data":[]}`, HTTP 200, no error | app still in Development mode (step 7) |
| Post sits at `upcoming` forever | no scheduler (step 10) |
| `413 FUNCTION_PAYLOAD_TOO_LARGE` | shouldn't happen — the browser uploads direct to Blob. If it does, someone reverted `app/api/upload/route.ts` |
| `36001 — The image format is not supported` | a video story sent as `image_url`, or a URL with no file extension |
| Scheduled posts vanish, only the last survives | shouldn't happen — the store is one file per post. If it does, someone reverted `lib/store.ts` |
| `next build` fails on a missing env var | something is reading `process.env` at module scope |
| Token stops working after ~60 days | it expired. Regenerate it |

## Do not

- Do not ask for their token, password, or card details in chat.
- Do not accept Meta's terms on their behalf.
- Do not claim a step worked without running its verification command.
- Do not skip step 7 or step 10. They are the two that silently break everything.
