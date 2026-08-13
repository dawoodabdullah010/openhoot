import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { list as blobList, put as blobPut } from '@vercel/blob'
import { CAPTION_MAX_BYTES, MAX_ATTEMPTS, type ScheduledPost } from '../types'
import {
  addPost,
  captionBytes,
  claim,
  due,
  isStuck,
  markFailed,
  markPosted,
  reapStuck,
  requeue,
  shouldGiveUp,
  validate,
  STUCK_AFTER_MS,
  type ClaimedPost,
} from '../queue'
import { blobStore, getStore, memoryStore } from '../store'

// The blob SDK is the only I/O in this layer. Mocked, so the tests need no
// credentials and no network — the point is to prove our logic, not Vercel's.
vi.mock('@vercel/blob', () => ({ list: vi.fn(), put: vi.fn() }))

/** A fixed "now". Every time in these tests is an offset from it. */
const T = 1_700_000_000_000
const MINUTE = 60_000

function post(over: Partial<ScheduledPost> = {}): ScheduledPost {
  return {
    id: 'p1',
    mediaUrl: 'https://cdn.example.com/reel.mp4',
    mediaType: 'REELS',
    caption: 'hello',
    scheduledFor: T,
    status: 'queued',
    attempts: 0,
    createdAt: T - MINUTE,
    ...over,
  }
}

// ---------------------------------------------------------------- due

describe('due', () => {
  it('is due at exactly its scheduled millisecond', () => {
    expect(due([post({ scheduledFor: T })], T)).toHaveLength(1)
  })

  it('is not due one millisecond early', () => {
    expect(due([post({ scheduledFor: T + 1 })], T)).toHaveLength(0)
  })

  it('returns a post whose time passed while the process was down', () => {
    // The failure this guards: treating "overdue" as "missed" and skipping it.
    const stale = post({ scheduledFor: T - 24 * 60 * MINUTE })
    expect(due([stale], T)).toEqual([stale])
  })

  it('ignores anything not queued', () => {
    const posts = [
      post({ id: 'a', status: 'publishing' }),
      post({ id: 'b', status: 'posted' }),
      post({ id: 'c', status: 'failed' }),
      post({ id: 'd', status: 'queued' }),
    ]
    expect(due(posts, T).map(p => p.id)).toEqual(['d'])
  })

  it('returns oldest first', () => {
    const posts = [
      post({ id: 'newest', scheduledFor: T - MINUTE }),
      post({ id: 'oldest', scheduledFor: T - 30 * MINUTE }),
      post({ id: 'middle', scheduledFor: T - 10 * MINUTE }),
    ]
    expect(due(posts, T).map(p => p.id)).toEqual(['oldest', 'middle', 'newest'])
  })

  it('breaks ties on createdAt, so the order is never arbitrary', () => {
    const posts = [
      post({ id: 'second', scheduledFor: T, createdAt: T - MINUTE }),
      post({ id: 'first', scheduledFor: T, createdAt: T - 10 * MINUTE }),
    ]
    expect(due(posts, T).map(p => p.id)).toEqual(['first', 'second'])
  })

  it('does not reorder the caller’s array', () => {
    const posts = [
      post({ id: 'a', scheduledFor: T - MINUTE }),
      post({ id: 'b', scheduledFor: T - 30 * MINUTE }),
    ]
    due(posts, T)
    expect(posts.map(p => p.id)).toEqual(['a', 'b'])
  })

  it('still returns a post that has burned its attempts, so the tick can fail it', () => {
    // Filtering it out here would strand it in `queued` forever, invisible.
    const exhausted = post({ attempts: MAX_ATTEMPTS })
    expect(due([exhausted], T)).toHaveLength(1)
    expect(shouldGiveUp(exhausted)).toBe(true)
  })
})

// ---------------------------------------------------------------- transitions

describe('transitions', () => {
  it('claim marks publishing, spends an attempt and stamps the claim time', () => {
    const claimed = claim(post({ attempts: 1 }), T)
    expect(claimed.status).toBe('publishing')
    expect(claimed.attempts).toBe(2)
    expect(claimed.claimedAt).toBe(T)
  })

  it('claim does not mutate its input', () => {
    const before = post({ attempts: 1 })
    const snapshot = structuredClone(before)
    claim(before, T)
    expect(before).toEqual(snapshot)
  })

  it('markPosted records the media id and clears the claim breadcrumb', () => {
    const done = markPosted(claim(post(), T), 'ig-media-123', T + 5_000) as ClaimedPost
    expect(done.status).toBe('posted')
    expect(done.mediaId).toBe('ig-media-123')
    expect(done.postedAt).toBe(T + 5_000)
    expect(done.claimedAt).toBeUndefined()
  })

  it('markPosted does not mutate its input', () => {
    const before = claim(post(), T)
    const snapshot = structuredClone(before)
    markPosted(before, 'ig-media-123', T)
    expect(before).toEqual(snapshot)
  })

  it('markFailed records a readable reason', () => {
    const failed = markFailed(post({ attempts: MAX_ATTEMPTS }), 'container never finished')
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('container never finished')
    expect(failed.attempts).toBe(MAX_ATTEMPTS)
  })

  it('markFailed does not mutate its input', () => {
    const before = claim(post(), T)
    const snapshot = structuredClone(before)
    markFailed(before, 'nope')
    expect(before).toEqual(snapshot)
  })

  it('requeue returns a post to the queue and drops the claim, so due() sees it again', () => {
    const back = requeue(claim(post(), T)) as ClaimedPost
    expect(back.status).toBe('queued')
    expect(back.claimedAt).toBeUndefined()
    expect(due([back], T)).toHaveLength(1)
  })

  it('requeue keeps the attempt that was spent', () => {
    expect(requeue(claim(post({ attempts: 1 }), T)).attempts).toBe(2)
  })
})

describe('shouldGiveUp', () => {
  it('is false below the limit', () => {
    expect(shouldGiveUp(post({ attempts: MAX_ATTEMPTS - 1 }))).toBe(false)
  })

  it('is true at the limit', () => {
    expect(shouldGiveUp(post({ attempts: MAX_ATTEMPTS }))).toBe(true)
  })

  it('is true past the limit', () => {
    expect(shouldGiveUp(post({ attempts: MAX_ATTEMPTS + 5 }))).toBe(true)
  })

  it('flips exactly when the last attempt is claimed, never later', () => {
    // Claim from one below the limit and the very next check must give up:
    // this is the loop that would otherwise retry a bad post forever.
    let p: ScheduledPost = post({ attempts: MAX_ATTEMPTS - 1 })
    expect(shouldGiveUp(p)).toBe(false)
    p = claim(p, T)
    expect(shouldGiveUp(p)).toBe(true)
  })
})

// ---------------------------------------------------------------- reaper

describe('reapStuck', () => {
  // Sixteen minutes, written out rather than derived from STUCK_AFTER_MS: a test
  // that moves with the constant cannot notice the constant being wrong.
  const stuck = () => claim(post({ id: 'stuck' }), T - 16 * MINUTE)

  it('waits fifteen minutes, long enough that no real publish is ever reaped', () => {
    expect(STUCK_AFTER_MS).toBe(15 * 60 * 1000)
  })

  it('returns a long-stuck publishing post to queued', () => {
    const { posts, count } = reapStuck([stuck()], T)
    expect(count).toBe(1)
    expect(posts[0].status).toBe('queued')
    expect((posts[0] as ClaimedPost).claimedAt).toBeUndefined()
    expect(due(posts, T)).toHaveLength(1)
  })

  it('leaves a recently claimed post alone — it is mid-publish, not dead', () => {
    const fresh = claim(post({ id: 'fresh' }), T - MINUTE)
    const { posts, count } = reapStuck([fresh], T)
    expect(count).toBe(0)
    expect(posts[0]).toBe(fresh) // same object: nothing was rewritten
  })

  it('does not reap at exactly the threshold, only past it', () => {
    const edge = claim(post(), T - STUCK_AFTER_MS)
    expect(isStuck(edge, T)).toBe(false)
    expect(isStuck(edge, T + 1)).toBe(true)
  })

  it('keeps the spent attempt, so a post that kills every tick still gives up', () => {
    const { posts } = reapStuck([claim(post({ attempts: MAX_ATTEMPTS - 1 }), T - 16 * MINUTE)], T)
    expect(posts[0].attempts).toBe(MAX_ATTEMPTS)
    expect(shouldGiveUp(posts[0])).toBe(true)
  })

  it('ignores queued, posted and failed posts', () => {
    const posts = [
      post({ id: 'q', status: 'queued', createdAt: T - 10 * 60 * MINUTE }),
      post({ id: 'p', status: 'posted', createdAt: T - 10 * 60 * MINUTE }),
      post({ id: 'f', status: 'failed', createdAt: T - 10 * 60 * MINUTE }),
    ]
    const result = reapStuck(posts, T)
    expect(result.count).toBe(0)
    expect(result.posts).toEqual(posts)
  })

  it('treats a publishing post with no claim time as stuck rather than stranding it', () => {
    // Written by something that did not go through claim(): undateable, so the
    // safe move is to retry it, not to leave it publishing forever.
    const orphan = post({ status: 'publishing', createdAt: T - 60 * MINUTE })
    expect(reapStuck([orphan], T).count).toBe(1)
  })

  it('does not mutate the input array or its posts', () => {
    const posts = [stuck()]
    const snapshot = structuredClone(posts)
    reapStuck(posts, T)
    expect(posts).toEqual(snapshot)
  })
})

// ---------------------------------------------------------------- validation

describe('validate', () => {
  const valid = {
    mediaUrl: 'https://cdn.example.com/reel.mp4',
    mediaType: 'REELS' as const,
    caption: 'hello world',
    scheduledFor: T,
  }

  it('accepts a well-formed post', () => {
    expect(validate(valid)).toEqual({ ok: true })
  })

  it('accepts a time in the past — that is a backfill, not an error', () => {
    expect(validate({ ...valid, scheduledFor: T - 10 * 60 * MINUTE }).ok).toBe(true)
  })

  it('rejects a relative URL', () => {
    // Meta cURLs this from its own servers; a relative path means nothing there.
    expect(validate({ ...valid, mediaUrl: '/videos/reel.mp4' }).ok).toBe(false)
    expect(validate({ ...valid, mediaUrl: 'videos/reel.mp4' }).ok).toBe(false)
    expect(validate({ ...valid, mediaUrl: './reel.mp4' }).ok).toBe(false)
  })

  it('rejects file://', () => {
    const result = validate({ ...valid, mediaUrl: 'file:///Users/me/reel.mp4' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/http/)
  })

  it('rejects localhost and LAN addresses', () => {
    for (const url of [
      'http://localhost:3000/reel.mp4',
      'http://localhost/reel.mp4',
      'https://127.0.0.1/reel.mp4',
      'http://192.168.1.14:8080/reel.mp4',
      'http://10.0.0.5/reel.mp4',
      'http://172.16.4.4/reel.mp4',
      'http://macbook.local/reel.mp4',
      'http://[::1]/reel.mp4',
    ]) {
      expect(validate({ ...valid, mediaUrl: url }), url).toMatchObject({ ok: false })
    }
  })

  it('accepts a public host that merely looks local-ish', () => {
    // 172.15 and 11.x are outside the private ranges; do not over-reject.
    expect(validate({ ...valid, mediaUrl: 'http://172.15.0.1/reel.mp4' }).ok).toBe(true)
    expect(validate({ ...valid, mediaUrl: 'https://localhost.example.com/r.mp4' }).ok).toBe(true)
  })

  it('rejects a missing or empty mediaUrl', () => {
    expect(validate({ ...valid, mediaUrl: '' }).ok).toBe(false)
    expect(validate({ ...valid, mediaUrl: '   ' }).ok).toBe(false)
    expect(validate({ ...valid, mediaUrl: undefined }).ok).toBe(false)
  })

  it('rejects an empty caption', () => {
    expect(validate({ ...valid, caption: '' }).ok).toBe(false)
    expect(validate({ ...valid, caption: '   \n ' }).ok).toBe(false)
    expect(validate({ ...valid, caption: undefined }).ok).toBe(false)
  })

  it('rejects an oversized caption measured in BYTES, not characters', () => {
    const emoji = '\u{1F525}'.repeat(600) // 600 emoji
    // The trap: every naive length check passes this. JS counts each emoji as
    // two UTF-16 units (1200), Instagram counts four UTF-8 bytes (2400).
    expect(emoji.length).toBe(1200)
    expect(emoji.length).toBeLessThan(CAPTION_MAX_BYTES)
    expect(captionBytes(emoji)).toBe(2400)

    const result = validate({ ...valid, caption: emoji })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('2400 bytes')
  })

  it('accepts a caption of exactly the byte limit and rejects one byte more', () => {
    expect(validate({ ...valid, caption: 'a'.repeat(CAPTION_MAX_BYTES) }).ok).toBe(true)
    expect(validate({ ...valid, caption: 'a'.repeat(CAPTION_MAX_BYTES + 1) }).ok).toBe(false)
  })

  it('rejects a scheduledFor that is not a finite number', () => {
    expect(validate({ ...valid, scheduledFor: NaN }).ok).toBe(false)
    expect(validate({ ...valid, scheduledFor: Infinity }).ok).toBe(false)
    expect(validate({ ...valid, scheduledFor: -Infinity }).ok).toBe(false)
    expect(validate({ ...valid, scheduledFor: undefined }).ok).toBe(false)
    // A JSON body can carry a string here; it must not be coerced.
    expect(validate({ ...valid, scheduledFor: String(T) as unknown as number }).ok).toBe(false)
  })

  it('rejects a bad mediaType', () => {
    expect(validate({ ...valid, mediaType: 'VIDEO' as unknown as 'REELS' }).ok).toBe(false)
    expect(validate({ ...valid, mediaType: 'reels' as unknown as 'REELS' }).ok).toBe(false)
    expect(validate({ ...valid, mediaType: undefined }).ok).toBe(false)
    expect(validate({ ...valid, mediaType: 'IMAGE' as const }).ok).toBe(true)
  })

  it('survives junk input instead of throwing mid-request', () => {
    for (const junk of [null, undefined, {}, 'nope', 42]) {
      expect(validate(junk).ok).toBe(false)
    }
  })

  it('explains why, so the reason can be shown to a user', () => {
    expect(validate({ ...valid, caption: '' }).error).toBeTruthy()
  })
})

// ---------------------------------------------------------------- addPost

describe('addPost', () => {
  const input = {
    mediaUrl: 'https://cdn.example.com/reel.mp4',
    mediaType: 'REELS' as const,
    caption: 'hello world',
    scheduledFor: T + 60 * MINUTE,
  }

  it('appends a queued post with an id and no attempts', () => {
    const posts = addPost([], input, T)
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      mediaUrl: input.mediaUrl,
      mediaType: 'REELS',
      caption: 'hello world',
      scheduledFor: input.scheduledFor,
      status: 'queued',
      attempts: 0,
      createdAt: T,
    })
    expect(posts[0].id).toBeTruthy()
  })

  it('returns a new array and leaves the old one alone', () => {
    const before = [post({ id: 'existing' })]
    const after = addPost(before, input, T)
    expect(before).toHaveLength(1)
    expect(after).toHaveLength(2)
    expect(after[0]).toBe(before[0])
  })

  it('gives every post a distinct id, even within one millisecond', () => {
    const ids = new Set(Array.from({ length: 200 }, () => addPost([], input, T)[0].id))
    expect(ids.size).toBe(200)
  })

  it('trims whitespace off the media URL', () => {
    expect(addPost([], { ...input, mediaUrl: '  https://cdn.example.com/a.mp4 ' }, T)[0].mediaUrl)
      .toBe('https://cdn.example.com/a.mp4')
  })

  it('throws rather than letting an invalid post into the queue', () => {
    expect(() => addPost([], { ...input, mediaUrl: 'file:///tmp/a.mp4' }, T)).toThrow(/http/)
    expect(() => addPost([], { ...input, caption: '' }, T)).toThrow(/caption/)
  })
})

// ---------------------------------------------------------------- memoryStore

describe('memoryStore', () => {
  it('round-trips a queue', async () => {
    const store = memoryStore()
    expect(await store.list()).toEqual([])

    const posts = [post({ id: 'a' }), post({ id: 'b' })]
    await store.save(posts)
    expect(await store.list()).toEqual(posts)
  })

  it('starts from the posts it was given', async () => {
    expect(await memoryStore([post({ id: 'seed' })]).list()).toEqual([post({ id: 'seed' })])
  })

  it('hands out copies, so a caller cannot mutate the stored queue by accident', async () => {
    const store = memoryStore([post({ id: 'a' })])
    const read = await store.list()
    read[0].status = 'posted'
    read.push(post({ id: 'b' }))
    expect(await store.list()).toEqual([post({ id: 'a' })])
  })

  it('drops undefined fields exactly as the blob store’s JSON round-trip does', async () => {
    const store = memoryStore()
    await store.save([{ ...post(), containerId: undefined }])
    expect(Object.keys((await store.list())[0])).not.toContain('containerId')
  })

  it('survives a whole publish cycle', async () => {
    // The pieces individually pass; this is the proof they compose.
    const store = memoryStore()
    await store.save(addPost(await store.list(), {
      mediaUrl: 'https://cdn.example.com/reel.mp4',
      mediaType: 'REELS',
      caption: 'ship it',
      scheduledFor: T,
    }, T - MINUTE))

    const ready = due(await store.list(), T)
    expect(ready).toHaveLength(1)

    const claimed = claim(ready[0], T)
    await store.save((await store.list()).map(p => (p.id === claimed.id ? claimed : p)))
    expect(due(await store.list(), T)).toHaveLength(0) // claimed posts are not re-served

    const posted = markPosted(claimed, 'ig-media-9', T + 3_000)
    await store.save((await store.list()).map(p => (p.id === posted.id ? posted : p)))

    const [final] = await store.list()
    expect(final.status).toBe('posted')
    expect(final.mediaId).toBe('ig-media-9')
    expect(final.attempts).toBe(1)
  })
})

// ---------------------------------------------------------------- blobStore

describe('blobStore', () => {
  const QUEUE_PATH = 'hoot/queue.json'
  const blobUrl = `https://store.public.blob.vercel-storage.com/${QUEUE_PATH}`

  beforeEach(() => {
    vi.mocked(blobList).mockReset()
    vi.mocked(blobPut).mockReset()
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test'
  })

  afterEach(() => {
    delete process.env.BLOB_READ_WRITE_TOKEN
    vi.unstubAllGlobals()
  })

  function mockQueueBlob(exists: boolean) {
    vi.mocked(blobList).mockResolvedValue({
      blobs: exists
        ? [{ url: blobUrl, downloadUrl: blobUrl, pathname: QUEUE_PATH, size: 2, uploadedAt: new Date() }]
        : [],
      hasMore: false,
    })
  }

  it('treats a store with no queue blob yet as an empty queue', async () => {
    // First run. This must not throw, or the very first request 500s.
    mockQueueBlob(false)
    await expect(blobStore().list()).resolves.toEqual([])
  })

  it('reads the queue back out of the blob', async () => {
    mockQueueBlob(true)
    const stored = [post({ id: 'a' })]
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => stored })))
    await expect(blobStore().list()).resolves.toEqual(stored)
  })

  it('defeats the CDN cache on read — a stale queue loses posts', async () => {
    mockQueueBlob(true)
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => [] }))
    vi.stubGlobal('fetch', fetchMock)
    await blobStore().list()

    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\?ts=\d+/)
    expect(options.cache).toBe('no-store')
  })

  it('skips a post it cannot read rather than losing the whole queue', async () => {
    // Per-post files: one unreadable post must not hide the others.
    mockQueueBlob(true)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, statusText: 'Server Error' })))
    await expect(blobStore().list()).resolves.toEqual([])
  })

  it('ignores a blob that is not an array rather than taking every tick down', async () => {
    mockQueueBlob(true)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ oops: true }) })))
    await expect(blobStore().list()).resolves.toEqual([])
  })

  it('writes ONE FILE PER POST, so two writers cannot erase each other', async () => {
    vi.mocked(blobPut).mockResolvedValue({
      url: blobUrl, downloadUrl: blobUrl, pathname: QUEUE_PATH,
      contentType: 'application/json', contentDisposition: '',
    })
    const posts = [post({ id: 'a' }), post({ id: 'b' })]
    await blobStore().save(posts)

    const [pathname, body, options] = vi.mocked(blobPut).mock.calls[0]
    expect(pathname).toBe('hoot/posts/a.json')
    expect(JSON.parse(body as string).id).toBe('a')
    // addRandomSuffix defaults to TRUE in @vercel/blob: leave it and every save
    // writes a new file, so the queue forks and reads go stale forever.
    expect(options).toMatchObject({ addRandomSuffix: false, cacheControlMaxAge: 0 })
  })

  it('reports a missing token clearly instead of failing deep inside the SDK', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN
    await expect(blobStore().list()).rejects.toThrow(/BLOB_READ_WRITE_TOKEN/)
  })
})

// ---------------------------------------------------------------- getStore

describe('getStore', () => {
  afterEach(() => {
    delete process.env.BLOB_READ_WRITE_TOKEN
    vi.mocked(blobList).mockReset()
  })

  it('uses memory when no token is set, and keeps it between calls', async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN
    await getStore().save([post({ id: 'in-memory' })])
    // A fresh store per call would make `next dev` forget every post.
    expect((await getStore().list()).map(p => p.id)).toEqual(['in-memory'])
  })

  it('uses the blob store once a token is present', async () => {
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test'
    vi.mocked(blobList).mockResolvedValue({ blobs: [], hasMore: false })
    expect(await getStore().list()).toEqual([])
    expect(blobList).toHaveBeenCalledTimes(2)
  })
})
