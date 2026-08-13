import { describe, it, expect } from 'vitest'
import {
  API,
  IgError,
  PUBLISH_LIMIT_PER_24H,
  captionByteLength,
  createContainer,
  fitsInCaption,
  getAccountInsights,
  getContainerStatus,
  getPublishingQuota,
  getRecentMedia,
  hasQuota,
  isSystemicError,
  publishContainer,
  waitForContainer,
  type FetchLike,
} from '../ig'
import { CAPTION_MAX_BYTES } from '../types'

/**
 * Nothing in here touches the network. Every test hands `opts.fetch` a fake, and
 * the wait tests hand it a fake clock too, so the poll deadline is exercised in
 * microseconds instead of 45 real seconds.
 */

const IG_USER = '17841400000000000'
const TOKEN = 'IGQVJ-fake-token'

/**
 * Derived, never hardcoded: '/v23.0'. These assertions were written against
 * v21.0 and broke the moment the version was bumped — the version is not what
 * they are testing.
 */
const V = new URL(API).pathname

interface FakeCall {
  url: string
  path: string
  method: string
  /** POST form fields, decoded. */
  fields: Record<string, string>
  /** GET query params, decoded. */
  query: Record<string, string>
  cache?: RequestCache
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** A fetch that records what it was asked and replies from `handler`. */
function fakeFetch(handler: (call: FakeCall, i: number) => Response) {
  const calls: FakeCall[] = []
  const fn: FetchLike = async (url, init) => {
    const parsed = new URL(url)
    const query: Record<string, string> = {}
    parsed.searchParams.forEach((v, k) => { query[k] = v })
    const fields: Record<string, string> = {}
    if (init?.body instanceof URLSearchParams) init.body.forEach((v, k) => { fields[k] = v })
    const call: FakeCall = {
      url,
      path: parsed.pathname,
      method: init?.method ?? 'GET',
      fields,
      query,
      cache: init?.cache,
    }
    calls.push(call)
    return handler(call, calls.length - 1)
  }
  return Object.assign(fn, { calls })
}

/** Replies in order; an unplanned extra request fails the test loudly. */
function queued(...makers: Array<() => Response>) {
  return fakeFetch((call, i) => {
    const make = makers[i]
    if (!make) throw new Error(`unexpected extra request: ${call.method} ${call.url}`)
    return make()
  })
}

const statusReply = (status_code: string, status?: string) => () => json({ id: 'c1', status_code, status })

/** Controllable clock: `sleep` advances it instead of waiting. */
function fakeClock() {
  let t = 0
  const sleeps: number[] = []
  return {
    now: () => t,
    sleep: async (ms: number) => { sleeps.push(ms); t += ms },
    sleeps,
  }
}

/** Runs `fn`, returns the IgError it threw. Fails if it did not throw one. */
async function caught(fn: () => Promise<unknown>): Promise<IgError> {
  try {
    await fn()
  } catch (e) {
    if (e instanceof IgError) return e
    throw new Error(`expected an IgError, got ${String(e)}`)
  }
  throw new Error('expected a throw, got a resolved promise')
}

// ---------------------------------------------------------------- caption size

describe('caption size is measured in bytes', () => {
  it('counts ascii as one byte per character', () => {
    expect(captionByteLength('hello')).toBe(5)
  })

  it('counts an emoji as four bytes, not one character', () => {
    // The whole reason this helper exists: 10 emoji look like 10 characters and
    // cost 40 bytes, so a character count under-reports a long caption badly.
    expect(captionByteLength('🔥')).toBe(4)
    expect(captionByteLength('a🔥')).toBe(5)
  })

  it('accepts a caption exactly on the limit and rejects one byte more', () => {
    expect(fitsInCaption('a'.repeat(CAPTION_MAX_BYTES))).toBe(true)
    expect(fitsInCaption('a'.repeat(CAPTION_MAX_BYTES + 1))).toBe(false)
    // 550 emoji = 2200 bytes exactly; one more tips it over on bytes alone.
    expect(fitsInCaption('🔥'.repeat(CAPTION_MAX_BYTES / 4))).toBe(true)
    expect(fitsInCaption('🔥'.repeat(CAPTION_MAX_BYTES / 4) + '🔥')).toBe(false)
  })

  it('survives an empty caption rather than throwing mid-run', () => {
    expect(captionByteLength('')).toBe(0)
    expect(captionByteLength(undefined as unknown as string)).toBe(0)
  })
})

// -------------------------------------------------------- error classification

describe('isSystemicError', () => {
  it('flags the codes that will fail identically for every queued post', () => {
    // 4/17/32 rate limits, 10/200 permissions, 190 dead token.
    for (const code of [4, 17, 32, 10, 190, 200]) {
      expect(isSystemicError(code)).toBe(true)
    }
  })

  it('does not flag per-item failures', () => {
    // 100 = bad parameter (this post's URL), 2207026 = unsupported video format,
    // 36001 = unsupported image format (seen live on a wrong-branch story),
    // 24 = media not found. The next post in the queue may be perfectly fine.
    for (const code of [100, 2207026, 36001, 24, 1, 0]) {
      expect(isSystemicError(code)).toBe(false)
    }
  })

  it('treats a missing code as per-item, not systemic', () => {
    // A network blip has no Meta code. Halting the whole run on one would mean
    // a single dropped packet stops every scheduled post for the day.
    expect(isSystemicError(undefined)).toBe(false)
    expect(isSystemicError(null)).toBe(false)
  })
})

// ------------------------------------------------------------------- create

describe('createContainer', () => {
  it('sends media_type=REELS and video_url for a reel', async () => {
    const fetch = queued(() => json({ id: '18000000000000000' }))
    const res = await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hello 🔥' },
      { fetch },
    )

    expect(res).toEqual({ id: '18000000000000000' })
    expect(fetch.calls).toHaveLength(1)
    const [call] = fetch.calls
    expect(call.method).toBe('POST')
    expect(call.url).toBe(`${API}/${IG_USER}/media`)
    expect(call.fields.media_type).toBe('REELS')
    expect(call.fields.video_url).toBe('https://cdn.example.com/clip.mp4')
    expect(call.fields.caption).toBe('hello 🔥')
    expect(call.fields.image_url).toBeUndefined()
  })

  it('sends image_url and NO media_type for an image', async () => {
    // Sending media_type=IMAGE is rejected by Meta — an image container is the
    // default. This is the easiest way to break image posting.
    const fetch = queued(() => json({ id: '18000000000000001' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/pic.jpg', mediaType: 'IMAGE', caption: 'hi' },
      { fetch },
    )

    const [call] = fetch.calls
    expect(call.fields.image_url).toBe('https://cdn.example.com/pic.jpg')
    expect(call.fields.media_type).toBeUndefined()
    expect(call.fields.video_url).toBeUndefined()
  })

  it('keeps the access token out of the URL', async () => {
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/pic.jpg', mediaType: 'IMAGE', caption: '' },
      { fetch },
    )
    expect(fetch.calls[0].url).not.toContain(TOKEN)
    expect(fetch.calls[0].fields.access_token).toBe(TOKEN)
    // An empty caption is omitted rather than sent as a blank field.
    expect(fetch.calls[0].fields.caption).toBeUndefined()
  })

  it('falls back to the global fetch when none is injected', async () => {
    // Production passes no `opts.fetch`, so if this resolution broke, every test
    // would still pass and nothing would post. Stub the global rather than call it.
    const fetch = queued(() => json({ id: 'from-global' }))
    const original = globalThis.fetch
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch
    try {
      const res = await createContainer(
        IG_USER, TOKEN,
        { mediaUrl: 'https://cdn.example.com/pic.jpg', mediaType: 'IMAGE', caption: 'hi' },
      )
      expect(res).toEqual({ id: 'from-global' })
      expect(fetch.calls).toHaveLength(1)
    } finally {
      globalThis.fetch = original
    }
  })

  it('sends thumb_offset for a reel cover', async () => {
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi', thumbOffset: 2000 },
      { fetch },
    )
    expect(fetch.calls[0].fields.thumb_offset).toBe('2000')
    expect(fetch.calls[0].fields.cover_url).toBeUndefined()
  })

  it('treats thumbOffset 0 as a real value, not as absent', async () => {
    // Frame zero is a legitimate cover. A truthy check would silently drop it.
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: '', thumbOffset: 0 },
      { fetch },
    )
    expect(fetch.calls[0].fields.thumb_offset).toBe('0')
  })

  it('sends cover_url for a reel cover', async () => {
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      {
        mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi',
        coverUrl: 'https://cdn.example.com/cover.jpg',
      },
      { fetch },
    )
    expect(fetch.calls[0].fields.cover_url).toBe('https://cdn.example.com/cover.jpg')
    expect(fetch.calls[0].fields.thumb_offset).toBeUndefined()
  })

  it('refuses both cover options at once rather than guessing which wins', async () => {
    const fetch = queued()
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      {
        mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi',
        thumbOffset: 2000, coverUrl: 'https://cdn.example.com/cover.jpg',
      },
      { fetch },
    ))
    expect(fetch.calls).toHaveLength(0)
    expect(err.phase).toBe('validate')
    expect(err.message).toContain('pick one')
  })

  it('refuses a thumbOffset that is not whole milliseconds', async () => {
    for (const bad of [-1, 1.5, NaN]) {
      const fetch = queued()
      const err = await caught(() => createContainer(
        IG_USER, TOKEN,
        { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: '', thumbOffset: bad },
        { fetch },
      ))
      expect(fetch.calls).toHaveLength(0)          // never reaches the API
      expect(err.phase).toBe('validate')
      expect(err.message).toContain('thumbOffset')
    }
  })

  it('refuses a cover_url Meta could not fetch', async () => {
    const fetch = queued()
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      {
        mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: '',
        coverUrl: 'http://localhost:3800/cover.jpg',
      },
      { fetch },
    ))
    expect(fetch.calls).toHaveLength(0)
    expect(err.message).toContain('coverUrl')
    expect(err.message).toContain('local')
  })

  it('does not send cover fields on an image, where Meta ignores them', async () => {
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      {
        mediaUrl: 'https://cdn.example.com/pic.jpg', mediaType: 'IMAGE', caption: 'hi',
        thumbOffset: 2000, coverUrl: 'https://cdn.example.com/cover.jpg',
      },
      { fetch },
    )
    // Both dropped, and NOT rejected: a post switched from REELS to IMAGE keeps
    // its leftover cover fields, and that must not fail an otherwise fine post.
    expect(fetch.calls[0].fields.thumb_offset).toBeUndefined()
    expect(fetch.calls[0].fields.cover_url).toBeUndefined()
    expect(fetch.calls[0].fields.image_url).toBe('https://cdn.example.com/pic.jpg')
  })

  it('rejects an oversized caption WITHOUT spending an API call', async () => {
    const fetch = queued()   // any request at all fails the test
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: '🔥'.repeat(600) },
      { fetch },
    ))

    expect(fetch.calls).toHaveLength(0)
    expect(err.phase).toBe('validate')
    expect(err.systemic).toBe(false)
    expect(err.message).toContain('2400 bytes')   // 600 emoji x 4 bytes
    expect(err.message).toContain(String(CAPTION_MAX_BYTES))
  })

  it('accepts a caption sitting exactly on the byte limit', async () => {
    const fetch = queued(() => json({ id: '1' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'a'.repeat(CAPTION_MAX_BYTES) },
      { fetch },
    )
    expect(fetch.calls).toHaveLength(1)
  })

  it('refuses a local media URL Meta could never fetch', async () => {
    const fetch = queued()
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'http://localhost:3800/clip.mp4', mediaType: 'REELS', caption: '' },
      { fetch },
    ))
    expect(fetch.calls).toHaveLength(0)
    expect(err.phase).toBe('validate')
    expect(err.message).toContain('local')
  })

  it('carries Meta code and error_subcode through a non-2xx response', async () => {
    const fetch = queued(() => json({
      error: {
        message: 'Invalid parameter',
        type: 'OAuthException',
        code: 100,
        error_subcode: 2207052,
        fbtrace_id: 'Axxxxxxxxxx',
      },
    }, 400))

    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi' },
      { fetch },
    ))

    expect(err.phase).toBe('create')
    expect(err.httpStatus).toBe(400)
    expect(err.code).toBe(100)
    expect(err.subcode).toBe(2207052)
    expect(err.fbtraceId).toBe('Axxxxxxxxxx')
    expect(err.systemic).toBe(false)          // bad URL for THIS post only
    // The codes must survive into the message: a tick log is often all there is.
    expect(err.message).toContain('code=100')
    expect(err.message).toContain('subcode=2207052')
  })

  it('marks an expired token as systemic so the run stops', async () => {
    // The dmgate bug: without this, code 190 is re-thrown against all 100 queued
    // posts in turn, every one of them failing the same way.
    const fetch = queued(() => json({
      error: { message: 'Error validating access token: Session has expired', code: 190, error_subcode: 463 },
    }, 401))

    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi' },
      { fetch },
    ))

    expect(err.code).toBe(190)
    expect(err.subcode).toBe(463)
    expect(err.systemic).toBe(true)
  })

  it('does not choke on an HTML outage page', async () => {
    // Meta serves HTML, not JSON, when it is having a bad day. A JSON parse
    // exception here would surface as an unrelated crash.
    const fetch = queued(() => new Response('<html><body>Sorry</body></html>', { status: 500 }))
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi' },
      { fetch },
    ))

    expect(err.phase).toBe('create')
    expect(err.httpStatus).toBe(500)
    expect(err.code).toBeUndefined()
    expect(err.systemic).toBe(false)
    expect(err.message).toContain('<html>')
  })

  it('refuses a 200 that came back without an id', async () => {
    // Otherwise `containerId: undefined` gets stored and polled as /undefined.
    const fetch = queued(() => json({}))
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'hi' },
      { fetch },
    ))
    expect(err.phase).toBe('create')
    expect(err.message).toContain('no id')
  })
})

describe('createContainer > stories', () => {
  it('sends media_type=STORIES with image_url for a photo story', async () => {
    const fetch = queued(() => json({ id: 'story-1' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.jpg', mediaType: 'STORIES', caption: '' },
      { fetch },
    )
    expect(fetch.calls[0].fields.media_type).toBe('STORIES')
    expect(fetch.calls[0].fields.image_url).toBe('https://cdn.example.com/story.jpg')
    expect(fetch.calls[0].fields.video_url).toBeUndefined()
  })

  it('sends video_url for a video story, chosen off the file extension', async () => {
    // `mediaType: 'STORIES'` does not say photo or video; the URL is all we have.
    const fetch = queued(() => json({ id: 'story-2' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.MP4?sig=abc', mediaType: 'STORIES', caption: '' },
      { fetch },
    )
    expect(fetch.calls[0].fields.video_url).toBe('https://cdn.example.com/story.MP4?sig=abc')
    expect(fetch.calls[0].fields.image_url).toBeUndefined()
  })

  it('drops the caption — a story never shows one', async () => {
    const fetch = queued(() => json({ id: 'story-3' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.jpg', mediaType: 'STORIES', caption: 'never seen' },
      { fetch },
    )
    expect(fetch.calls[0].fields.caption).toBeUndefined()
  })

  it('does not fail a story over the caption limit, since no caption is sent', async () => {
    const fetch = queued(() => json({ id: 'story-4' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.jpg', mediaType: 'STORIES', caption: '🔥'.repeat(600) },
      { fetch },
    )
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].fields.caption).toBeUndefined()
  })

  it('sends image_url for a png story too, not just jpg', async () => {
    const fetch = queued(() => json({ id: 'story-6' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.png', mediaType: 'STORIES', caption: '' },
      { fetch },
    )
    expect(fetch.calls[0].fields.image_url).toBe('https://cdn.example.com/story.png')
  })

  it('refuses a story URL with no recognisable extension instead of guessing', async () => {
    // Guessing wrong costs a real 36001 from Meta minutes later, from inside a
    // tick. Vercel Blob keeps the filename, so Hoot's own URLs always have one —
    // a URL without an extension means something upstream is already wrong.
    const fetch = queued()
    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/asset/9f2a1c?sig=abc', mediaType: 'STORIES', caption: '' },
      { fetch },
    ))

    expect(fetch.calls).toHaveLength(0)
    expect(err.phase).toBe('validate')
    expect(err.systemic).toBe(false)
    expect(err.message).toContain('no recognisable file extension')
    expect(err.message).toContain('.mp4')          // tells the caller the fix
  })

  it('classifies Meta\'s real wrong-branch rejection as per-item, not systemic', async () => {
    // Observed live: media_type=STORIES with an mp4 sent as image_url returns
    // code 36001 / subcode 2207084. One unplayable file must not halt a queue of
    // 99 good ones — 36001 is deliberately absent from SYSTEMIC_ERROR_CODES.
    // (The probe recorded the codes, not the HTTP status; 400 is the fixture's
    // assumption and nothing here asserts on it.)
    const fetch = queued(() => json({
      error: {
        message: 'The image format is not supported.',
        type: 'OAuthException',
        code: 36001,
        error_subcode: 2207084,
      },
    }, 400))

    const err = await caught(() => createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.jpg', mediaType: 'STORIES', caption: '' },
      { fetch },
    ))

    expect(err.phase).toBe('create')
    expect(err.code).toBe(36001)
    expect(err.subcode).toBe(2207084)
    expect(err.systemic).toBe(false)               // skip this post, keep the run
    expect(isSystemicError(36001)).toBe(false)
    expect(err.message).toContain('The image format is not supported.')
    expect(err.message).toContain('subcode=2207084')
  })

  it('does not send cover fields on a story', async () => {
    const fetch = queued(() => json({ id: 'story-5' }))
    await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/story.jpg', mediaType: 'STORIES', caption: '', thumbOffset: 2000 },
      { fetch },
    )
    expect(fetch.calls[0].fields.thumb_offset).toBeUndefined()
  })
})

// ------------------------------------------------------------------- status

describe('getContainerStatus', () => {
  it('reads status_code, and asks Next.js not to cache the answer', async () => {
    const fetch = queued(statusReply('FINISHED'))
    const status = await getContainerStatus('c1', TOKEN, { fetch })

    expect(status).toBe('FINISHED')
    const [call] = fetch.calls
    expect(call.method).toBe('GET')
    expect(call.path).toBe(`${V}/c1`)
    expect(call.query.fields).toBe('status_code,status')
    // Without no-store a cached IN_PROGRESS is re-served until the poll times out.
    expect(call.cache).toBe('no-store')
  })

  it('surfaces a status_code it does not recognise instead of guessing', async () => {
    const fetch = queued(statusReply('PUBLISHED'))
    const err = await caught(() => getContainerStatus('c1', TOKEN, { fetch }))
    expect(err.phase).toBe('status')
    expect(err.message).toContain('PUBLISHED')
  })
})

// --------------------------------------------------------------------- wait

describe('waitForContainer', () => {
  it('polls until FINISHED — the measured reel case', async () => {
    // Measured against a real account: IN_PROGRESS five times, FINISHED at ~28s.
    const fetch = queued(
      statusReply('IN_PROGRESS'),
      statusReply('IN_PROGRESS'),
      statusReply('IN_PROGRESS'),
      statusReply('IN_PROGRESS'),
      statusReply('IN_PROGRESS'),
      statusReply('FINISHED'),
    )
    const clock = fakeClock()
    const res = await waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep, intervalMs: 5_000, timeoutMs: 45_000,
    })

    expect(res).toEqual({ status: 'FINISHED', polls: 6, ms: 25_000 })
    expect(clock.sleeps).toEqual([5_000, 5_000, 5_000, 5_000, 5_000])
  })

  it('returns after a single poll when the container is already finished', async () => {
    // Image containers usually are. No reason to sleep 5s before looking.
    const fetch = queued(statusReply('FINISHED'))
    const clock = fakeClock()
    const res = await waitForContainer('c1', TOKEN, { fetch, now: clock.now, sleep: clock.sleep })

    expect(res).toEqual({ status: 'FINISHED', polls: 1, ms: 0 })
    expect(clock.sleeps).toEqual([])
  })

  it('throws on ERROR and quotes Meta\'s own explanation', async () => {
    const fetch = queued(statusReply('ERROR', 'Error: 2207026 - Unsupported video format'))
    const clock = fakeClock()
    const err = await caught(() => waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep,
    }))

    expect(err.phase).toBe('wait')
    expect(err.containerStatus).toBe('ERROR')
    expect(err.systemic).toBe(false)          // a broken video is this post's problem
    expect(err.message).toContain('2207026')  // without this, "ERROR" is all you get
    expect(fetch.calls).toHaveLength(1)       // stops immediately, does not keep polling
  })

  it('throws on EXPIRED', async () => {
    const fetch = queued(statusReply('EXPIRED'))
    const clock = fakeClock()
    const err = await caught(() => waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep,
    }))

    expect(err.phase).toBe('wait')
    expect(err.containerStatus).toBe('EXPIRED')
    expect(err.systemic).toBe(false)
    expect(clock.sleeps).toEqual([])
  })

  it('gives up on the deadline instead of sleeping past it', async () => {
    // 20s budget, 5s interval: polls at 0/5/10/15/20s, then the next sleep would
    // land at 25s — past the deadline — so it stops at five polls, four sleeps.
    const fetch = fakeFetch(() => json({ status_code: 'IN_PROGRESS' }))
    const clock = fakeClock()
    const err = await caught(() => waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep, intervalMs: 5_000, timeoutMs: 20_000,
    }))

    expect(fetch.calls).toHaveLength(5)
    expect(clock.sleeps).toEqual([5_000, 5_000, 5_000, 5_000])
    expect(err.phase).toBe('wait')
    expect(err.containerStatus).toBe('IN_PROGRESS')
    expect(err.systemic).toBe(false)
    expect(err.message).toContain('20000ms')
    expect(err.message).toContain('5 polls')
  })

  it('always polls at least once, even with a budget smaller than the interval', async () => {
    const fetch = fakeFetch(() => json({ status_code: 'IN_PROGRESS' }))
    const clock = fakeClock()
    await caught(() => waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep, intervalMs: 5_000, timeoutMs: 1_000,
    }))
    expect(fetch.calls).toHaveLength(1)
    expect(clock.sleeps).toEqual([])
  })

  it('passes a rate limit hit while polling straight through as systemic', async () => {
    const fetch = queued(() => json({ error: { message: 'rate limited', code: 4, error_subcode: 1349174 } }, 429))
    const clock = fakeClock()
    const err = await caught(() => waitForContainer('c1', TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep,
    }))

    expect(err.phase).toBe('status')
    expect(err.code).toBe(4)
    expect(err.subcode).toBe(1349174)
    expect(err.systemic).toBe(true)
  })
})

// ------------------------------------------------------------------ publish

describe('publishContainer', () => {
  it('publishes the container and returns the live media id', async () => {
    const fetch = queued(() => json({ id: '17900000000000000' }))
    const res = await publishContainer(IG_USER, TOKEN, 'c1', { fetch })

    expect(res).toEqual({ id: '17900000000000000' })
    const [call] = fetch.calls
    expect(call.method).toBe('POST')
    expect(call.url).toBe(`${API}/${IG_USER}/media_publish`)
    expect(call.fields.creation_id).toBe('c1')
    expect(call.url).not.toContain(TOKEN)
  })

  it('refuses to report success when no media id came back', async () => {
    const fetch = queued(() => json({}))
    const err = await caught(() => publishContainer(IG_USER, TOKEN, 'c1', { fetch }))
    expect(err.phase).toBe('publish')
    expect(err.message).toContain('no media id')
  })

  it('marks a permissions failure as systemic', async () => {
    const fetch = queued(() => json({
      error: { message: 'Insufficient permission', code: 200, error_subcode: 2207050 },
    }, 403))
    const err = await caught(() => publishContainer(IG_USER, TOKEN, 'c1', { fetch }))
    expect(err.code).toBe(200)
    expect(err.systemic).toBe(true)
  })
})

// -------------------------------------------------------------- the daily cap

describe('getPublishingQuota', () => {
  it('reads the shape the live account actually returns', async () => {
    // Copied verbatim from a probe of this account:
    // GET /content_publishing_limit?fields=quota_usage,config
    const fetch = queued(() => json({
      data: [{ quota_usage: 0, config: { quota_total: 100, quota_duration: 86400 } }],
    }))
    const quota = await getPublishingQuota(IG_USER, TOKEN, { fetch })

    expect(quota).toEqual({ used: 0, total: 100, durationSeconds: 86_400 })
    expect(hasQuota(quota)).toBe(true)

    const [call] = fetch.calls
    expect(call.method).toBe('GET')
    expect(call.path).toBe(`${V}/${IG_USER}/content_publishing_limit`)
    expect(call.query.fields).toBe('quota_usage,config')
    expect(call.cache).toBe('no-store')
  })

  it('survives an empty data array instead of throwing on data[0]', async () => {
    // `{"data":[]}` is a real response. Reading .config off undefined would
    // crash a tick that was otherwise perfectly able to post.
    const fetch = queued(() => json({ data: [] }))
    const quota = await getPublishingQuota(IG_USER, TOKEN, { fetch })

    expect(quota).toEqual({ used: 0, total: 100, durationSeconds: 86_400 })
    expect(hasQuota(quota)).toBe(true)
  })

  it('survives data being missing altogether', async () => {
    const fetch = queued(() => json({}))
    const quota = await getPublishingQuota(IG_USER, TOKEN, { fetch })
    expect(quota).toEqual({ used: 0, total: 100, durationSeconds: 86_400 })
  })

  it('falls back to the documented cap when config is absent', async () => {
    const fetch = queued(() => json({ data: [{ quota_usage: 7 }] }))
    const quota = await getPublishingQuota(IG_USER, TOKEN, { fetch })

    expect(quota.used).toBe(7)                 // the real number is still used
    expect(quota.total).toBe(PUBLISH_LIMIT_PER_24H)
    expect(quota.durationSeconds).toBe(86_400)
    expect(hasQuota(quota)).toBe(true)
  })

  it('reports no room left when the cap is spent', async () => {
    const fetch = queued(() => json({
      data: [{ quota_usage: 100, config: { quota_total: 100, quota_duration: 86400 } }],
    }))
    const quota = await getPublishingQuota(IG_USER, TOKEN, { fetch })

    expect(quota.used).toBe(100)
    expect(hasQuota(quota)).toBe(false)
  })

  it('carries code and subcode through a non-2xx', async () => {
    const fetch = queued(() => json({
      error: { message: 'Error validating access token', code: 190, error_subcode: 463 },
    }, 401))
    const err = await caught(() => getPublishingQuota(IG_USER, TOKEN, { fetch }))

    expect(err.phase).toBe('quota')
    expect(err.httpStatus).toBe(401)
    expect(err.code).toBe(190)
    expect(err.subcode).toBe(463)
    expect(err.systemic).toBe(true)
  })
})

describe('hasQuota', () => {
  it('is room-for-one-more, not room-for-none', async () => {
    // The off-by-one that matters: 99/100 may still post, 100/100 may not.
    expect(hasQuota({ used: 0, total: 100, durationSeconds: 86_400 })).toBe(true)
    expect(hasQuota({ used: 99, total: 100, durationSeconds: 86_400 })).toBe(true)
    expect(hasQuota({ used: 100, total: 100, durationSeconds: 86_400 })).toBe(false)
    // Meta has been known to report usage above the cap after a burst.
    expect(hasQuota({ used: 101, total: 100, durationSeconds: 86_400 })).toBe(false)
  })
})

// ------------------------------------------------------------------- stats

describe('getRecentMedia', () => {
  it('maps the shape the live account actually returns', async () => {
    const fetch = queued(() => json({
      data: [{
        id: '17900000000000001',
        media_type: 'VIDEO',
        caption: 'shipped it',
        like_count: 50,
        comments_count: 27,
        timestamp: '2026-08-11T14:02:11+0000',
        permalink: 'https://www.instagram.com/reel/Cxxxxxxxxxx/',
      }],
    }))
    const media = await getRecentMedia(IG_USER, TOKEN, { limit: 5 }, { fetch })

    expect(media).toEqual([{
      id: '17900000000000001',
      productType: '',
        thumbnailUrl: null,
        mediaType: 'VIDEO',
      caption: 'shipped it',
      likes: 50,
      comments: 27,
      timestamp: '2026-08-11T14:02:11+0000',
      permalink: 'https://www.instagram.com/reel/Cxxxxxxxxxx/',
    }])

    const [call] = fetch.calls
    expect(call.path).toBe(`${V}/${IG_USER}/media`)
    expect(call.query.limit).toBe('5')
    expect(call.query.fields).toBe(
      'id,media_type,media_product_type,caption,like_count,comments_count,timestamp,permalink,thumbnail_url,media_url',
    )
    expect(call.cache).toBe('no-store')
  })

  it('reads a published reel back as VIDEO — the write shape is not the read shape', async () => {
    // You POST media_type=REELS and GET media_type=VIDEO. There is no 'REELS'
    // on the read side at all, so matching a stat row to a queued post by type
    // silently matches nothing.
    const fetch = queued(() => json({ data: [{ id: '1', media_type: 'VIDEO' }] }))
    const [reel] = await getRecentMedia(IG_USER, TOKEN, {}, { fetch })
    expect(reel.mediaType).toBe('VIDEO')
    expect(reel.mediaType).not.toBe('REELS')
  })

  it('defaults limit to 10', async () => {
    const fetch = queued(() => json({ data: [] }))
    await getRecentMedia(IG_USER, TOKEN, {}, { fetch })
    expect(fetch.calls[0].query.limit).toBe('10')
  })

  it('returns an empty list for an account with no posts', async () => {
    const fetch = queued(() => json({ data: [] }))
    expect(await getRecentMedia(IG_USER, TOKEN, {}, { fetch })).toEqual([])
  })

  it('survives data being missing altogether', async () => {
    const fetch = queued(() => json({}))
    expect(await getRecentMedia(IG_USER, TOKEN, {}, { fetch })).toEqual([])
  })

  it('fills in fields Instagram omits, including a hidden like count', async () => {
    // A post with no caption omits `caption`; an account that hides its like
    // counts omits `like_count`. Neither is an error, both would render "undefined".
    const fetch = queued(() => json({ data: [{ id: '2', media_type: 'IMAGE' }] }))
    const [row] = await getRecentMedia(IG_USER, TOKEN, {}, { fetch })

    expect(row).toEqual({
      id: '2', productType: '',
        thumbnailUrl: null,
        mediaType: 'IMAGE', caption: '', likes: 0, comments: 0,
      timestamp: '', permalink: '',
    })
  })

  it('refuses an out-of-range limit without spending a call', async () => {
    for (const bad of [0, -1, 101, 2.5]) {
      const fetch = queued()
      const err = await caught(() => getRecentMedia(IG_USER, TOKEN, { limit: bad }, { fetch }))
      expect(fetch.calls).toHaveLength(0)
      expect(err.phase).toBe('validate')
      expect(err.message).toContain('limit')
    }
  })

  it('carries code and subcode through a non-2xx', async () => {
    const fetch = queued(() => json({
      error: { message: 'Application request limit reached', code: 4, error_subcode: 1349174 },
    }, 429))
    const err = await caught(() => getRecentMedia(IG_USER, TOKEN, {}, { fetch }))

    expect(err.phase).toBe('media')
    expect(err.code).toBe(4)
    expect(err.subcode).toBe(1349174)
    expect(err.systemic).toBe(true)
  })
})

describe('getAccountInsights', () => {
  it('digs the numbers out of data[i].values[0].value', async () => {
    // Verbatim from a probe of this account — note profile_views is ABSENT.
    const fetch = queued(() => json({
      data: [
        { name: 'reach', values: [{ value: 1679 }] },
        { name: 'follower_count', values: [{ value: 0 }] },
      ],
    }))
    const insights = await getAccountInsights(IG_USER, TOKEN, { fetch })

    expect(insights).toEqual({ reach: 1679, followerCount: 0, profileViews: 0 })

    const [call] = fetch.calls
    expect(call.path).toBe(`${V}/${IG_USER}/insights`)
    expect(call.query.metric).toBe('reach,follower_count,profile_views')
    expect(call.query.period).toBe('day')
  })

  it('does not throw when a metric is missing entirely', async () => {
    // A stats panel that 500s because Meta withheld one number is worse than a
    // stats panel showing a zero.
    const fetch = queued(() => json({ data: [{ name: 'reach', values: [{ value: 42 }] }] }))
    expect(await getAccountInsights(IG_USER, TOKEN, { fetch }))
      .toEqual({ reach: 42, followerCount: 0, profileViews: 0 })
  })

  it('handles an empty values array on a metric that IS present', async () => {
    const fetch = queued(() => json({ data: [{ name: 'reach', values: [] }] }))
    expect(await getAccountInsights(IG_USER, TOKEN, { fetch }))
      .toEqual({ reach: 0, followerCount: 0, profileViews: 0 })
  })

  it('returns zeros for an empty or missing data array', async () => {
    const empty = queued(() => json({ data: [] }))
    expect(await getAccountInsights(IG_USER, TOKEN, { fetch: empty }))
      .toEqual({ reach: 0, followerCount: 0, profileViews: 0 })

    const absent = queued(() => json({}))
    expect(await getAccountInsights(IG_USER, TOKEN, { fetch: absent }))
      .toEqual({ reach: 0, followerCount: 0, profileViews: 0 })
  })

  it('carries code and subcode through a non-2xx', async () => {
    const fetch = queued(() => json({
      error: { message: 'Insufficient permission', code: 10, error_subcode: 2108006 },
    }, 403))
    const err = await caught(() => getAccountInsights(IG_USER, TOKEN, { fetch }))

    expect(err.phase).toBe('insights')
    expect(err.code).toBe(10)
    expect(err.subcode).toBe(2108006)
    expect(err.systemic).toBe(true)
  })
})

// ------------------------------------------------------------ all three steps

describe('the full create -> wait -> publish sequence', () => {
  it('threads the container id through and ends with a live media id', async () => {
    const fetch = queued(
      () => json({ id: 'container-42' }),
      statusReply('IN_PROGRESS'),
      statusReply('FINISHED'),
      () => json({ id: 'media-99' }),
    )
    const clock = fakeClock()

    const container = await createContainer(
      IG_USER, TOKEN,
      { mediaUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'REELS', caption: 'ship it 🚀' },
      { fetch },
    )
    const waited = await waitForContainer(container.id, TOKEN, {
      fetch, now: clock.now, sleep: clock.sleep, intervalMs: 5_000,
    })
    const media = await publishContainer(IG_USER, TOKEN, container.id, { fetch })

    expect(container.id).toBe('container-42')
    expect(waited.polls).toBe(2)
    expect(media.id).toBe('media-99')

    expect(fetch.calls.map(c => `${c.method} ${c.path}`)).toEqual([
      `POST ${V}/${IG_USER}/media`,
      `GET ${V}/container-42`,
      `GET ${V}/container-42`,
      `POST ${V}/${IG_USER}/media_publish`,
    ])

    // The polls must be aimed at the container, and the publish at the user.
    expect(fetch.calls[1].path).toContain('container-42')
    expect(fetch.calls[3].fields.creation_id).toBe('container-42')
  })
})
