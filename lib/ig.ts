/**
 * Hoot — the Instagram publishing client. Everything that talks to Meta lives
 * here; nothing else in the app may call graph.instagram.com directly.
 *
 * Publishing is three steps, not one:
 *
 *   1. create a container   POST /{ig-user-id}/media          -> {id}
 *   2. wait for it to cook  GET  /{container-id}?fields=...   -> IN_PROGRESS | FINISHED | ERROR | EXPIRED
 *   3. publish it           POST /{ig-user-id}/media_publish  -> {id}   (the live post)
 *
 * Step 2 is not optional and is not instant: a REELS container built from a
 * public mp4 was measured at IN_PROGRESS five times, then FINISHED at ~28s.
 * Meta cURLs the media itself, so `mediaUrl` has to be reachable from the
 * public internet — localhost and file paths cannot work, ever.
 *
 * Two rules the rest of the app depends on:
 *   - every failure carries Meta's `code` and `error_subcode`. Debugging Meta
 *     without the subcode is guesswork; the message alone is often generic.
 *   - failures are classified systemic vs per-item (see `isSystemicError`).
 *     dmgate shipped without that distinction and a single permissions error
 *     was re-thrown against every queued item in turn.
 */

import { CAPTION_MAX_BYTES, type ScheduledPost } from './types'

/**
 * The Instagram Login host — NOT graph.facebook.com. They are different auth
 * worlds: a token minted for one is rejected by the other, and the rejection
 * reads as a vague permissions error rather than "wrong host", which is how an
 * afternoon disappears.
 */
export const API = 'https://graph.instagram.com/v23.0'

/**
 * Meta caps API-published posts at 100 per rolling 24h, per account. Used as
 * the fallback when the account's own `content_publishing_limit` does not
 * report a `quota_total` — see `getPublishingQuota`.
 */
export const PUBLISH_LIMIT_PER_24H = 100

/** Rolling window the cap is measured over. Meta reports 86400 (24h). */
export const PUBLISH_LIMIT_WINDOW_SECONDS = 86_400

/**
 * Matches the measured cadence: a reel that finishes at ~28s is ~6 polls.
 * Polling faster does not make Meta's transcoder faster.
 */
export const DEFAULT_POLL_INTERVAL_MS = 5_000

/**
 * Under Vercel's 60s function ceiling on purpose, with room left to publish
 * afterwards. A caller that has already burned part of its budget should pass
 * what it has left rather than trusting this.
 */
export const DEFAULT_WAIT_TIMEOUT_MS = 45_000

export type ContainerStatus = 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED'

/** Which of the three steps blew up. Carried on every error for the tick log. */
export type IgPhase =
  | 'validate' | 'create' | 'status' | 'publish' | 'wait'
  | 'quota' | 'media' | 'insights'

/** Narrow shape of `fetch` so tests can hand in a fake and never hit a socket. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface IgOptions {
  /**
   * Defaults to the global `fetch`, resolved at call time rather than at import
   * time so a test that stubs `globalThis.fetch` still takes effect.
   */
  fetch?: FetchLike
}

export interface WaitOptions extends IgOptions {
  /** Total budget for the wait. */
  timeoutMs?: number
  /** Gap between polls. */
  intervalMs?: number
  /** Injectable clock + sleep, so tests exercise the deadline without waiting. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** Taken straight off the shared contract so the two cannot drift apart. */
export type CreateContainerInput = Pick<
  ScheduledPost,
  'mediaUrl' | 'mediaType' | 'caption' | 'thumbOffset' | 'coverUrl'
>

export interface WaitResult {
  status: 'FINISHED'
  polls: number
  ms: number
}

// ------------------------------------------------------------------- errors

/**
 * Codes that mean "stop the whole run", not "skip this post".
 *
 *    4  — app-level rate limit (the whole app is throttled)
 *   17  — user-level rate limit
 *   32  — page-level rate limit
 *   10  — permission denied: the app does not hold the permission
 *  190  — access token invalid or expired
 *  200  — insufficient scope for this action
 *
 * Every one of these will fail identically for the next post in the queue, so
 * retrying down the queue just burns the rate limit deeper. Anything else —
 * a bad media URL, a video Meta cannot transcode, a caption Meta dislikes — is
 * that post's problem alone and the run should move on.
 *
 * Deliberately exactly this set. Do not add a code here on a hunch; a wrong
 * entry halts a healthy run, and a missing one hammers the API.
 */
export const SYSTEMIC_ERROR_CODES: readonly number[] = [4, 17, 32, 10, 190, 200]

export function isSystemicError(code: number | null | undefined): boolean {
  return typeof code === 'number' && SYSTEMIC_ERROR_CODES.includes(code)
}

interface IgErrorInit {
  phase: IgPhase
  /** Meta's `error.code`. */
  code?: number
  /** Meta's `error.error_subcode` — usually the only field that says what to fix. */
  subcode?: number
  httpStatus?: number
  /** Meta's `error.fbtrace_id`. Support will ask for it. */
  fbtraceId?: string
  /** Set when the failure was a container status rather than an HTTP error. */
  containerStatus?: ContainerStatus
}

/**
 * One error type for the whole module, so callers never have to guess whether
 * they caught an Error, a string, or a raw response body.
 */
export class IgError extends Error {
  readonly phase: IgPhase
  readonly code?: number
  readonly subcode?: number
  readonly httpStatus?: number
  readonly fbtraceId?: string
  readonly containerStatus?: ContainerStatus
  /** true = abandon the run. See SYSTEMIC_ERROR_CODES. */
  readonly systemic: boolean

  constructor(message: string, init: IgErrorInit) {
    // The codes go in the message too. A tick log is often the only artefact
    // that survives a failure, and `[create] ...` with no code is unactionable.
    const bits = [`phase=${init.phase}`]
    if (init.httpStatus !== undefined) bits.push(`http=${init.httpStatus}`)
    if (init.code !== undefined) bits.push(`code=${init.code}`)
    if (init.subcode !== undefined) bits.push(`subcode=${init.subcode}`)
    if (init.fbtraceId) bits.push(`fbtrace=${init.fbtraceId}`)
    super(`${message} (${bits.join(' ')})`)

    this.name = 'IgError'
    this.phase = init.phase
    this.code = init.code
    this.subcode = init.subcode
    this.httpStatus = init.httpStatus
    this.fbtraceId = init.fbtraceId
    this.containerStatus = init.containerStatus
    this.systemic = isSystemicError(init.code)
  }
}

// --------------------------------------------------------------- validation

export function captionByteLength(caption: string): number {
  // BYTES, not characters. Meta counts UTF-8, where an emoji costs 4 and a
  // character count quietly under-reports by hundreds on an emoji-heavy caption.
  return new TextEncoder().encode(caption || '').length
}

export function fitsInCaption(caption: string): boolean {
  return captionByteLength(caption) <= CAPTION_MAX_BYTES
}

function requireString(value: unknown, name: string, phase: IgPhase): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new IgError(`${name} is required`, { phase })
  }
  return value
}

/**
 * Meta fetches the media from its own servers. Anything it cannot reach is a
 * guaranteed failure ~30s later, disguised as a container ERROR — cheaper and
 * far clearer to refuse it here.
 */
function assertPublicUrl(value: string, field: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new IgError(`${field} is not a URL: ${value}`, { phase: 'validate' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new IgError(`${field} must be http(s), got ${url.protocol}`, { phase: 'validate' })
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')  // strip IPv6 brackets
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    throw new IgError(
      `${field} ${value} is local — Meta fetches the file itself and cannot reach your machine`,
      { phase: 'validate' },
    )
  }
  return url
}

const VIDEO_EXTENSION = /\.(mp4|mov|m4v)$/i
const IMAGE_EXTENSION = /\.(jpg|jpeg|png|heic|heif|webp)$/i

/**
 * A story can be a photo OR a video, and `mediaType: 'STORIES'` does not say
 * which — but Meta still wants `image_url` for one and `video_url` for the
 * other. The file extension is the only signal available.
 *
 * Both branches are verified against the live API, and so is the penalty for
 * guessing wrong: an mp4 sent down the image branch comes back
 * `code=36001 subcode=2207084 "The image format is not supported."` — loud, at
 * container creation, and only for that post.
 *
 * `unknown` is therefore refused up front rather than defaulted. Hoot's own
 * media comes from Vercel Blob, which preserves the filename and so always
 * carries an extension; a URL without one is unusual enough that failing at
 * validation beats a 36001 arriving minutes later from inside a tick.
 */
function mediaKindFromUrl(url: URL): 'video' | 'image' | 'unknown' {
  if (VIDEO_EXTENSION.test(url.pathname)) return 'video'
  if (IMAGE_EXTENSION.test(url.pathname)) return 'image'
  return 'unknown'
}

// ------------------------------------------------------------------ transport

interface MetaError {
  message?: string
  code?: number
  error_subcode?: number
  fbtrace_id?: string
}

function numeric(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined
}

/**
 * One request. Turns every way Meta can fail — HTTP error, error body under a
 * 200, an HTML outage page, a dead socket — into an IgError carrying whatever
 * identifying detail survived.
 */
async function call(
  url: string,
  init: RequestInit | undefined,
  phase: IgPhase,
  fetchImpl: FetchLike | undefined,
): Promise<Record<string, unknown>> {
  const doFetch = fetchImpl ?? (globalThis.fetch as FetchLike | undefined)
  if (typeof doFetch !== 'function') {
    throw new IgError('no fetch available — pass opts.fetch', { phase })
  }

  let res: Response
  try {
    res = await doFetch(url, init)
  } catch (e) {
    // DNS or socket failure. There is no Meta code, so this stays per-item and
    // the post is retried on a later tick.
    throw new IgError(`network error: ${(e as Error).message}`, { phase })
  }

  const raw = await res.text().catch(() => '')
  let body: Record<string, unknown> = {}
  try {
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    // Meta serves an HTML error page during an outage. Leave body empty and let
    // the !res.ok branch below report the status plus a snippet of the page.
  }

  const err = body.error as MetaError | undefined
  if (!res.ok || err) {
    throw new IgError(
      err?.message || `HTTP ${res.status}${raw ? `: ${raw.slice(0, 200)}` : ''}`,
      {
        phase,
        httpStatus: res.status,
        code: numeric(err?.code),
        subcode: numeric(err?.error_subcode),
        fbtraceId: typeof err?.fbtrace_id === 'string' ? err.fbtrace_id : undefined,
      },
    )
  }
  return body
}

/** Meta returns ids as strings, but has been seen to return numbers. */
function idOf(body: Record<string, unknown>): string {
  const id = body.id
  if (typeof id === 'string' && id) return id
  if (typeof id === 'number') return String(id)
  return ''
}

/**
 * POST bodies are form-encoded with the token inside the body, not the query
 * string, so an access token never lands in a URL (and therefore never in a
 * proxy or access log).
 */
function form(params: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  }
}

// ---------------------------------------------------------------- step 1: create

/**
 * The reel cover. Two ways, both verified against the live API:
 *
 *   thumb_offset=2000                 freeze the frame 2000ms into the video
 *   cover_url=https://.../cover.jpg   use this image instead
 *
 * Both at once is refused rather than guessed at. Meta may well have a rule for
 * which wins, but silently picking one means the cover you get is not the cover
 * you asked for and nothing anywhere says so.
 */
function applyCover(params: Record<string, string>, input: CreateContainerInput): void {
  const hasOffset = input.thumbOffset !== undefined && input.thumbOffset !== null
  const hasCover = typeof input.coverUrl === 'string' && input.coverUrl !== ''

  if (hasOffset && hasCover) {
    throw new IgError(
      'thumbOffset and coverUrl are both set — pick one, they are two ways to do the same thing',
      { phase: 'validate' },
    )
  }

  if (hasOffset) {
    const ms = input.thumbOffset as number
    if (!Number.isInteger(ms) || ms < 0) {
      // A NaN or a negative would go out as `thumb_offset=NaN` and come back as
      // a generic invalid-parameter error 30 seconds of transcoding later.
      throw new IgError(
        `thumbOffset must be a whole number of milliseconds >= 0, got ${JSON.stringify(input.thumbOffset)}`,
        { phase: 'validate' },
      )
    }
    params.thumb_offset = String(ms)
    return
  }

  if (hasCover) {
    // Meta cURLs this one too, so it has the same public-URL requirement.
    assertPublicUrl(input.coverUrl as string, 'coverUrl')
    params.cover_url = input.coverUrl as string
  }
}

/**
 * Step 1. Hands Meta a public URL and a caption; gets back a container id.
 * Returns almost immediately — the container is NOT ready to publish yet.
 */
export async function createContainer(
  igUserId: string,
  token: string,
  input: CreateContainerInput,
  opts: IgOptions = {},
): Promise<{ id: string }> {
  requireString(igUserId, 'igUserId', 'validate')
  requireString(token, 'token', 'validate')
  requireString(input?.mediaUrl, 'mediaUrl', 'validate')
  const mediaUrl = assertPublicUrl(input.mediaUrl, 'mediaUrl')

  if (
    input.mediaType !== 'REELS' &&
    input.mediaType !== 'IMAGE' &&
    input.mediaType !== 'STORIES'
  ) {
    // Guards against junk arriving from storage; the else-branch below would
    // otherwise silently treat an unknown type as an image.
    throw new IgError(`unknown mediaType ${JSON.stringify(input.mediaType)}`, { phase: 'validate' })
  }

  // Stories carry no caption. Meta accepts one and drops it, which reads as a
  // bug in Hoot rather than in the API — so it is dropped here, visibly, and an
  // over-long caption on a story is therefore not an error: nothing is sent.
  const caption = input.mediaType === 'STORIES' ? '' : (input.caption || '')
  const bytes = captionByteLength(caption)
  if (bytes > CAPTION_MAX_BYTES) {
    // Refused before the request: this fails identically every attempt, so
    // spending an API call (and a slot against the rate limit) on it is waste.
    throw new IgError(
      `caption is ${bytes} bytes, Meta's limit is ${CAPTION_MAX_BYTES}`,
      { phase: 'validate' },
    )
  }

  const params: Record<string, string> = { access_token: token }
  if (caption) params.caption = caption

  if (input.mediaType === 'REELS') {
    params.media_type = 'REELS'
    params.video_url = input.mediaUrl
    applyCover(params, input)
  } else if (input.mediaType === 'STORIES') {
    params.media_type = 'STORIES'
    // Photo story or video story — the type does not say, the URL does.
    const kind = mediaKindFromUrl(mediaUrl)
    if (kind === 'unknown') {
      throw new IgError(
        `mediaUrl ${input.mediaUrl} has no recognisable file extension, so it is impossible to tell ` +
        'whether this story is a photo or a video. Supply a URL ending in .mp4/.mov/.m4v or ' +
        '.jpg/.jpeg/.png/.heic/.webp — guessing wrong makes Meta answer 36001 "The image format is not supported."',
        { phase: 'validate' },
      )
    }
    if (kind === 'video') params.video_url = input.mediaUrl
    else params.image_url = input.mediaUrl
    // No cover here: Meta ignores thumb_offset/cover_url on a story, so sending
    // them just puts noise in the request.
  } else {
    // No media_type for images — an image container is the default, and
    // sending media_type=IMAGE is rejected.
    params.image_url = input.mediaUrl
  }

  const body = await call(
    `${API}/${encodeURIComponent(igUserId)}/media`,
    form(params),
    'create',
    opts.fetch,
  )
  const id = idOf(body)
  if (!id) {
    // A missing id would be stored as `containerId: undefined` and polled as
    // `/undefined` forever. Fail loudly right here instead.
    throw new IgError('container created but no id came back', { phase: 'create' })
  }
  return { id }
}

// ---------------------------------------------------------------- step 2: poll

export interface ContainerState {
  statusCode: ContainerStatus
  /**
   * Meta's human-readable detail, e.g. "Error: 2207026 - unsupported video
   * format". On an ERROR this is the only thing that says what went wrong.
   */
  status?: string
}

/**
 * Both fields in one request. `getContainerStatus` returns only the status_code
 * (the shared contract); the wait loop uses this one so a failure can quote
 * Meta's own explanation.
 */
export async function getContainerState(
  containerId: string,
  token: string,
  opts: IgOptions = {},
): Promise<ContainerState> {
  requireString(containerId, 'containerId', 'validate')
  requireString(token, 'token', 'validate')

  const url = new URL(`${API}/${encodeURIComponent(containerId)}`)
  url.searchParams.set('fields', 'status_code,status')
  url.searchParams.set('access_token', token)

  // `no-store` is load-bearing: Next.js caches fetch by default, and a cached
  // IN_PROGRESS would be re-served until the poll loop times out on a container
  // that finished 25 seconds ago.
  const body = await call(url.toString(), { cache: 'no-store' }, 'status', opts.fetch)

  const statusCode = body.status_code
  if (
    statusCode !== 'IN_PROGRESS' &&
    statusCode !== 'FINISHED' &&
    statusCode !== 'ERROR' &&
    statusCode !== 'EXPIRED'
  ) {
    // Anything else (PUBLISHED, or a value Meta adds later) is surfaced rather
    // than guessed at. Treating an unknown as IN_PROGRESS would spin the poll
    // loop to its deadline; treating it as FINISHED could publish garbage.
    throw new IgError(`unrecognised container status_code ${JSON.stringify(statusCode)}`, {
      phase: 'status',
    })
  }

  return {
    statusCode,
    status: typeof body.status === 'string' ? body.status : undefined,
  }
}

export async function getContainerStatus(
  containerId: string,
  token: string,
  opts: IgOptions = {},
): Promise<ContainerStatus> {
  return (await getContainerState(containerId, token, opts)).statusCode
}

const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * Step 2. Polls until FINISHED, or throws.
 *
 * Only FINISHED may be published — publishing an IN_PROGRESS container fails,
 * and there is no way to hurry it along. The clock and sleep are injectable so
 * the deadline can be tested without a test that actually takes 45 seconds.
 */
export async function waitForContainer(
  containerId: string,
  token: string,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  const {
    timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    now = Date.now,
    sleep = realSleep,
  } = opts

  const started = now()
  const deadline = started + timeoutMs
  let polls = 0

  for (;;) {
    const state = await getContainerState(containerId, token, { fetch: opts.fetch })
    polls++

    if (state.statusCode === 'FINISHED') {
      return { status: 'FINISHED', polls, ms: now() - started }
    }

    if (state.statusCode === 'ERROR' || state.statusCode === 'EXPIRED') {
      // Per-item, not systemic: this video is broken (or this container sat
      // unpublished past Meta's 24h window), the next post may be perfectly fine.
      throw new IgError(
        `container ${containerId} is ${state.statusCode}${state.status ? ` — ${state.status}` : ''}`,
        { phase: 'wait', containerStatus: state.statusCode },
      )
    }

    // IN_PROGRESS. Give up now rather than sleeping past the deadline — an
    // overrun is what gets the whole function killed mid-publish.
    if (now() + intervalMs > deadline) {
      throw new IgError(
        `container ${containerId} still IN_PROGRESS after ${now() - started}ms and ${polls} polls`,
        { phase: 'wait', containerStatus: 'IN_PROGRESS' },
      )
    }
    await sleep(intervalMs)
  }
}

// -------------------------------------------------------------- step 3: publish

/**
 * Step 3. The irreversible one — after this the post is live and can only be
 * deleted, so only ever call it on a FINISHED container.
 */
export async function publishContainer(
  igUserId: string,
  token: string,
  containerId: string,
  opts: IgOptions = {},
): Promise<{ id: string }> {
  requireString(igUserId, 'igUserId', 'validate')
  requireString(token, 'token', 'validate')
  requireString(containerId, 'containerId', 'validate')

  const body = await call(
    `${API}/${encodeURIComponent(igUserId)}/media_publish`,
    form({ creation_id: containerId, access_token: token }),
    'publish',
    opts.fetch,
  )
  const id = idOf(body)
  if (!id) {
    // Ambiguous: the post may or may not be live. Say so rather than reporting
    // success with an empty mediaId, which would read as "posted" in the UI.
    throw new IgError('publish returned no media id', { phase: 'publish' })
  }
  return { id }
}

// ----------------------------------------------------------------- the daily cap

export interface PublishingQuota {
  /** Posts published through the API inside the current window. */
  used: number
  /** The cap. Meta reports 100; PUBLISH_LIMIT_PER_24H if it does not say. */
  total: number
  /** Length of the rolling window in seconds. Meta reports 86400. */
  durationSeconds: number
}

/**
 * Reads the account's own publishing cap.
 *
 *   GET /{ig-user-id}/content_publishing_limit?fields=quota_usage,config
 *   {"data":[{"quota_usage":0,"config":{"quota_total":100,"quota_duration":86400}}]}
 *
 * Worth one call before a run: without it, hitting the cap surfaces as an
 * ordinary per-item error whose code is NOT in SYSTEMIC_ERROR_CODES, so a run
 * that runs out of quota at post 50 will attempt the other 50 and fail every
 * one of them the same way. Asking first is the cheap way to know.
 */
export async function getPublishingQuota(
  igUserId: string,
  token: string,
  opts: IgOptions = {},
): Promise<PublishingQuota> {
  requireString(igUserId, 'igUserId', 'validate')
  requireString(token, 'token', 'validate')

  const url = new URL(`${API}/${encodeURIComponent(igUserId)}/content_publishing_limit`)
  url.searchParams.set('fields', 'quota_usage,config')
  url.searchParams.set('access_token', token)

  // no-store for the same reason as the status poll: a cached quota is a wrong
  // quota within seconds of publishing anything.
  const body = await call(url.toString(), { cache: 'no-store' }, 'quota', opts.fetch)

  interface QuotaRow {
    quota_usage?: number
    config?: { quota_total?: number; quota_duration?: number }
  }
  // An edge collection. `data` can come back as `[]` — reading `data[0].config`
  // straight off that throws, and a crash here would block a run that is
  // otherwise perfectly able to post.
  const rows = Array.isArray(body.data) ? (body.data as QuotaRow[]) : []
  const row: QuotaRow = rows[0] ?? {}

  return {
    // Unknown usage counts as zero, i.e. permissive. The publish call itself
    // still refuses once the cap is hit, so the worst case is one wasted call —
    // whereas assuming "full" on a renamed field would silently freeze posting.
    used: numeric(row.quota_usage) ?? 0,
    total: numeric(row.config?.quota_total) ?? PUBLISH_LIMIT_PER_24H,
    durationSeconds: numeric(row.config?.quota_duration) ?? PUBLISH_LIMIT_WINDOW_SECONDS,
  }
}

/** Room for at least one more post. */
export function hasQuota(quota: PublishingQuota): boolean {
  return quota.used < quota.total
}

// ------------------------------------------------------------- reading back

export interface MediaStat {
  id: string
  /**
   * THE READ SHAPE AND THE WRITE SHAPE DISAGREE. You publish `media_type=REELS`
   * and read it back as `VIDEO`. Meta's read values are VIDEO / IMAGE /
   * CAROUSEL_ALBUM — a reel is a VIDEO here and there is no REELS to match on.
   * Deliberately a plain string, not the MediaType union, because typing it as
   * that union would be a lie the compiler would then help you believe.
   */
  mediaType: string
  caption: string
  likes: number
  comments: number
  /** ISO 8601, as Meta sends it. Not parsed — display and sorting both work. */
  timestamp: string
  permalink: string
  /** Reads REELS/STORY/FEED — the only field that distinguishes a reel. */
  productType: string
  /** thumbnail_url for video, media_url for images; null if Meta gave neither. */
  thumbnailUrl: string | null
}

/**
 * Recent posts with their like/comment counts.
 *
 *   GET /{ig-user-id}/media?fields=id,media_type,caption,like_count,...&limit=N
 *   {"data":[{"media_type":"VIDEO","like_count":50,"comments_count":27,...}]}
 *
 * One page only. Paging exists (`paging.next`) but a stats panel wants the
 * newest handful, and an unbounded walk is how a cron job runs out of time.
 */
export async function getRecentMedia(
  igUserId: string,
  token: string,
  args: { limit?: number } = {},
  opts: IgOptions = {},
): Promise<MediaStat[]> {
  requireString(igUserId, 'igUserId', 'validate')
  requireString(token, 'token', 'validate')

  const limit = args.limit ?? 10
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    // Rejected rather than clamped: silently returning 100 rows to a caller who
    // asked for 500 is the kind of thing nobody notices until the numbers are wrong.
    throw new IgError(`limit must be a whole number between 1 and 100, got ${limit}`, {
      phase: 'validate',
    })
  }

  const url = new URL(`${API}/${encodeURIComponent(igUserId)}/media`)
  // media_product_type is the only field that says REELS on the read side;
  // media_type says VIDEO. thumbnail_url exists for video, media_url for
  // images, so a row needs both to always have something to show.
  url.searchParams.set(
    'fields',
    'id,media_type,media_product_type,caption,like_count,comments_count,timestamp,permalink,thumbnail_url,media_url',
  )
  url.searchParams.set('limit', String(limit))
  url.searchParams.set('access_token', token)

  const body = await call(url.toString(), { cache: 'no-store' }, 'media', opts.fetch)

  interface MediaRow {
    id?: string
    media_type?: string
    caption?: string
    like_count?: number
    comments_count?: number
    timestamp?: string
    permalink?: string
    media_product_type?: string
    thumbnail_url?: string
    media_url?: string
  }
  const rows = Array.isArray(body.data) ? (body.data as MediaRow[]) : []

  return rows.map(row => ({
    id: typeof row.id === 'string' ? row.id : '',
    mediaType: typeof row.media_type === 'string' ? row.media_type : '',
    // media_type says VIDEO for a reel; media_product_type is the only
    // field that actually says REELS. Keep both, do not reconcile.
    productType: typeof row.media_product_type === 'string' ? row.media_product_type : '',
    // Video rows carry thumbnail_url, image rows carry media_url.
    thumbnailUrl: row.thumbnail_url ?? row.media_url ?? null,
    // A post with no caption simply omits the field, as does a post whose owner
    // hid its like count — every one of these defaults covers a real response.
    caption: typeof row.caption === 'string' ? row.caption : '',
    likes: numeric(row.like_count) ?? 0,
    comments: numeric(row.comments_count) ?? 0,
    timestamp: typeof row.timestamp === 'string' ? row.timestamp : '',
    permalink: typeof row.permalink === 'string' ? row.permalink : '',
  }))
}

export interface AccountInsights {
  reach: number
  followerCount: number
  profileViews: number
}

/**
 * Yesterday's account numbers.
 *
 *   GET /{ig-user-id}/insights?metric=reach,follower_count,profile_views&period=day
 *   {"data":[{"name":"reach","values":[{"value":1679}]},
 *            {"name":"follower_count","values":[{"value":0}]}]}
 *
 * Note the two traps in that response, both seen in a real probe:
 *   - the number is buried at data[i].values[0].value, not data[i].value
 *   - a metric you asked for may be MISSING ENTIRELY. `profile_views` did not
 *     come back at all. Anything absent reads as 0 rather than throwing: a
 *     stats panel that 500s because Meta withheld one number is worse than a
 *     stats panel showing a zero.
 */
export async function getAccountInsights(
  igUserId: string,
  token: string,
  opts: IgOptions = {},
): Promise<AccountInsights> {
  requireString(igUserId, 'igUserId', 'validate')
  requireString(token, 'token', 'validate')

  const url = new URL(`${API}/${encodeURIComponent(igUserId)}/insights`)
  url.searchParams.set('metric', 'reach,follower_count,profile_views')
  url.searchParams.set('period', 'day')
  url.searchParams.set('access_token', token)

  const body = await call(url.toString(), { cache: 'no-store' }, 'insights', opts.fetch)

  interface InsightRow {
    name?: string
    values?: Array<{ value?: number }>
  }
  const rows = Array.isArray(body.data) ? (body.data as InsightRow[]) : []

  const valueOf = (name: string): number => {
    const row = rows.find(r => r?.name === name)
    return numeric(row?.values?.[0]?.value) ?? 0
  }

  return {
    reach: valueOf('reach'),
    followerCount: valueOf('follower_count'),
    profileViews: valueOf('profile_views'),
  }
}

/* ---------------------------------------------------------------- insights */

/** Per-post numbers. Every field is optional: Instagram omits metrics that do
 *  not apply to a media type rather than returning zero. */
export interface MediaInsights {
  reach: number | null
  likes: number | null
  comments: number | null
  saved: number | null
  shares: number | null
  totalInteractions: number | null
  views: number | null
}

/** The metrics confirmed to work on a real reel. Probed response:
 *  reach 1882, likes 50, comments 27, saved 24, shares 17,
 *  total_interactions 120, views 2316. */
const MEDIA_METRICS = 'reach,likes,comments,saved,shares,total_interactions,views'

/**
 * Per-post insights. Costs one call per media, which is why callers fetch a
 * handful in parallel rather than the whole account.
 *
 * Stories and older media support fewer metrics and Meta answers with an error
 * rather than partial data, so callers should treat a rejection as "no numbers
 * for this one" and keep the rest of the panel alive.
 */
export async function getMediaInsights(
  mediaId: string,
  token: string,
  opts: IgOptions = {},
): Promise<MediaInsights> {
  requireString(mediaId, 'mediaId', 'validate')
  requireString(token, 'token', 'validate')

  const url = new URL(`${API}/${encodeURIComponent(mediaId)}/insights`)
  url.searchParams.set('metric', MEDIA_METRICS)
  url.searchParams.set('access_token', token)

  const body = await call(url.toString(), { cache: 'no-store' }, 'insights', opts.fetch)

  // Shape is data[].name + data[].values[0].value — the same nesting the
  // account-level endpoint uses.
  const rows = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : []
  const read = (name: string): number | null => {
    const row = rows.find(r => r?.name === name)
    if (!row) return null
    const values = row.values
    if (!Array.isArray(values) || !values.length) return null
    const v = (values[0] as Record<string, unknown>)?.value
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }

  return {
    reach: read('reach'),
    likes: read('likes'),
    comments: read('comments'),
    saved: read('saved'),
    shares: read('shares'),
    totalInteractions: read('total_interactions'),
    views: read('views'),
  }
}
