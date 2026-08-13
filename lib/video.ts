/**
 * Hoot — client-side video processing.
 *
 * WHY THIS FILE EXISTS
 * The Instagram Graph API takes a finished video and nothing else. There is no
 * crop, no aspect-ratio and no filter parameter in the container call — the
 * phone app does that work locally and uploads the result. So Hoot does it
 * here, in the browser, before the file ever reaches the blob store.
 *
 * WHY FFMPEG AND NOT CANVAS + MEDIARECORDER
 * MediaRecorder in Chrome produces WebM (VP8/VP9), and Instagram rejects WebM.
 * The only in-browser route to H.264 MP4 is ffmpeg compiled to WebAssembly, so
 * that is what this uses — at the cost of a ~32 MB core download, which is why
 * `loadEngine()` is lazy and `processVideo()` reports real progress.
 *
 * WHAT IS PURE AND WHAT IS NOT
 * `cropRect` / `cropFilter` are pure arithmetic and are unit-tested with real
 * numbers in lib/__tests__/video.test.ts. `probeVideo` needs a <video> element
 * and `processVideo` needs a worker + WebAssembly, so both are browser-only and
 * are NOT covered by the node test run.
 */

/* ============================================================================
   Aspect ratios — the four Instagram's own upload UI offers.
   ========================================================================== */

export type Aspect = 'original' | '1:1' | '9:16' | '16:9'

/** Picker order, left to right. Matches Instagram's own control. */
export const ASPECTS: readonly Aspect[] = ['original', '1:1', '9:16', '16:9']

/** Width:height of every aspect that is an actual ratio. */
export const ASPECT_RATIO: Record<Exclude<Aspect, 'original'>, readonly [number, number]> = {
  '1:1': [1, 1],
  '9:16': [9, 16],
  '16:9': [16, 9],
}

export interface Size {
  w: number
  h: number
}

/** A crop window in source pixels: `w`×`h` taken at offset `x`,`y`. */
export interface CropRect extends Size {
  x: number
  y: number
}

/**
 * H.264 stores colour at half resolution in both axes (4:2:0 chroma
 * subsampling — one colour sample per 2×2 block of pixels), so every dimension
 * must be even. libx264 refuses an odd width outright: "width not divisible by
 * 2". Rounds to the nearest even number, then clamps down so we never claim
 * more pixels than the source actually has.
 */
function toEven(n: number, max: number): number {
  let v = Math.round(n / 2) * 2
  const ceiling = Math.floor(max / 2) * 2
  if (v > ceiling) v = ceiling
  return Math.max(2, v)
}

/** Largest even number <= n. Used for offsets, which sit on the chroma grid. */
function evenDown(n: number): number {
  return Math.max(0, Math.floor(n / 2) * 2)
}

/**
 * The centre-crop window that turns `source` into `target`, in source pixels.
 *
 * Rules, in order:
 *  - `'original'` is never a crop -> null.
 *  - The crop only ever REMOVES pixels. The longer axis is cut down to the
 *    target ratio and the shorter axis is kept whole; nothing is scaled up and
 *    nothing is letterboxed. 1920×1080 -> 9:16 loses the sides (608×1080), it
 *    does not gain black bars.
 *  - Every returned number is even (see toEven).
 *  - When the source is already at the target ratio AND already even, there is
 *    nothing to do -> null, so the caller can skip the re-encode entirely.
 *    An odd-sized source at the right ratio still returns a rect, because the
 *    even-alignment is the point: 999×999 -> 1:1 gives 998×998, not null.
 *
 * Centring can land half a pixel off when the margin is odd (640×480 -> 9:16
 * puts x at 184, not 185). That is deliberate — an odd offset would put the
 * chroma plane on a half-sample and ffmpeg would silently round it anyway.
 */
export function cropRect(source: Size, target: Aspect): CropRect | null {
  if (target === 'original') return null

  const sw = Math.floor(source.w)
  const sh = Math.floor(source.h)
  if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw < 2 || sh < 2) {
    throw new RangeError(`cropRect: unusable source size ${source.w}×${source.h}`)
  }

  const [tw, th] = ASPECT_RATIO[target]
  const targetRatio = tw / th

  let w: number
  let h: number
  if (sw / sh > targetRatio) {
    // Source is WIDER than the target: keep the full height, trim the sides.
    h = evenDown(sh)
    w = toEven(h * targetRatio, sw)
  } else {
    // Source is TALLER (or equal): keep the full width, trim top and bottom.
    w = evenDown(sw)
    h = toEven(w / targetRatio, sh)
  }

  // Already the right shape and already even -> a crop would be a no-op, and a
  // no-op crop still costs a full re-encode. Say so with null instead.
  if (w === sw && h === sh) return null

  return { w, h, x: evenDown((sw - w) / 2), y: evenDown((sh - h) / 2) }
}

/**
 * The same thing as an ffmpeg filter string, e.g. `crop=608:1080:656:0`, or
 * null when no crop is needed. This is the only value handed to ffmpeg, so if
 * it is null there is nothing to encode.
 */
export function cropFilter(source: Size, target: Aspect): string | null {
  const r = cropRect(source, target)
  return r ? `crop=${r.w}:${r.h}:${r.x}:${r.y}` : null
}

/* ============================================================================
   Probing — browser only.
   ========================================================================== */

export interface VideoInfo {
  width: number
  height: number
  durationMs: number
}

/**
 * Natural size + duration, read off a real <video> element. Cheap: only the
 * metadata is fetched, no frames are decoded, and ffmpeg is not involved.
 */
export function probeVideo(file: File): Promise<VideoInfo> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const el = document.createElement('video')
    el.preload = 'metadata'
    el.muted = true
    el.playsInline = true

    const done = (fn: () => void) => {
      el.removeAttribute('src')
      el.load()
      URL.revokeObjectURL(url)
      fn()
    }

    el.onloadedmetadata = () => {
      const width = el.videoWidth
      const height = el.videoHeight
      const durationMs = Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0
      if (!width || !height) {
        done(() => reject(new Error('That file has no video track this browser can read.')))
        return
      }
      done(() => resolve({ width, height, durationMs }))
    }

    el.onerror = () => {
      done(() =>
        reject(new Error(`This browser cannot decode ${file.type || 'that file'} for preview.`)),
      )
    }

    el.src = url
  })
}

/* ============================================================================
   Encoding — browser only, ffmpeg.wasm.
   ========================================================================== */

/**
 * The core is fetched at run time rather than bundled: it is 32 MB, and
 * shipping that through the Next build would put it in every deploy.
 *
 * Pinned to 0.12.9 because that is the exact version @ffmpeg/ffmpeg@0.12.15
 * names in its own CORE_VERSION constant — a mismatched core and wrapper is a
 * silent "Aborted()" at load time.
 *
 * This is the SINGLE-THREADED core on purpose. The multi-threaded one needs
 * SharedArrayBuffer, which needs COOP/COEP cross-origin isolation, and
 * `Cross-Origin-Embedder-Policy: require-corp` would block the queue's own
 * <img>/<video> thumbnails coming from Vercel Blob. Single-threaded is slower
 * and breaks nothing, so next.config.ts is left alone.
 */
const CORE_VERSION = '0.12.9'
const CORE_BASE = `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/umd`
const CLASS_WORKER_URL = `https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/814.ffmpeg.js`

export type ProcessPhase = 'loading' | 'encoding' | 'done'

export interface ProcessProgress {
  phase: ProcessPhase
  /** 0..1, monotonic. Best effort during `loading` if the CDN omits a length. */
  ratio: number
  /** Bytes of the ffmpeg core downloaded so far. Only present while loading. */
  bytes?: { received: number; total: number }
}

export type ProgressHandler = (p: ProcessProgress) => void

export interface EditOptions {
  aspect: Aspect
  /** Skip the probe when the caller already measured the file. */
  source?: Size
}

// Minimal shape of the parts of @ffmpeg/ffmpeg we touch. Declared here so this
// module never needs a static import of a package that is 30 MB at run time.
type FFmpegLike = {
  load(config?: {
    coreURL?: string
    wasmURL?: string
    classWorkerURL?: string
  }): Promise<boolean>
  exec(args: string[]): Promise<number>
  writeFile(path: string, data: Uint8Array): Promise<boolean>
  readFile(path: string): Promise<Uint8Array | string>
  deleteFile(path: string): Promise<boolean>
  terminate(): void
  on(event: 'progress', cb: (e: { progress: number; time: number }) => void): void
  off(event: 'progress', cb: (e: { progress: number; time: number }) => void): void
}

/** One engine per tab. Loading it twice would download 32 MB twice. */
let engine: FFmpegLike | null = null
let engineLoad: Promise<FFmpegLike> | null = null
/** Serialises jobs — one FFmpeg instance cannot run two execs at once. */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Downloads and boots the ffmpeg core, reporting download progress.
 * Lazy on purpose: nothing here runs until the user actually asks for a crop.
 */
async function loadEngine(onProgress?: ProgressHandler): Promise<FFmpegLike> {
  if (engine) return engine
  if (engineLoad) return engineLoad

  engineLoad = (async () => {
    const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ])

    // Two files, but the wasm is 32 MB of the 32.1 MB total, so the bar tracks
    // whichever download is in flight rather than pretending to know the sum.
    const report = (received: number, total: number) => {
      if (!onProgress) return
      onProgress({
        phase: 'loading',
        ratio: total > 0 ? Math.min(1, received / total) : 0,
        bytes: { received, total },
      })
    }

    const coreURL = await toBlobURL(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript')
    const wasmURL = await toBlobURL(
      `${CORE_BASE}/ffmpeg-core.wasm`,
      'application/wasm',
      true,
      e => report(e.received, e.total),
    )

    const boot = async (classWorkerURL?: string) => {
      const ff = new FFmpeg() as unknown as FFmpegLike
      await ff.load(classWorkerURL ? { coreURL, wasmURL, classWorkerURL } : { coreURL, wasmURL })
      return ff
    }

    try {
      return await boot()
    } catch (err) {
      // @ffmpeg/ffmpeg spawns its own module worker with
      // `new Worker(new URL('./worker.js', import.meta.url))`. Some bundler
      // setups fail to emit that chunk and the constructor throws. Retrying
      // with the published worker file, fetched as a blob, sidesteps it.
      if (process.env.NODE_ENV !== 'production') console.warn('ffmpeg worker fallback:', err)
      const workerURL = await toBlobURL(CLASS_WORKER_URL, 'text/javascript')
      return await boot(workerURL)
    }
  })()

  try {
    engine = await engineLoad
    return engine
  } catch (err) {
    engineLoad = null // let the next attempt retry instead of caching a failure
    throw err
  }
}

/** Drop the engine and its 32 MB of wasm. Safe to call when it never loaded. */
export function releaseVideoEngine(): void {
  try {
    engine?.terminate()
  } finally {
    engine = null
    engineLoad = null
  }
}

/** ffmpeg wants seconds; three decimals is millisecond precision. */
function seconds(ms: number): string {
  return (ms / 1000).toFixed(3)
}

function outputName(name: string): string {
  const base = name.replace(/\.[^./\\]+$/, '') || 'video'
  return `${base}-hoot.mp4`
}

/**
 * Centre-crops `file` to `opts.aspect` and returns a NEW H.264 MP4 File.
 *
 * Returns the original File untouched when nothing needs doing — aspect
 * 'original', or a source that is already at the requested ratio. Re-encoding
 * for no reason costs quality and minutes, and the caller can upload the
 * user's own bytes instead.
 *
 * Browser only. Throws if ffmpeg fails; the message is safe to show.
 */
export async function processVideo(
  file: File,
  opts: EditOptions,
  onProgress?: ProgressHandler,
): Promise<File> {
  const run = async (): Promise<File> => {
    let source = opts.source
    if (!source) {
      const probed = await probeVideo(file)
      source = { w: probed.width, h: probed.height }
    }
    const filter = cropFilter(source, opts.aspect)

    if (!filter) {
      onProgress?.({ phase: 'done', ratio: 1 })
      return file
    }

    const ff = await loadEngine(onProgress)

    const inputName = `in${/\.[a-z0-9]+$/i.exec(file.name)?.[0] ?? '.mp4'}`
    const outName = 'out.mp4'

    // Never let the bar go backwards; ffmpeg's ratio can jitter near the end.
    let peak = 0
    const onTick = (e: { progress: number }) => {
      const r = Math.max(0, Math.min(1, e.progress))
      if (r > peak) peak = r
      onProgress?.({ phase: 'encoding', ratio: peak })
    }
    ff.on('progress', onTick)
    onProgress?.({ phase: 'encoding', ratio: 0 })

    try {
      const { fetchFile } = await import('@ffmpeg/util')
      await ff.writeFile(inputName, await fetchFile(file))

      const code = await ff.exec([
        '-i',
        inputName,
        '-vf',
        filter,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        // Forced, not assumed: a 10-bit HDR clip off an iPhone decodes as
        // yuv420p10le, and libx264 would happily encode High 10 — which
        // Instagram rejects. This pins the output to plain 8-bit 4:2:0.
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        // moov atom to the front, so a server that cURLs the file can read the
        // header without pulling the whole thing first.
        '-movflags',
        '+faststart',
        outName,
      ])
      if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`)

      const data = await ff.readFile(outName)
      if (typeof data === 'string') throw new Error('ffmpeg returned text, not a video')

      // Copy into a plain ArrayBuffer: the wasm heap this view points at is
      // reused by the next job.
      const bytes = new Uint8Array(data)
      const out = new File([bytes], outputName(file.name), {
        type: 'video/mp4',
        lastModified: Date.now(),
      })

      onProgress?.({ phase: 'done', ratio: 1 })
      return out
    } finally {
      ff.off('progress', onTick)
      // MEMFS is RAM. Leaving two copies of a 200 MB clip behind would make the
      // second crop in a session fail on memory, not on anything real.
      await ff.deleteFile(inputName).catch(() => {})
      await ff.deleteFile(outName).catch(() => {})
    }
  }

  const job = queue.then(run, run)
  queue = job.catch(() => {})
  return job
}

/** Human size for the progress readout, e.g. "12.4 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
