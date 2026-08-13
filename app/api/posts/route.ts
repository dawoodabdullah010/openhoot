import { NextResponse } from 'next/server'
import { getStore } from '@/lib/store'
import { addPost, validate } from '@/lib/queue'
import type { MediaType, ScheduledPost } from '@/lib/types'

/**
 * The queue, as the page sees it.
 *
 *   GET  — everything, newest first.
 *   POST — validate, append, save.
 *
 * All the actual rules live in lib/queue.ts as pure functions. This route only
 * does I/O and turns a rejection into a status code, which is the only reason
 * it is thin enough to trust.
 */

// `next build` imports every route to collect page data. Nothing at module
// scope may touch process.env or storage — getStore() is called per request,
// inside the handler, for exactly that reason.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function fail(error: string, status: number) {
  return NextResponse.json({ ok: false, error }, { status })
}

/** Storage errors are almost always a missing token; say which one. */
function storageMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return /token|unauthor|forbidden|blob/i.test(message)
    ? `${message}. Check BLOB_READ_WRITE_TOKEN — the queue lives in your own Blob store.`
    : message
}

export async function GET() {
  try {
    const posts = await getStore().list()
    // Newest first: the post you just added is the one you want to see.
    const ordered = [...posts].sort((a, b) => b.createdAt - a.createdAt)
    return NextResponse.json({ ok: true, posts: ordered, count: ordered.length })
  } catch (err) {
    return fail(`Could not read the queue: ${storageMessage(err)}`, 500)
  }
}

/** A story carries no caption, but lib/queue.validate() still demands one. */
const STORY_CAPTION_PROBE = '.'

interface Submitted {
  mediaUrl?: unknown
  mediaType?: unknown
  caption?: unknown
  scheduledFor?: unknown
  thumbOffset?: unknown
  coverUrl?: unknown
}

/**
 * Cover art, checked here because lib/queue does not know about it yet.
 * `thumbOffset` and `coverUrl` are two ways to say the same thing, so sending
 * both is a request we cannot honour rather than one we should guess at.
 */
function checkCover(
  body: Submitted,
  mediaType: MediaType,
): { ok: false; error: string } | { ok: true; thumbOffset?: number; coverUrl?: string } {
  const hasOffset = body.thumbOffset !== undefined && body.thumbOffset !== null
  const hasCover = typeof body.coverUrl === 'string' && body.coverUrl.trim() !== ''

  if (!hasOffset && !hasCover) return { ok: true }

  // Meta ignores both for a photo or a story; accepting them silently would
  // promise something the publish step will not deliver.
  if (mediaType !== 'REELS') {
    return { ok: false, error: 'A cover only applies to a reel.' }
  }
  if (hasOffset && hasCover) {
    return {
      ok: false,
      error: 'Pick a frame or upload a cover image, not both.',
    }
  }

  if (hasOffset) {
    const offset = Number(body.thumbOffset)
    if (!Number.isFinite(offset) || offset < 0) {
      return { ok: false, error: 'thumbOffset must be a number of milliseconds, 0 or more.' }
    }
    return { ok: true, thumbOffset: Math.round(offset) }
  }

  const raw = String(body.coverUrl).trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, error: 'coverUrl must be an absolute http(s) URL.' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'coverUrl must be http(s); Meta fetches it from its own servers.' }
  }
  return { ok: true, coverUrl: raw }
}

export async function POST(req: Request) {
  let input: unknown
  try {
    input = await req.json()
  } catch {
    return fail('Body must be JSON.', 400)
  }

  const body = (input ?? {}) as Submitted
  const mediaType = body.mediaType as MediaType
  const isStory = mediaType === 'STORIES'
  const caption = typeof body.caption === 'string' ? body.caption : ''

  const cover = checkCover(body, mediaType)
  if (!cover.ok) return fail(cover.error, 400)

  // validate() takes `unknown` on purpose — this body is whatever was sent.
  // A rejection here is the user's mistake, so it is a 400 in their wording.
  //
  // The one exception: lib/queue.validate() predates STORIES and still rejects
  // both the type and an empty caption. Rather than skip the shared rules — the
  // reachability, time and byte-limit checks all still matter — a story is run
  // through them wearing a REELS/one-character disguise, and the real values are
  // written back onto the created post below. Delete this the day validate()
  // learns about stories; `probeUsed` makes that obvious in the response.
  let submitted: unknown = input
  let probeUsed = false

  const check = validate(input)
  if (!check.ok) {
    if (!isStory) return fail(check.error ?? 'Invalid post.', 400)

    submitted = { ...body, mediaType: 'REELS', caption: caption || STORY_CAPTION_PROBE }
    probeUsed = true
    const recheck = validate(submitted)
    if (!recheck.ok) return fail(recheck.error ?? 'Invalid post.', 400)
  }

  try {
    const store = getStore()
    const posts = await store.list()

    // Read-modify-write. addPost() returns a new array with the created post as
    // its last element and throws if validate() would have failed, which is the
    // backstop for the check above.
    const next = addPost(posts, submitted, Date.now())

    const last = next.length - 1
    const created: ScheduledPost = {
      ...next[last],
      // Restore what the disguise changed, and attach the fields addPost does
      // not know about.
      mediaType,
      caption: isStory ? '' : caption,
      ...(cover.thumbOffset !== undefined ? { thumbOffset: cover.thumbOffset } : {}),
      ...(cover.coverUrl !== undefined ? { coverUrl: cover.coverUrl } : {}),
    }
    next[last] = created

    await store.save(next)
    return NextResponse.json({ ok: true, post: created, probeUsed }, { status: 201 })
  } catch (err) {
    return fail(`Could not save the queue: ${storageMessage(err)}`, 500)
  }
}
