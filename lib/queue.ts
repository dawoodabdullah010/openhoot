/**
 * Queue logic. Pure functions, no I/O, no clock — anything that needs the time
 * takes `now` as an argument.
 *
 * This is the part where a mistake is silent. A post that never comes due, one
 * that retries forever, or one stranded mid-publish all look like a healthy
 * queue from the outside: the endpoint returns 200 and the dashboard shows a
 * row. So all of it lives here, testable, and none of it lives in the route.
 *
 * A tick is expected to run these in order:
 *   reapStuck() -> due() -> shouldGiveUp()? markFailed() : claim() -> publish
 */

import { CAPTION_MAX_BYTES, MAX_ATTEMPTS, type ScheduledPost } from './types'

/**
 * When a tick claimed a post.
 *
 * Not part of the shared `ScheduledPost` contract, so it is carried as an extra
 * JSON field: the reaper cannot tell an in-flight publish from an abandoned one
 * without it. Extra keys survive the store's JSON round-trip and are ignored by
 * every module that does not look for them. `ClaimedPost` is assignable to
 * `ScheduledPost`, so callers typed against the contract need no changes.
 */
export interface ClaimedPost extends ScheduledPost {
  claimedAt?: number
}

// ---------------------------------------------------------------- selection

/**
 * Posts a tick should act on, oldest first.
 *
 * `<=` not `<`: a post scheduled for exactly now is due. And a post whose time
 * passed while the process was down is *more* due, not skipped — the whole
 * point of a queue is that it survives downtime.
 *
 * This still returns posts that have exhausted their attempts. The tick must
 * check shouldGiveUp() and mark them failed; filtering them out here would
 * leave them sitting in `queued` forever, invisible, and never resolved.
 */
export function due(posts: ScheduledPost[], now: number): ScheduledPost[] {
  return posts
    .filter(p => p.status === 'queued' && p.scheduledFor <= now)
    // filter() already returned a fresh array, so sorting in place cannot reach
    // back into the caller's.
    .sort((a, b) => a.scheduledFor - b.scheduledFor || a.createdAt - b.createdAt)
}

/** True once a post has burned its retries. Without this, a bad post loops forever. */
export function shouldGiveUp(post: ScheduledPost): boolean {
  return post.attempts >= MAX_ATTEMPTS
}

// ---------------------------------------------------------------- transitions
// Every one of these returns a NEW object. The store rewrites the whole array,
// so a mutated post that was never saved looks applied until the next read.

/**
 * Take ownership of a post for this tick.
 *
 * `attempts` increments here, at claim time, not on failure. If the process is
 * killed mid-publish the attempt is still spent — otherwise a post that reliably
 * kills the tick (a media URL that hangs, say) would be retried forever.
 */
export function claim(post: ScheduledPost, now: number): ClaimedPost {
  return { ...post, status: 'publishing', attempts: post.attempts + 1, claimedAt: now }
}

/** Terminal success. Drops the claim breadcrumb and any error from an earlier try. */
export function markPosted(post: ScheduledPost, mediaId: string, now: number): ScheduledPost {
  const { error: _error, claimedAt: _claimedAt, ...rest } = post as ClaimedPost
  return { ...rest, status: 'posted', mediaId, postedAt: now }
}

/** Terminal failure. `reason` is what the dashboard shows, so make it readable. */
export function markFailed(post: ScheduledPost, reason: string): ScheduledPost {
  const { claimedAt: _claimedAt, ...rest } = post as ClaimedPost
  return { ...rest, status: 'failed', error: reason }
}

/**
 * Put a post back in line after a recoverable error, so the next tick retries it.
 *
 * Use this rather than markFailed() until shouldGiveUp() is true. Clearing
 * `claimedAt` matters: a post left in `publishing` is invisible to due() and
 * only the reaper would ever free it, fifteen minutes later.
 */
export function requeue(post: ScheduledPost, reason?: string): ScheduledPost {
  const { error: _error, claimedAt: _claimedAt, ...rest } = post as ClaimedPost
  return reason ? { ...rest, status: 'queued', error: reason } : { ...rest, status: 'queued' }
}

// ---------------------------------------------------------------- reaper

/**
 * A publish takes seconds. One that has not finished in this long is not slow,
 * it is abandoned — the tick that claimed it was killed (deploy, timeout, OOM)
 * between claiming and writing a result.
 */
export const STUCK_AFTER_MS = 15 * 60 * 1000

/**
 * If `claimedAt` is missing the post was claimed by something that did not use
 * claim(), and there is no way to date it — treat it as stuck. Stranded forever
 * is the failure this exists to prevent, and requeueing only costs an attempt,
 * which is already capped by MAX_ATTEMPTS.
 */
export function isStuck(post: ScheduledPost, now: number): boolean {
  if (post.status !== 'publishing') return false
  const since = (post as ClaimedPost).claimedAt ?? post.createdAt
  return now - since > STUCK_AFTER_MS
}

/**
 * Return abandoned posts to `queued` so the next tick picks them up.
 *
 * Returns the whole array — the caller saves it — with new objects only for what
 * changed, plus how many were reaped. The count is separate because a silent
 * reap is indistinguishable from a healthy tick in the logs, and a rising count
 * is the signal that something is killing ticks mid-publish.
 *
 * `attempts` is deliberately kept. The attempt really was spent, so a post that
 * kills every tick gives up after MAX_ATTEMPTS instead of ping-ponging between
 * claim and reap forever.
 */
export function reapStuck(
  posts: ScheduledPost[],
  now: number,
): { posts: ScheduledPost[]; count: number } {
  let count = 0
  const next = posts.map(p => {
    if (!isStuck(p, now)) return p
    count++
    return requeue(p)
  })
  return { posts: next, count }
}

// ---------------------------------------------------------------- validation

/** What a caller submits. Everything else on ScheduledPost is ours to fill in. */
export interface NewPost {
  mediaUrl: string
  mediaType: ScheduledPost['mediaType']
  caption: string
  scheduledFor: number
}

export interface Validation {
  ok: boolean
  /** Present only when ok is false. Safe to show a user. */
  error?: string
}

/** Instagram's caption limit is 2200 BYTES of UTF-8, not 2200 characters. Emoji cost 4. */
export function captionBytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Check a submitted post before it can enter the queue.
 *
 * Takes `unknown` because the real input is a parsed JSON body — pretending it
 * is already the right shape is how a `caption: null` reaches Instagram.
 */
export function validate(input: unknown): Validation {
  const p = (input ?? {}) as Partial<NewPost>

  if (typeof p.mediaUrl !== 'string' || !p.mediaUrl.trim()) {
    return { ok: false, error: 'mediaUrl is required' }
  }
  const urlError = unreachableUrlReason(p.mediaUrl.trim())
  if (urlError) return { ok: false, error: urlError }

  if (p.mediaType !== 'REELS' && p.mediaType !== 'IMAGE') {
    return { ok: false, error: 'mediaType must be REELS or IMAGE' }
  }

  if (typeof p.caption !== 'string' || !p.caption.trim()) {
    return { ok: false, error: 'caption is required' }
  }
  const bytes = captionBytes(p.caption)
  if (bytes > CAPTION_MAX_BYTES) {
    return {
      ok: false,
      error: `caption is ${bytes} bytes; the limit is ${CAPTION_MAX_BYTES} (emoji cost 4 bytes each)`,
    }
  }

  // Number.isFinite does not coerce, so "1700000000000" and NaN are both out.
  if (!Number.isFinite(p.scheduledFor)) {
    return { ok: false, error: 'scheduledFor must be a time in epoch milliseconds' }
  }

  return { ok: true }
}

/**
 * Meta cURLs `mediaUrl` from its own servers. Anything only this machine can
 * resolve — a relative path, file://, localhost, a LAN address — can never work.
 * Accepting one means the failure surfaces hours later as an opaque container
 * error at publish time, so it is rejected at the door instead.
 *
 * Returns the reason, or null if the URL is fetchable from the public internet.
 */
function unreachableUrlReason(raw: string): string | null {
  let url: URL
  try {
    // A relative URL throws without a base — which is exactly the check.
    url = new URL(raw)
  } catch {
    return 'mediaUrl must be an absolute http(s) URL, not a relative path'
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `mediaUrl must be http(s); "${url.protocol}" is not something Meta can fetch`
  }
  if (isLocalHostname(url.hostname)) {
    return `mediaUrl host "${url.hostname}" is only reachable from this machine; Meta cannot fetch it`
  }
  return null
}

/** localhost, loopback, link-local and the three private LAN ranges. */
function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '') // strip IPv6 brackets
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true
  if (/^127\./.test(h)) return true
  if (/^10\./.test(h) || /^192\.168\./.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true // 172.16.0.0/12
  if (/^169\.254\./.test(h)) return true // link-local, incl. cloud metadata
  return false
}

// ---------------------------------------------------------------- creation

/**
 * Append a validated post. Returns a NEW array; the created post is its last
 * element.
 *
 * Throws when the input is invalid — call validate() first if you want to turn
 * the reason into a 400. The throw is the backstop that keeps a malformed post
 * out of the queue even if a caller forgets.
 */
export function addPost(posts: ScheduledPost[], input: unknown, now: number): ScheduledPost[] {
  const check = validate(input)
  if (!check.ok) throw new Error(check.error)

  const p = input as NewPost
  return [...posts, {
    id: makeId(now),
    mediaUrl: p.mediaUrl.trim(),
    mediaType: p.mediaType,
    caption: p.caption,
    scheduledFor: p.scheduledFor,
    status: 'queued',
    attempts: 0,
    createdAt: now,
  }]
}

/**
 * Time-prefixed so ids sort by creation in a log, with a random tail so two
 * posts submitted in the same millisecond cannot collide.
 */
function makeId(now: number): string {
  const tail = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)
  return `${now.toString(36)}-${tail}`
}
