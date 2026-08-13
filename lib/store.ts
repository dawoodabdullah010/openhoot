/**
 * Storage. Two implementations behind the one `Store` interface: memory for
 * tests and local dev, Vercel Blob for production.
 *
 * ONE BLOB PER POST, at hoot/posts/<id>.json.
 *
 * It used to be a single JSON array that every writer read, edited and wrote
 * back whole. That has no locking, and Vercel Blob has no compare-and-swap, so
 * two saves seconds apart meant the second silently erased whatever the first
 * had added. It happened for real: two scheduled posts vanished because a third
 * write landed between them.
 *
 * Per-post files remove the class of bug entirely — two writers touching two
 * different posts cannot collide, because they are not writing the same object.
 */

import { list as listBlobs, put, del } from '@vercel/blob'
import type { ScheduledPost, Store } from './types'

/**
 * Fixed, well-known path. This is a database file, not an upload, so it must
 * land on the same key every time — see `addRandomSuffix` below.
 */
const POSTS_PREFIX = 'hoot/posts/'
const pathFor = (id: string) => `${POSTS_PREFIX}${id}.json`

/** The old single-array file. Read once on startup so nothing is stranded. */
const LEGACY_QUEUE = 'hoot/queue.json'

// ---------------------------------------------------------------- memory

/**
 * In-process queue. Used by tests, and by `next dev` when no blob token is set,
 * so the app runs end to end with zero credentials.
 */
export function memoryStore(initial: ScheduledPost[] = []): Store {
  let posts = copy(initial)
  return {
    async list() {
      return copy(posts)
    },
    async save(next) {
      const byId = new Map(posts.map(p => [p.id, p]))
      for (const p of copy(next)) byId.set(p.id, p)
      posts = [...byId.values()]
    },
    async upsert(post) {
      const byId = new Map(posts.map(p => [p.id, p]))
      byId.set(post.id, copy([post])[0])
      posts = [...byId.values()]
    },
    async remove(id) {
      posts = posts.filter(p => p.id !== id)
    },
  }
}

/**
 * Copy on the way in and on the way out, so a caller that mutates what it got
 * back cannot reach into the store. The JSON round-trip also drops `undefined`
 * fields exactly like the blob store does — tests then see the same object
 * shapes production does, instead of a friendlier version.
 */
function copy(posts: ScheduledPost[]): ScheduledPost[] {
  return JSON.parse(JSON.stringify(posts)) as ScheduledPost[]
}

// ---------------------------------------------------------------- blob

export function blobStore(): Store {
  return {
    async list() {
      const token = requireToken()
      const { blobs } = await listBlobs({ prefix: POSTS_PREFIX, limit: 1000, token })

      // Fetch in parallel; one unreadable post must not hide the rest.
      const settled = await Promise.allSettled(
        blobs.map(async b => {
          const res = await fetch(`${b.url}?ts=${Date.now()}`, { cache: 'no-store' })
          if (!res.ok) throw new Error(`${b.pathname}: ${res.status}`)
          return (await res.json()) as ScheduledPost
        }),
      )
      const posts = settled
        .filter((r): r is PromiseFulfilledResult<ScheduledPost> => r.status === 'fulfilled')
        .map(r => r.value)
        .filter(p => p && typeof p.id === 'string')

      // Anything still in the old array file counts too, until it is rewritten.
      const legacy = await readLegacy(token)
      const seen = new Set(posts.map(p => p.id))
      for (const p of legacy) if (!seen.has(p.id)) posts.push(p)

      return posts.sort((a, b) => a.scheduledFor - b.scheduledFor)
    },

    /**
     * Write each post to its own file. Deliberately does NOT delete anything
     * absent from `next`: a caller holding a stale view would otherwise erase a
     * post added by someone else a second earlier, which is the exact failure
     * this store was rewritten to remove. Removal is explicit, via remove().
     */
    async save(posts) {
      const token = requireToken()
      await Promise.all(posts.map(p => writeOne(p, token)))
    },

    async upsert(post) {
      await writeOne(post, requireToken())
    },

    async remove(id) {
      const token = requireToken()
      const { blobs } = await listBlobs({ prefix: pathFor(id), limit: 1, token })
      const blob = blobs.find(b => b.pathname === pathFor(id))
      if (blob) await del(blob.url, { token })
    },
  }
}

async function writeOne(post: ScheduledPost, token: string): Promise<void> {
  await put(pathFor(post.id), JSON.stringify(post, null, 2), {
    access: 'public',
    token,
    contentType: 'application/json',
    // Defaults to TRUE, which would fork this post into a new file on every
    // write instead of updating it.
    // No allowOverwrite in @vercel/blob 0.27 — a fixed pathname overwrites
    // by default. Added in 1.x.
    addRandomSuffix: false,
    // Defaults to a year. A cached post is a post that never changes state.
    cacheControlMaxAge: 0,
  })
}

/** The pre-split array file. Read-only; nothing writes it any more. */
async function readLegacy(token: string): Promise<ScheduledPost[]> {
  try {
    const { blobs } = await listBlobs({ prefix: LEGACY_QUEUE, limit: 1, token })
    const blob = blobs.find(b => b.pathname === LEGACY_QUEUE)
    if (!blob) return []
    const res = await fetch(`${blob.url}?ts=${Date.now()}`, { cache: 'no-store' })
    if (!res.ok) return []
    const parsed: unknown = await res.json()
    return Array.isArray(parsed) ? (parsed as ScheduledPost[]) : []
  } catch {
    return []
  }
}

/**
 * Read the token at call time, never at import time.
 *
 * `next build` imports every route module to collect page data. A module-level
 * env check therefore turns a missing variable into a failed build rather than
 * a failed request — dmgate was broken by exactly this.
 */
function requireToken(): string {
  const token = process.env.BLOB_READ_WRITE_TOKEN
  if (!token) {
    throw new Error('BLOB_READ_WRITE_TOKEN is not set; the blob store cannot run without it')
  }
  return token
}

// ---------------------------------------------------------------- selection

/**
 * One shared in-process queue for the no-token case. Without it every request
 * would get a fresh empty store and `next dev` would forget each post the
 * moment it was added, which reads as a broken app rather than a missing token.
 */
let devFallback: Store | null = null

/**
 * Blob when a token is present, memory otherwise.
 *
 * Decided per call, not once at import, so `next build` and `vitest` never need
 * credentials.
 */
export function getStore(): Store {
  if (process.env.BLOB_READ_WRITE_TOKEN) return blobStore()
  devFallback ??= memoryStore()
  return devFallback
}
