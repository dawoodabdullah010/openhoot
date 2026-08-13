'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MediaType, ScheduledPost } from '@/lib/types'
import { CAPTION_MAX_BYTES } from '@/lib/types'
import type { Report, PostRow } from '@/lib/insights'
import {
  isNum, fmtCount, fmtPercent, fmtMultiple, fmtRatio, fmtSignedPercent,
} from '@/lib/insights'
import dynamic from 'next/dynamic'

/** Loaded on demand: it pulls in ffmpeg.wasm, which must never land in the
 *  main bundle. */
const VideoEditor = dynamic(() => import('./components/VideoEditor'), { ssr: false })

/* ============================================================================
   Icons — traced, never freehand.
   Every path below is copied verbatim out of lucide-react v0.469.0 on disk
   (node_modules/lucide-react/dist/esm/icons/*.js). Lucide's grammar is
   viewBox 24 / stroke-width 2 / round caps, so that grammar is set once here
   and never varied per icon. Size follows ROLE: 13-14px inline, 16px in
   controls, 20px in the empty-state tile.
   ========================================================================== */

type IconProps = { size?: number; className?: string }

function Svg({
  size = 14,
  className,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

const ImageIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
  </Svg>
)

const FilmIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect width="18" height="18" x="3" y="3" rx="2" />
    <path d="M7 3v18" />
    <path d="M3 7.5h4" />
    <path d="M3 12h18" />
    <path d="M3 16.5h4" />
    <path d="M17 3v18" />
    <path d="M17 7.5h4" />
    <path d="M17 16.5h4" />
  </Svg>
)

const ImagePlusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M16 5h6" />
    <path d="M19 2v6" />
    <path d="M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5" />
    <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    <circle cx="9" cy="9" r="2" />
  </Svg>
)

const ClockIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="10" />
    <polyline points="12 6 12 12 16 14" />
  </Svg>
)

const CalendarClockIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5" />
    <path d="M16 2v4" />
    <path d="M8 2v4" />
    <path d="M3 10h5" />
    <path d="M17.5 17.5 16 16.3V14" />
    <circle cx="16" cy="16" r="6" />
  </Svg>
)

const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20 6 9 17l-5-5" />
  </Svg>
)

const AlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </Svg>
)

const LoaderIcon = (p: IconProps) => (
  <Svg {...p} className={['spin', p.className].filter(Boolean).join(' ')}>
    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
  </Svg>
)

const ArrowUpRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7 7h10v10" />
    <path d="M7 17 17 7" />
  </Svg>
)

const XIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </Svg>
)

/* ============================================================================
   Time. All of it local to the person looking at the screen — a scheduler that
   shows UTC is a scheduler you have to do arithmetic against.
   ========================================================================== */

const pad = (n: number) => String(n).padStart(2, '0')

const dateValue = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

const timeValue = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** "2026-08-14" + "18:30" -> local epoch ms. Built field by field so no
 *  string-parsing rule can quietly reinterpret it as UTC. */
function toEpoch(date: string, time: string): number {
  const [y, m, d] = date.split('-').map(Number)
  const [hh, mm] = time.split(':').map(Number)
  if ([y, m, d, hh, mm].some(n => !Number.isFinite(n))) return NaN
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime()
}

/** Next clean 5-minute mark at least 15 minutes out — far enough that a tick
 *  cannot swallow it while you are still typing. */
function defaultSlot(now: number): Date {
  const d = new Date(now + 15 * 60_000)
  d.setSeconds(0, 0)
  d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5)
  return d
}

const dayFmt = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
})
const clockFmt = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
})
const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

function absolute(ms: number): string {
  const d = new Date(ms)
  return `${dayFmt.format(d)} · ${clockFmt.format(d)}`
}

function relative(target: number, now: number): string {
  const diff = target - now
  const abs = Math.abs(diff)
  const min = 60_000
  if (abs < 45 * 1000) return diff >= 0 ? 'in a moment' : 'just now'
  if (abs < 60 * min) return relFmt.format(Math.round(diff / min), 'minute')
  if (abs < 22 * 60 * min) return relFmt.format(Math.round(diff / (60 * min)), 'hour')
  if (abs < 6 * 24 * 60 * min)
    return relFmt.format(Math.round(diff / (24 * 60 * min)), 'day')
  return relFmt.format(Math.round(diff / (7 * 24 * 60 * min)), 'week')
}

function fileNameFrom(url: string): string {
  try {
    const last = new URL(url).pathname.split('/').pop() ?? ''
    return decodeURIComponent(last) || url
  } catch {
    return url
  }
}

/**
 * media_publish hands back a numeric media id, not a permalink, and
 * instagram.com/p/<numeric id> is a 404 — so the id has to be converted to the
 * shortcode Instagram actually routes on. A shortcode is the id written in
 * base 64 against Instagram's own alphabet.
 *
 * VERIFIED, not remembered: id 908540701891980503 -> "ybyPRoQWzX", the test
 * vector in gist.github.com/sclark39/9daf13eea9c0b381667b61e3d2e7bc11, checked
 * against this implementation before it shipped. Returns null rather than a
 * plausible-looking dead link if the id is not a number.
 */
const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function permalinkFor(mediaId: string): string | null {
  try {
    let n = BigInt(mediaId.split('_')[0])
    if (n <= 0n) return null
    let code = ''
    while (n > 0n) {
      code = IG_ALPHABET[Number(n % 64n)] + code
      n /= 64n
    }
    return `https://www.instagram.com/p/${code}/`
  } catch {
    return null
  }
}

/** m:ss.d — a video timecode, which survives the uppercase meta styling that
 *  would otherwise turn "4.2s" (seconds) into "4.2S" (siemens). */
function timecode(ms: number): string {
  const total = Math.max(0, ms) / 1000
  const m = Math.floor(total / 60)
  const sec = total - m * 60
  return `${m}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/* ============================================================================
   Page
   ========================================================================== */

type Filter = 'all' | 'upcoming' | 'posted' | 'failed'
type Phase = 'idle' | 'uploading' | 'scheduling'
type CoverMode = 'auto' | 'frame' | 'upload'

/** Mirrors the payload from app/api/stats/route.ts. null means "not reported",
 *  which is not the same as zero — see the note in that file. */
interface StatsPayload {
  ok: true
  insights: {
    reach: number | null
    followers: number | null
    profileViews: number | null
    impressions: number | null
  }
  media: Array<{
    id: string
    kind: string
    caption: string | null
    permalink: string | null
    thumbnailUrl: string | null
    timestamp: string | null
    likes: number | null
    comments: number | null
  }>
  notes: string[]
}

/** What each format calls itself, what it accepts, and how it behaves. */
const FORMATS: Array<{
  id: MediaType
  label: string
  accept: string
  hint: string
  /** Instagram takes no caption on a story, so the field is removed, not ignored. */
  caption: boolean
}> = [
  { id: 'REELS', label: 'Reel', accept: 'video/mp4,video/quicktime', hint: 'MP4 or MOV', caption: true },
  { id: 'IMAGE', label: 'Photo', accept: 'image/jpeg,image/png', hint: 'JPEG or PNG', caption: true },
  {
    id: 'STORIES',
    label: 'Story',
    accept: 'video/mp4,video/quicktime,image/jpeg,image/png',
    hint: 'MP4, MOV or JPEG',
    caption: false,
  },
]

/** A metric that was never reported is "—". Zero is a real number and stays 0. */
function metric(value: number | null): string {
  return value === null ? '—' : value.toLocaleString()
}

const UPCOMING: ScheduledPost['status'][] = ['queued', 'publishing']

export default function Page() {
  // posts: null = first load has not answered yet. Distinguishing that from an
  // empty queue is the difference between a skeleton and the explainer.
  const [posts, setPosts] = useState<ScheduledPost[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')

  const [format, setFormat] = useState<MediaType>('REELS')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [caption, setCaption] = useState('')

  // Reel cover. 'auto' means we send neither field and Instagram picks; the
  // other two are mutually exclusive, which the API also enforces.
  const [coverMode, setCoverMode] = useState<CoverMode>('auto')
  const [thumbSeconds, setThumbSeconds] = useState(0)
  const [videoDuration, setVideoDuration] = useState(0)
  const [coverFile, setCoverFile] = useState<File | null>(null)
  /** A file that has already been through the cropper, so the editor does
   *  not reappear over its own output. */
  const [cropped, setCropped] = useState(false)
  const [ticking, setTicking] = useState(false)
  const [tickMsg, setTickMsg] = useState<string | null>(null)
  const [coverPreview, setCoverPreview] = useState<string | null>(null)

  const [report, setReport] = useState<Report | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [formError, setFormError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [badThumbs, setBadThumbs] = useState<Record<string, true>>({})

  // Everything clock-dependent renders only once this is non-zero, so the
  // server-rendered HTML and the first client render cannot disagree.
  const [now, setNow] = useState(0)

  const fileInput = useRef<HTMLInputElement>(null)
  const coverInput = useRef<HTMLInputElement>(null)
  const captionRef = useRef<HTMLTextAreaElement>(null)
  const previewVideo = useRef<HTMLVideoElement>(null)
  const dragDepth = useRef(0)

  /* ---------------------------------------------------------------- load -- */

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/posts', { cache: 'no-store' })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      setPosts(data.posts as ScheduledPost[])
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
      setPosts(current => current ?? [])
    }
  }, [])

  useEffect(() => {
    const start = Date.now()
    setNow(start)
    const slot = defaultSlot(start)
    setDate(dateValue(slot))
    setTime(timeValue(slot))
    void load()
  }, [load])

  // Statuses change on a worker we do not control, so the page keeps asking —
  // but only while someone is looking at it. A backgrounded tab polling every
  // 15s is just noise on someone's network.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null

    const start = () => {
      if (timer) return
      timer = setInterval(() => {
        setNow(Date.now())
        void load()
      }, 15_000)
    }
    const stop = () => {
      if (!timer) return
      clearInterval(timer)
      timer = null
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setNow(Date.now())
        void load()
        start()
      } else stop()
    }

    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [load])

  // Relative times drift if only the poll refreshes them.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [preview])

  useEffect(() => {
    return () => {
      if (coverPreview) URL.revokeObjectURL(coverPreview)
    }
  }, [coverPreview])

  // Account numbers are asked for once. Reach and follower counts do not move
  // on a 15-second cadence, and every call spends someone's rate limit.
  useEffect(() => {
    let alive = true
    fetch('/api/stats', { cache: 'no-store' })
      .then(async res => {
        const data = await res.json()
        if (!alive) return
        if (!res.ok || !data.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
        setReport((data as { report: Report }).report)
        // Clear a previous failure, otherwise the note outranks the numbers
        // forever once anything has gone wrong once.
        setStatsError(null)
      })
      .catch(err => {
        if (alive) setStatsError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [])

  /* ---------------------------------------------------------------- form -- */

  // Instagram's limit is 2200 BYTES of UTF-8. A character counter is wrong:
  // one emoji is a single character and four bytes, so a "2,199 character"
  // caption can be rejected. Mirrors captionBytes() in lib/queue.ts.
  const bytes = useMemo(() => new TextEncoder().encode(caption).length, [caption])
  const overLimit = bytes > CAPTION_MAX_BYTES
  const bytePct = Math.min(1, bytes / CAPTION_MAX_BYTES)

  const scheduledFor = date && time ? toEpoch(date, time) : NaN
  const whenIsPast = Number.isFinite(scheduledFor) && now > 0 && scheduledFor <= now

  const spec = FORMATS.find(f => f.id === format) ?? FORMATS[0]
  const wantsCaption = spec.caption
  const isVideoFile = !!file && file.type.startsWith('video/')
  const canHaveCover = format === 'REELS' && isVideoFile

  const busy = phase !== 'idle'
  const canSubmit =
    !busy &&
    !!file &&
    (!wantsCaption || (caption.trim().length > 0 && !overLimit)) &&
    !whenIsPast &&
    !!date &&
    !!time &&
    !(canHaveCover && coverMode === 'upload' && !coverFile)

  const acceptFile = useCallback((next: File | null) => {
    setFormError(null)
    setPreview(prev => {
      if (prev) URL.revokeObjectURL(prev)
      return next ? URL.createObjectURL(next) : null
    })
    setFile(next)
    setCropped(false)
    setVideoDuration(0)
    setThumbSeconds(0)
  }, [])

  const acceptCover = useCallback((next: File | null) => {
    setFormError(null)
    setCoverPreview(prev => {
      if (prev) URL.revokeObjectURL(prev)
      return next ? URL.createObjectURL(next) : null
    })
    setCoverFile(next)
  }, [])

  /** Switching format invalidates the file (a reel cannot be a JPEG) and any
   *  cover, so both are cleared rather than left to fail at publish time. */
  const chooseFormat = useCallback(
    (next: MediaType) => {
      if (next === format) return
      setFormat(next)
      setFormError(null)
      acceptFile(null)
      acceptCover(null)
      setCoverMode('auto')
    },
    [format, acceptFile, acceptCover],
  )

  // Seeking the local preview means the scrubber shows the actual frame that
  // will become the cover, not an abstract number of seconds.
  useEffect(() => {
    const v = previewVideo.current
    if (!v || coverMode !== 'frame') return
    if (Number.isFinite(thumbSeconds)) {
      try {
        v.currentTime = thumbSeconds
      } catch {
        /* seeking before metadata is ready is not an error worth showing */
      }
    }
  }, [thumbSeconds, coverMode])

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    const dropped = e.dataTransfer.files?.[0]
    if (dropped) acceptFile(dropped)
  }

  const growCaption = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`
  }

  async function upload(f: File, forFormat: string): Promise<string> {
    // Straight from the browser to Blob storage. Sending the file through
    // /api/upload worked locally and returned 413 in production for anything
    // over Vercel's 4.5MB serverless body limit, so nothing was ever queued.
    // /api/upload now only issues a short-lived token.
    const { upload: blobUpload } = await import('@vercel/blob/client')
    const safeName = f.name.replace(/[^a-zA-Z0-9._-]/g, '-')
    const result = await blobUpload(
      `hoot/${forFormat}/${Date.now()}-${safeName}`,
      f,
      { access: 'public', handleUploadUrl: '/api/upload' },
    )
    return result.url
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!file) return setFormError(`Pick a ${spec.label.toLowerCase()} file first.`)
    if (wantsCaption && !caption.trim()) return setFormError('Instagram requires a caption.')
    if (wantsCaption && overLimit)
      return setFormError(
        `Caption is ${bytes.toLocaleString()} bytes; the limit is ${CAPTION_MAX_BYTES.toLocaleString()}.`,
      )
    if (canHaveCover && coverMode === 'upload' && !coverFile)
      return setFormError('Choose a cover image, or switch the cover back to automatic.')
    if (!Number.isFinite(scheduledFor)) return setFormError('Pick a date and a time.')
    if (scheduledFor <= Date.now())
      return setFormError('That time has already passed. Pick one in the future.')

    setFormError(null)
    try {
      setPhase('uploading')
      const mediaUrl = await upload(file, format)

      // A cover image is a second upload, and it has to finish before the post
      // is queued — a post referencing a URL that does not exist yet is a
      // publish failure hours later.
      let coverUrl: string | undefined
      if (canHaveCover && coverMode === 'upload' && coverFile) {
        coverUrl = await upload(coverFile, 'COVER')
      }

      setPhase('scheduling')
      const res = await fetch('/api/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mediaUrl,
          mediaType: format,
          // A story carries no caption at all, rather than an empty one that
          // looks like something was lost.
          caption: wantsCaption ? caption : '',
          scheduledFor,
          ...(canHaveCover && coverMode === 'frame'
            ? { thumbOffset: Math.round(thumbSeconds * 1000) }
            : {}),
          ...(coverUrl ? { coverUrl } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(data.error ?? `Could not queue (HTTP ${res.status})`)

      acceptFile(null)
      acceptCover(null)
      setCoverMode('auto')
      setCaption('')
      if (captionRef.current) captionRef.current.style.height = 'auto'
      const slot = defaultSlot(Date.now())
      setDate(dateValue(slot))
      setTime(timeValue(slot))
      setNow(Date.now())
      await load()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setPhase('idle')
    }
  }

  /* --------------------------------------------------------------- queue -- */

  const all = posts ?? []
  const counts = {
    all: all.length,
    upcoming: all.filter(p => UPCOMING.includes(p.status)).length,
    posted: all.filter(p => p.status === 'posted').length,
    failed: all.filter(p => p.status === 'failed').length,
  }

  // Newest first: most recently added sits at the top, where you look after
  // adding one.
  const visible = [...all]
    .filter(p =>
      filter === 'all'
        ? true
        : filter === 'upcoming'
          ? UPCOMING.includes(p.status)
          : p.status === filter,
    )
    .sort((a, b) => b.createdAt - a.createdAt)

  const nextUp = all
    .filter(p => UPCOMING.includes(p.status))
    .sort((a, b) => a.scheduledFor - b.scheduledFor)[0]

  // Deliberately NOT resolving or displaying the IANA timezone. Every time on
  // this page is already rendered in the browser's local zone by Intl, which is
  // the behaviour we want; naming the zone would print the operator's location
  // on screen for no functional gain.

  /* --------------------------------------------------------------- render -- */

  return (
    <div className="shell">
      <header className="masthead">
        <div className="brand">
          <span className="wordmark">Hoot</span>
          <span className="mono badge">self-hosted</span>
        </div>
        <div className="mono masthead-meta">
          <span className="hide-sm">a worker polls every 60s</span>
          <span className="dot-sep hide-sm">/</span>
          {/* The counts already live on the filter chips; repeating them here
              would be chrome. What is not on screen anywhere else is when the
              next thing actually goes out. */}
          <span>
            {/* "next post 2 minutes ago" is nonsense. Once the earliest post
                is past its time it is not upcoming — it is waiting on the
                worker, and saying so is the honest read. */}
            {now === 0
              ? '\u00a0'
              : !nextUp
                ? 'nothing queued'
                : nextUp.scheduledFor <= now
                  ? 'next post due now'
                  : `next post ${relative(nextUp.scheduledFor, now)}`}
          </span>
        </div>
      </header>


      <div className="main">
        <div className="col-compose">
      <section className="hero">
        <h1>Your posting queue, on a server you own.</h1>
        <p>
          Hootsuite charges $99 a month for this. The same plan was $5.99 in 2022 and the free
          tier is gone. Hoot is the part people actually use: pick a file, write the caption,
          choose a time. A worker wakes every 60 seconds and publishes whatever is due.
        </p>
      </section>
      {/* ------------------------------------------------------- composer -- */}
      <form className="card" onSubmit={submit} noValidate>
        <div className="card-head">
          <span className="card-title">New post</span>
          <div className="segmented" role="group" aria-label="Post format">
            {FORMATS.map(f => (
              <button
                key={f.id}
                type="button"
                className="seg"
                aria-pressed={format === f.id}
                onClick={() => chooseFormat(f.id)}
                disabled={busy}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="card-body">
          {/* media ------------------------------------------------------- */}
          <div className="field">
            <div className="field-head">
              <label className="field-label" htmlFor="file">
                Media
              </label>
              <span className="field-hint">{spec.hint} · goes public</span>
            </div>

            <input
              ref={fileInput}
              id="file"
              type="file"
              className="sr"
              accept={spec.accept}
              onChange={e => acceptFile(e.target.files?.[0] ?? null)}
            />

            {!file ? (
              <button
                type="button"
                className="drop"
                data-over={dragging}
                onClick={() => fileInput.current?.click()}
                onDragEnter={e => {
                  e.preventDefault()
                  dragDepth.current += 1
                  setDragging(true)
                }}
                onDragOver={e => e.preventDefault()}
                onDragLeave={e => {
                  e.preventDefault()
                  dragDepth.current -= 1
                  if (dragDepth.current <= 0) setDragging(false)
                }}
                onDrop={onDrop}
              >
                <span className="drop-glyph">
                  <ImagePlusIcon size={17} />
                </span>
                <span className="drop-copy">
                  <strong>
                    {dragging ? 'Drop it here' : `Choose a ${spec.label.toLowerCase()}`}
                  </strong>
                  <span>
                    {format === 'STORIES'
                      ? 'A video or a photo — it disappears after 24 hours'
                      : format === 'REELS'
                        ? 'A video file, published to your reels and your grid'
                        : 'A JPEG, published to your grid'}
                  </span>
                </span>
              </button>
            ) : (
              <div className="media">
                {preview &&
                  (isVideoFile ? (
                    <video
                      ref={previewVideo}
                      className="thumb"
                      src={`${preview}#t=0.1`}
                      muted
                      playsInline
                      preload="metadata"
                      onLoadedMetadata={e => {
                        const d = e.currentTarget.duration
                        if (Number.isFinite(d)) setVideoDuration(d)
                      }}
                    />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="thumb" src={preview} alt="" />
                  ))}
                <span className="media-body">
                  <span className="media-name">{file.name}</span>
                  <span className="mono media-meta">
                    <span>{humanBytes(file.size)}</span>
                    <span className="dot-sep">/</span>
                    <span>{spec.label.toLowerCase()}</span>
                    {phase === 'uploading' && (
                      <>
                        <span className="dot-sep">/</span>
                        <span>uploading</span>
                      </>
                    )}
                  </span>
                  {phase === 'uploading' && <span className="progress" />}
                </span>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => acceptFile(null)}
                  disabled={busy}
                  aria-label="Remove this file"
                >
                  <XIcon size={15} />
                </button>
              </div>
            )}

            {/* Instagram's API has no crop parameter — their own app crops on the
                phone before uploading, so we do the same here, in the browser,
                before the file ever reaches the blob store. */}
            {file && isVideoFile && !cropped && (
              <VideoEditor
                file={file}
                onDone={next => {
                  setCropped(true)
                  setPreview(prev => {
                    if (prev) URL.revokeObjectURL(prev)
                    return URL.createObjectURL(next.file)
                  })
                  setFile(next.file)
                }}
              />
            )}
          </div>

          {/* cover ------------------------------------------------------- */}
          {/* The cover is what shows in the profile grid, so a reel without one
              is a reel you have not really finished. Two ways, and only ever
              one at a time: freeze a frame, or supply an image. */}
          {canHaveCover && (
            <div className="field">
              <div className="field-head">
                <span className="field-label">Cover</span>
                <span className="field-hint">What shows in your profile grid</span>
              </div>

              <div className="segmented segmented-wide" role="group" aria-label="Reel cover">
                {(
                  [
                    ['auto', 'Automatic'],
                    ['frame', 'Pick a frame'],
                    ['upload', 'Upload an image'],
                  ] as [CoverMode, string][]
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className="seg"
                    aria-pressed={coverMode === mode}
                    onClick={() => {
                      setCoverMode(mode)
                      if (mode !== 'upload') acceptCover(null)
                    }}
                    disabled={busy}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {coverMode === 'frame' && (
                <div className="scrub">
                  <input
                    type="range"
                    className="scrub-range"
                    min={0}
                    max={Math.max(videoDuration || 0, 0.1)}
                    step={0.1}
                    value={Math.min(thumbSeconds, videoDuration || 0)}
                    onChange={e => setThumbSeconds(Number(e.target.value))}
                    aria-label="Cover frame position in seconds"
                  />
                  <span className="mono scrub-read">
                    {timecode(thumbSeconds * 1000)}
                    {videoDuration > 0 && ` / ${timecode(videoDuration * 1000)}`}
                  </span>
                </div>
              )}

              {coverMode === 'upload' && (
                <>
                  <input
                    ref={coverInput}
                    id="cover"
                    type="file"
                    className="sr"
                    accept="image/jpeg"
                    onChange={e => acceptCover(e.target.files?.[0] ?? null)}
                  />
                  {!coverFile ? (
                    <button
                      type="button"
                      className="drop drop-compact"
                      onClick={() => coverInput.current?.click()}
                    >
                      <span className="drop-glyph">
                        <ImageIcon size={15} />
                      </span>
                      <span className="drop-copy">
                        <strong>Choose a cover image</strong>
                        <span>JPEG, same aspect as the reel</span>
                      </span>
                    </button>
                  ) : (
                    <div className="media">
                      {coverPreview && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img className="thumb" src={coverPreview} alt="" />
                      )}
                      <span className="media-body">
                        <span className="media-name">{coverFile.name}</span>
                        <span className="mono media-meta">
                          <span>{humanBytes(coverFile.size)}</span>
                          <span className="dot-sep">/</span>
                          <span>cover</span>
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn-icon"
                        onClick={() => acceptCover(null)}
                        disabled={busy}
                        aria-label="Remove this cover image"
                      >
                        <XIcon size={15} />
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* caption ----------------------------------------------------- */}
          {/* Instagram accepts no caption on a story. The field is removed
              rather than disabled or silently dropped, so nobody writes one
              and wonders where it went. */}
          {wantsCaption && (
            <div className="field">
              <div className="field-head">
                <label className="field-label" htmlFor="caption">
                  Caption
                </label>
                <span className="field-hint">Hashtags and @mentions count too</span>
              </div>
  
              <textarea
                id="caption"
                ref={captionRef}
                className="textarea"
                data-over={overLimit}
                value={caption}
                placeholder="What is this post about?"
                onChange={e => {
                  setCaption(e.target.value)
                  growCaption(e.target)
                }}
              />
  
              <div className="counter">
                <span className="counter-track">
                  <span
                    className="counter-fill"
                    data-over={overLimit}
                    data-tight={!overLimit && bytePct > 0.85}
                    style={{ transform: `scaleX(${bytePct})`, width: '100%' }}
                  />
                </span>
                <span className="mono counter-read" data-over={overLimit} aria-live="polite">
                  {bytes.toLocaleString()} / {CAPTION_MAX_BYTES.toLocaleString()} bytes
                </span>
              </div>
            </div>
          )}

          {/* when -------------------------------------------------------- */}
          <div className="field">
            <div className="field-head">
              <label className="field-label" htmlFor="date">
                When
              </label>
              <span className="field-hint">
                {now > 0 && Number.isFinite(scheduledFor) ? (
                  whenIsPast ? (
                    <span style={{ color: 'var(--red)' }}>That time has already passed</span>
                  ) : (
                    <>
                      posts {relative(scheduledFor, now)} · {absolute(scheduledFor)}
                    </>
                  )
                ) : (
                  <>&nbsp;</>
                )}
              </span>
            </div>

            <div className="when">
              <input
                id="date"
                type="date"
                className="input"
                value={date}
                onChange={e => setDate(e.target.value)}
              />
              <input
                id="time"
                type="time"
                className="input"
                value={time}
                onChange={e => setTime(e.target.value)}
                aria-label="Time"
              />
            </div>
          </div>

          {formError && (
            <p className="form-error" role="alert">
              <AlertIcon size={14} />
              <span>{formError}</span>
            </p>
          )}
        </div>

        <div className="card-foot">
          <span className="mono">your media, your token, your queue</span>
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {busy ? (
              <>
                <LoaderIcon size={14} />
                {phase === 'uploading' ? 'Uploading…' : 'Queueing…'}
              </>
            ) : (
              'Schedule post'
            )}
          </button>
        </div>
      </form>

        {/* --------------------------------------------------------- account -- */}
        {/* A reading, not a dashboard. Every figure here is derived in
            lib/insights.ts, which is pure and tested — and which refuses to
            compute anything the sample cannot support. What it will not tell
            you is listed at the bottom, on purpose. */}
        {(report || statsError) && (
          <section className="card account">
            <div className="card-head">
              <span className="card-title">Account</span>
              <span className="mono field-label">read only</span>
            </div>

            {!report && statsError ? (
              <p className="account-note">{statsError}</p>
            ) : (
              report && <AccountReading report={report} />
            )}
          </section>
        )}
        </div>

        <div className="col-queue">
      {/* ---------------------------------------------------------- queue -- */}
      <div className="queue-head">
        <div className="filters" role="group" aria-label="Filter the queue">
          {(
            [
              ['all', 'All'],
              ['upcoming', 'Upcoming'],
              ['posted', 'Posted'],
              ['failed', 'Failed'],
            ] as [Filter, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="chip"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
              <span className="chip-count">{counts[key]}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="queue">
        {posts === null ? (
          <>
            {[0, 1].map(i => (
              <div className="skeleton-row" key={i}>
                <span className="sk sk-thumb" />
                <span className="sk-lines">
                  <span className="sk sk-line" style={{ width: '72%' }} />
                  <span className="sk sk-line" style={{ width: '38%' }} />
                </span>
              </div>
            ))}
          </>
        ) : loadError && all.length === 0 ? (
          <p className="load-error">
            <AlertIcon size={15} />
            <span>
              Could not read the queue: {loadError}
              <br />
              Check that <code>BLOB_READ_WRITE_TOKEN</code> is set, then reload.
            </span>
          </p>
        ) : visible.length === 0 ? (
          all.length === 0 ? (
            <div className="empty">
              <span className="empty-tile">
                <CalendarClockIcon size={19} />
              </span>
              <h3>Nothing scheduled yet.</h3>
              <p>
                Hoot does not upload to Instagram — nothing can. You hand Meta a public URL and
                it fetches the file from its own servers, which is why your media lands in your
                blob store first.
              </p>
              <ol>
                <li>
                  <b>Upload.</b> Your file goes to your own Vercel Blob store and gets a public
                  URL.
                </li>
                <li>
                  <b>Wait.</b> A worker asks this app every 60 seconds whether anything is due.
                </li>
                <li>
                  <b>Publish.</b> It creates a container, waits the ~28 seconds Meta takes to
                  process a video, then publishes it.
                </li>
              </ol>
            </div>
          ) : (
            <div className="empty">
              <span className="empty-tile">
                <ClockIcon size={19} />
              </span>
              <h3>Nothing {filter === 'upcoming' ? 'upcoming' : filter}.</h3>
              <p>
                {counts.all} post{counts.all === 1 ? '' : 's'} in the queue overall.
              </p>
              <p style={{ marginTop: 14 }}>
                <button type="button" className="btn btn-quiet" onClick={() => setFilter('all')}>
                  Show everything
                </button>
              </p>
            </div>
          )
        ) : (
          visible.map(post => (
            <Row
              key={post.id}
              post={post}
              now={now}
              thumbBroken={!!badThumbs[post.id]}
              onThumbError={() => setBadThumbs(m => ({ ...m, [post.id]: true }))}
            />
          ))
        )}
      </div>

        </div>
      </div>

      <footer className="colophon">
        <span>The queue is one JSON file in your own blob store.</span>
        <button
          type="button"
          className="tick-now"
          disabled={ticking}
          onClick={async () => {
            setTicking(true)
            try {
              const r = await fetch('/api/tick', { method: 'POST' })
              const j = await r.json()
              setTickMsg(
                j.ok
                  ? j.published
                    ? `published ${j.published}`
                    : j.checked
                      ? 'nothing due yet'
                      : 'queue is empty'
                  : j.error || 'tick failed',
              )
              await load()
            } catch {
              setTickMsg('tick failed')
            } finally {
              setTicking(false)
            }
          }}
        >
          {ticking ? 'running…' : 'run a tick now'}
        </button>
        {tickMsg && <span className="mono tick-msg">{tickMsg}</span>}
      </footer>
    </div>
  )
}

/* ============================================================================
   One queue row
   ========================================================================== */

const STATUS_WORD: Record<ScheduledPost['status'], string> = {
  queued: 'queued',
  publishing: 'publishing',
  posted: 'posted',
  failed: 'failed',
}

function Row({
  post,
  now,
  thumbBroken,
  onThumbError,
}: {
  post: ScheduledPost
  now: number
  thumbBroken: boolean
  onThumbError: () => void
}) {
  // Branch on the FILE, not the declared type: a story can be a video or a
  // photo, and rendering a .mov into an <img> fails silently to a
  // placeholder — which is exactly what happened to the posted story.
  const looksVideo = /\.(mp4|mov|m4v|webm)(\?|$)/i.test(post.mediaUrl)
  const isReel = post.mediaType === 'REELS' || looksVideo
  const when = post.status === 'posted' ? (post.postedAt ?? post.scheduledFor) : post.scheduledFor
  const permalink = post.mediaId ? permalinkFor(post.mediaId) : null
  const cover =
    post.coverUrl !== undefined
      ? 'custom cover'
      : post.thumbOffset !== undefined
        ? `cover @ ${timecode(post.thumbOffset)}`
        : null

  return (
    <article className="row">
      <span className="row-media" data-kind={post.mediaType}>
        {thumbBroken ? (
          <span className="glyph">{isReel ? <FilmIcon size={16} /> : <ImageIcon size={16} />}</span>
        ) : isReel ? (
          <video
            src={`${post.mediaUrl}#t=0.1`}
            muted
            playsInline
            preload="metadata"
            onError={onThumbError}
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={post.mediaUrl} alt="" loading="lazy" onError={onThumbError} />
        )}
        {isReel && !thumbBroken && (
          <span className="kind-badge">
            <FilmIcon size={9} />
          </span>
        )}
      </span>

      <div className="row-main">
        <p className="row-caption" data-empty={!post.caption.trim()}>
          {post.caption.trim() || 'No caption'}
        </p>
        <div className="mono row-meta">
          <span className="when-abs">{now > 0 ? absolute(when) : '\u00a0'}</span>
          <span className="dot-sep">/</span>
          <span className="row-file" title={post.mediaUrl}>
            {fileNameFrom(post.mediaUrl)}
          </span>
          {/* If someone picked a cover, the queue has to say so — otherwise
              there is no way to tell it was set until the post is live. */}
          {cover && (
            <>
              <span className="dot-sep">/</span>
              <span>{cover}</span>
            </>
          )}
          {post.status === 'posted' && permalink && (
            <>
              <span className="dot-sep">/</span>
              <a className="row-link" href={permalink} target="_blank" rel="noreferrer noopener">
                view on Instagram
                <ArrowUpRightIcon size={11} />
              </a>
            </>
          )}
        </div>
      </div>

      <div className="row-side">
        <span className="status" data-s={post.status}>
          {post.status === 'posted' ? (
            <CheckIcon size={11} />
          ) : post.status === 'failed' ? (
            <AlertIcon size={11} />
          ) : post.status === 'publishing' ? (
            <LoaderIcon size={11} />
          ) : (
            <ClockIcon size={11} />
          )}
          {STATUS_WORD[post.status]}
          {post.status === 'queued' && post.attempts > 0 && ` · try ${post.attempts + 1}`}
        </span>
        {now > 0 && <span className="mono row-when">{relative(when, now)}</span>}
      </div>

      {post.status === 'failed' && post.error && (
        <p className="row-err">
          <b>error</b>
          {post.error}
        </p>
      )}
    </article>
  )
}

/* ============================================================================
   The account reading
   ==========================================================================*/

function Big({ label, value, sub, tone }: {
  label: string; value: string; sub?: string; tone?: 'good' | 'warn'
}) {
  return (
    <div className="read-big" data-tone={tone}>
      <span className="mono read-label">{label}</span>
      <span className="read-value">{value}</span>
      {sub && <span className="read-sub">{sub}</span>}
    </div>
  )
}

function Small({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="read-small">
      <span className="mono read-label">{label}</span>
      <span className="read-small-value">{value}</span>
      {sub && <span className="read-sub">{sub}</span>}
    </div>
  )
}

function AccountReading({ report }: { report: Report }) {
  const { account, aggregate, posts, spreads, benchmark, trend, confidence, n, suppressed } = report
  const best = posts.reduce<PostRow | null>(
    (top, p) => (isNum(p.reach) && (!top || !isNum(top.reach) || p.reach > top.reach) ? p : top),
    null,
  )
  const medianReach = spreads.reach.median

  return (
    <>
      {/* The two figures that actually say something about distribution. */}
      <div className="read-heads">
        <Big
          label="reach per follower"
          value={fmtMultiple(account.reachMultiple28)}
          sub={
            isNum(account.nonFollowerFloor28)
              ? `at least ${fmtPercent(account.nonFollowerFloor28, 0)} of reach was not your followers`
              : undefined
          }
        />
        <Big
          label="engagement rate"
          value={fmtPercent(aggregate.engagementRate)}
          tone={benchmark.aggregateEngagementRate === 'above' ? 'good' : undefined}
          sub={
            benchmark.aggregateEngagementRate
              ? `${benchmark.aggregateEngagementRate} the 1–3% typical band`
              : undefined
          }
        />
      </div>

      <div className="read-grid">
        <Small label="followers" value={fmtCount(account.followers)}
               sub={isNum(account.followersGained28) ? `${account.followersGained28 >= 0 ? '+' : ''}${account.followersGained28} in window` : undefined} />
        <Small label="reach, window" value={fmtCount(account.reach28)} />
        <Small label="comments per like" value={fmtRatio(aggregate.commentToLike)}
               sub="your CTA mechanic, working or not" />
        <Small label="save rate" value={fmtPercent(aggregate.saveRate)} />
        <Small label="share rate" value={fmtPercent(aggregate.shareRate)} />
        <Small label="rewatch" value={fmtMultiple(aggregate.rewatch, 2)}
               sub="views per person reached" />
      </div>

      {trend.reportable && (
        <p className="read-trend" data-dir={trend.direction}>
          Engagement is <strong>{trend.direction}</strong>
          {isNum(trend.changeRatio) && ` ${fmtSignedPercent(Math.abs(trend.changeRatio), 0).replace('+', '')}`}
          {' '}across your last {trend.olderN + trend.recentN} posts
          {' '}({fmtCount(trend.older)} → {fmtCount(trend.recent)} per post).
        </p>
      )}

      <ol className="read-posts">
        {posts.slice(0, 6).map(p => {
          const vsMedian =
            isNum(p.reach) && isNum(medianReach) && medianReach > 0
              ? p.reach / medianReach
              : null
          return (
            <li key={p.id} className="read-post">
              {p.thumbnailUrl
                // eslint-disable-next-line @next/next/no-img-element
                ? <img className="read-thumb" src={p.thumbnailUrl} alt="" />
                : <span className="read-thumb read-thumb-blank" />}
              <span className="read-post-body">
                <span className="read-post-top">
                  <strong>{fmtCount(p.reach)}</strong> reached
                  {isNum(vsMedian) && vsMedian >= 1.5 && (
                    <em className="read-flag">{fmtMultiple(vsMedian)} the median</em>
                  )}
                </span>
                <span className="mono read-post-meta">
                  {fmtPercent(p.engagementRate)} eng
                  <i>/</i>{fmtRatio(p.commentToLike)} c:l
                  <i>/</i>{fmtCount(p.saved)} saves
                  <i>/</i>{fmtCount(p.shares)} shares
                </span>
              </span>
              {p.permalink && (
                <a className="read-post-link" href={p.permalink} target="_blank" rel="noreferrer" aria-label="Open on Instagram">↗</a>
              )}
            </li>
          )
        })}
      </ol>

      {best && isNum(best.reach) && isNum(medianReach) && best.reach > medianReach * 2 && (
        <p className="read-note">
          One post reached {fmtMultiple(best.reach / medianReach)} your median. Your engagement rate
          is already {benchmark.aggregateEngagementRate ?? 'measured'} — reach, not content, is the
          variable.
        </p>
      )}

      {suppressed.length > 0 && (
        <details className="read-suppressed">
          <summary className="mono">
            not shown ({suppressed.length}) · read from {n.media} posts, {n.insights} with insights · {confidence.insights}
          </summary>
          <ul>
            {suppressed.map(s => (
              <li key={s.id}><strong>{s.label}</strong> — {s.reason}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}
