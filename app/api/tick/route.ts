import { NextResponse } from 'next/server'
import { getStore } from '@/lib/store'
import { due, claim, markPosted, markFailed, shouldGiveUp, reapStuck } from '@/lib/queue'
import {
  createContainer, waitForContainer, publishContainer, isSystemicError,
  getPublishingQuota, hasQuota,
} from '@/lib/ig'
import type { ScheduledPost, TickResult } from '@/lib/types'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * One tick. Called every 60s by the scheduler in .github/workflows/tick.yml.
 *
 * Reads the queue, publishes whatever is due, writes the queue back. It is
 * deliberately boring: all the decisions live in lib/queue.ts as pure
 * functions, and all the Meta specifics live in lib/ig.ts.
 */

/** Vercel kills the function at 60s. Stop well before that so the queue still
 *  gets written — a tick that dies mid-flight strands posts in `publishing`,
 *  which is what reapStuck() exists to clean up. Better not to need it. */
const TIME_BUDGET_MS = 45_000

/** Room kept back for the media_publish call after polling finishes. */
const PUBLISH_RESERVE_MS = 8_000

/** A reel container takes ~28s to process. One per tick is the honest limit;
 *  the next tick is only 60s away, so nothing waits long. */
const MAX_PUBLISH_PER_TICK = 1

export async function GET(req: Request) {
  const started = Date.now()
  const log: string[] = []
  let published = 0
  let failed = 0
  let skipped = 0

  // Two ways in, because there are two callers.
  //
  //  1. The scheduler, which sends x-cron-secret.
  //  2. The "run a tick now" button in the app's own footer.
  //
  // The button cannot send the secret — putting it in client JS would publish
  // it to anyone who opens devtools. So a same-origin request is accepted
  // instead: a browser sets Origin itself and a page on another site cannot
  // forge it, so this does not open the endpoint to the internet.
  //
  // This was a real bug: the footer was a plain <a href> with no header, so
  // every click returned 401 and a scheduled story sat unpublished while the
  // UI showed it as merely upcoming.
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get('x-cron-secret') !== secret) {
    const origin = req.headers.get('origin')
    const host = req.headers.get('host')
    const sameOrigin = !!origin && !!host && new URL(origin).host === host
    if (!sameOrigin) {
      return NextResponse.json({ ok: false, error: 'bad secret' }, { status: 401 })
    }
  }

  const token = process.env.IG_ACCESS_TOKEN
  const igUserId = process.env.IG_USER_ID
  if (!token || !igUserId) {
    return NextResponse.json(
      { ok: false, error: 'IG_ACCESS_TOKEN and IG_USER_ID must be set' },
      { status: 500 },
    )
  }

  const store = getStore()
  let posts = await store.list()

  // Return abandoned posts to the queue before deciding what is due, so a post
  // stranded by a killed tick gets picked up in this pass rather than the next.
  const { posts: reaped, count: reapedCount } = reapStuck(posts, started)
  posts = reaped
  if (reapedCount) log.push(`reaped ${reapedCount} stuck post(s) back to queued`)

  const ready = due(posts, started)
  log.push(`${posts.length} in queue, ${ready.length} due`)

  // Instagram caps API publishing at 100 per rolling 24h. Hitting it returns an
  // error code we have not been able to observe, so it would be misread as a
  // per-item failure and burn every post's retries. One cheap call per tick
  // avoids the whole class of problem.
  //
  // Because MAX_PUBLISH_PER_TICK is 1, this check cannot go stale mid-run: at
  // most one post is published between this reading and the next tick's.
  if (ready.length) {
    try {
      const quota = await getPublishingQuota(igUserId, token)
      if (!hasQuota(quota)) {
        log.push(`daily publish cap reached (${quota.used}/${quota.total}) — nothing sent`)
        await store.save(posts)
        return NextResponse.json({
          ok: true, checked: posts.length, published: 0, failed: 0,
          skipped: ready.length, log, ms: Date.now() - started,
        } satisfies TickResult)
      }
      log.push(`quota ${quota.used}/${quota.total}`)
    } catch (err) {
      // A quota read that fails must not stop the post going out. Publishing
      // refuses at the cap on its own; this check is an optimisation.
      log.push(`quota check failed, continuing: ${(err as Error)?.message}`)
    }
  }

  for (const post of ready) {
    if (published + failed >= MAX_PUBLISH_PER_TICK) { skipped++; continue }
    if (Date.now() - started > TIME_BUDGET_MS) { skipped++; log.push('time budget hit'); break }

    const replace = (next: ScheduledPost) => {
      posts = posts.map((p) => (p.id === next.id ? next : p))
    }

    let working = claim(post, Date.now())
    replace(working)
    // Persist the claim before the slow part. If this process dies during the
    // ~28s of container processing, the post is visibly `publishing` rather
    // than looking queued and being published twice by the next tick.
    await store.save(posts)

    try {
      const container = await createContainer(igUserId, token, {
        mediaUrl: working.mediaUrl,
        mediaType: working.mediaType,
        caption: working.caption,
      })
      working = { ...working, containerId: container.id }
      replace(working)

      // Give the poll only the budget actually left, minus room for the
      // publish call itself. waitForContainer's 45s default plus the create
      // and publish round trips overruns Vercel's 60s ceiling, and a function
      // killed mid-publish strands the post in `publishing`.
      const remaining = TIME_BUDGET_MS - (Date.now() - started) - PUBLISH_RESERVE_MS
      if (remaining < 5_000) {
        // Not enough time to see this through. Hand it back and let the next
        // tick start clean rather than abandoning it half-published.
        replace({ ...working, status: 'queued' })
        skipped++
        log.push(`not enough budget left for ${working.id}, requeued`)
        break
      }
      await waitForContainer(container.id, token, { timeoutMs: remaining })
      const media = await publishContainer(igUserId, token, container.id)

      replace(markPosted(working, media.id, Date.now()))
      published++
      log.push(`published ${working.id} -> media ${media.id}`)
    } catch (err: unknown) {
      const e = err as { code?: number; message?: string }
      const reason = e?.message || String(err)

      if (isSystemicError(e?.code)) {
        // Token, permission or rate problem. Every remaining post would fail
        // the same way, so put this one back and stop the run rather than
        // burning all three attempts on all of them.
        replace({ ...working, status: 'queued', error: reason })
        log.push(`systemic error (${e.code}) — halting run: ${reason}`)
        await store.save(posts)
        break
      }

      const attempted = { ...working, status: 'queued' as const, error: reason }
      if (shouldGiveUp(attempted)) {
        replace(markFailed(working, reason))
        failed++
        log.push(`gave up on ${working.id} after ${working.attempts} attempts: ${reason}`)
      } else {
        replace(attempted)
        log.push(`attempt ${working.attempts} failed for ${working.id}, will retry: ${reason}`)
      }
    }
  }

  await store.save(posts)

  const result: TickResult = {
    ok: true,
    checked: posts.length,
    published,
    failed,
    skipped,
    log,
    ms: Date.now() - started,
  }
  return NextResponse.json(result)
}

/**
 * Same handler for POST. The footer button must POST rather than GET, because
 * browsers omit the Origin header on same-origin GETs — which is exactly the
 * header the auth check above relies on.
 */
export const POST = GET
