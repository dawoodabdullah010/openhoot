'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ASPECTS,
  cropRect,
  formatBytes,
  probeVideo,
  processVideo,
  type Aspect,
  type CropRect,
  type ProcessProgress,
  type VideoInfo,
} from '@/lib/video'

/* ============================================================================
   Hoot — the step before upload.

   Instagram's Graph API has no crop parameter; the phone app crops locally and
   uploads the result, so this does the same. The picker offers the same four
   ratios Instagram's own upload UI does, the preview shows the actual crop
   (object-fit: cover centre-crops exactly the way lib/video.ts does), and
   'Original' never touches the file — it hands the user's own bytes straight
   back.

   Styling reuses the page's own primitives (.mono, .filters, .chip, .btn) and
   adds only what has no equivalent there, prefixed .ve-. It lives in a <style>
   tag rather than globals.css because globals.css belongs to another module.
   ========================================================================== */

const STAGE_H = 236

/* ---------------------------------------------------------------- icons --- */
/* Paths copied verbatim from lucide v0.469.0 (unpkg lucide-static), the same
   set and the same grammar the page uses: viewBox 24, stroke 2, round caps. */

type IconProps = { size?: number; className?: string }

function Svg({ size = 14, className, children }: IconProps & { children: React.ReactNode }) {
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

const CropIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 2v14a2 2 0 0 0 2 2h14" />
    <path d="M18 22V8a2 2 0 0 0-2-2H2" />
  </Svg>
)

const PlayIcon = (p: IconProps) => (
  <Svg {...p}>
    <polygon points="6 3 20 12 6 21 6 3" />
  </Svg>
)

const PauseIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="14" y="4" width="4" height="16" rx="1" />
    <rect x="6" y="4" width="4" height="16" rx="1" />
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

/* ------------------------------------------------------------- component --- */

type Phase = 'probing' | 'ready' | 'working'

export interface VideoEditorResult {
  file: File
}

export default function VideoEditor({
  file,
  onDone,
}: {
  file: File
  onDone: (result: VideoEditorResult) => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [info, setInfo] = useState<VideoInfo | null>(null)
  const [aspect, setAspect] = useState<Aspect>('original')
  const [phase, setPhase] = useState<Phase>('probing')
  const [progress, setProgress] = useState<ProcessProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)

  const videoRef = useRef<HTMLVideoElement>(null)
  /* The 30 MB encoder is downloaded once per browser session; after that the
     warning about it would be a lie. */
  const engineWarm = useRef(false)

  /* --- the object URL is the preview's only source, and it must be revoked - */
  useEffect(() => {
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])

  /* --- measure the file: cheap, metadata only, no ffmpeg ------------------- */
  useEffect(() => {
    let live = true
    setPhase('probing')
    setInfo(null)
    setError(null)
    setAspect('original')
    probeVideo(file)
      .then(next => {
        if (!live) return
        setInfo(next)
        setPhase('ready')
      })
      .catch((err: unknown) => {
        if (!live) return
        setError(err instanceof Error ? err.message : String(err))
        setPhase('ready')
      })
    return () => {
      live = false
    }
  }, [file])

  const rect: CropRect | null = info ? cropRect({ w: info.width, h: info.height }, aspect) : null
  const outW = rect ? rect.w : (info?.width ?? 0)
  const outH = rect ? rect.h : (info?.height ?? 0)
  const busy = phase === 'working'

  const togglePlay = useCallback(() => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) {
      void el.play().catch(() => {})
    } else {
      el.pause()
    }
  }, [])

  async function apply() {
    if (busy) return
    setError(null)

    // 'Original', a source that already is the requested shape, and a file this
    // browser could not measure all end the same way: no encoder, hand the
    // user's own bytes straight back. Without the `!info` case the button would
    // be dead on the probe-failure path, which is the one time being stuck
    // actually costs the user something.
    if (!info || !rect) {
      onDone({ file })
      return
    }

    setPhase('working')
    setProgress({ phase: 'loading', ratio: 0 })
    try {
      const out = await processVideo(
        file,
        { aspect, source: { w: info.width, h: info.height } },
        p => setProgress(p),
      )
      engineWarm.current = true
      setPhase('ready')
      setProgress(null)
      onDone({ file: out })
    } catch (err) {
      setPhase('ready')
      setProgress(null)
      setError(
        err instanceof Error
          ? `Could not process the video: ${err.message}`
          : 'Could not process the video.',
      )
    }
  }

  /* --- readouts ----------------------------------------------------------- */

  const status = (() => {
    if (progress?.phase === 'loading') {
      const b = progress.bytes
      return b && b.total > 0
        ? `Loading encoder · ${formatBytes(b.received)} / ${formatBytes(b.total)}`
        : 'Loading encoder'
    }
    if (progress?.phase === 'encoding') return `Encoding · ${Math.round(progress.ratio * 100)}%`
    // Once the probe has failed it is not still reading; saying so would be a
    // spinner that never resolves.
    if (!info) return error ? 'Cannot be measured · upload unchanged' : 'Reading the file'
    if (!rect) return `${info.width} × ${info.height} · unchanged`
    return `${outW} × ${outH} · H.264 MP4`
  })()

  const explain = (() => {
    if (!info) return null
    if (!rect) {
      return aspect === 'original'
        ? 'Uploaded exactly as it is — no re-encode, no quality lost.'
        : `Already ${aspect}. Nothing to crop, so the file is left alone.`
    }
    const lostW = info.width - rect.w
    const lostH = info.height - rect.h
    const side = lostW > 0 ? `${lostW.toLocaleString()} px of width` : `${lostH.toLocaleString()} px of height`
    return `Centre-cropped to ${outW} × ${outH}. ${side} trimmed, split evenly. Nothing is scaled up.`
  })()

  const determinate =
    progress?.phase === 'encoding' ||
    (progress?.phase === 'loading' && !!progress.bytes && progress.bytes.total > 0)

  return (
    <div className="ve">
      <style href="hoot-video-editor" precedence="component">
        {CSS}
      </style>

      <div className="ve-head">
        <span className="mono ve-head-label">
          <CropIcon size={12} />
          Aspect ratio
        </span>
        <span className="mono ve-dim">{info ? `${info.width} × ${info.height}` : '—'}</span>
      </div>

      <div className="ve-stage" style={{ height: STAGE_H + 28 }}>
        {url && info ? (
          <div
            className="ve-frame"
            style={{
              aspectRatio: `${outW} / ${outH}`,
              width: `min(100%, ${Math.round((outW / outH) * STAGE_H)}px)`,
            }}
          >
            {/* object-fit: cover IS a centre-crop, so what you see here is the
                same window lib/video.ts hands ffmpeg. */}
            <video
              ref={videoRef}
              src={url}
              muted
              loop
              playsInline
              preload="metadata"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onClick={togglePlay}
            />
            <button
              type="button"
              className="ve-play"
              onClick={togglePlay}
              aria-label={playing ? 'Pause preview' : 'Play preview'}
            >
              {playing ? <PauseIcon size={13} /> : <PlayIcon size={13} />}
            </button>
          </div>
        ) : (
          <div className="ve-frame ve-frame-empty" style={{ width: 168, aspectRatio: '16 / 9' }} />
        )}
      </div>

      <div className="ve-controls">
        <div className="filters" role="group" aria-label="Aspect ratio">
          {ASPECTS.map(a => {
            const label = a === 'original' ? 'Original' : a
            // The glyph is the ratio itself; for 'Original' that is the source's
            // own shape, which is the only honest thing to draw.
            const glyph =
              a === 'original'
                ? info
                  ? `${info.width} / ${info.height}`
                  : '16 / 9'
                : a.replace(':', ' / ')
            return (
              <button
                key={a}
                type="button"
                className="chip"
                aria-pressed={aspect === a}
                disabled={busy || !info}
                onClick={() => setAspect(a)}
              >
                <span className="ve-glyph" style={{ aspectRatio: glyph }} aria-hidden="true" />
                {label}
              </button>
            )
          })}
        </div>

        {explain && <p className="ve-explain">{explain}</p>}

        {rect && !engineWarm.current && !busy && (
          <p className="mono ve-note">First crop downloads a 31 MB encoder · once per browser</p>
        )}
      </div>

      {error && (
        <div className="ve-error">
          <AlertIcon size={14} />
          <span>{error}</span>
        </div>
      )}

      <div className="ve-foot">
        {busy && (
          <div className="ve-bar" aria-hidden="true">
            {determinate ? (
              <span
                className="ve-fill"
                style={{ transform: `scaleX(${Math.max(0.02, progress?.ratio ?? 0)})` }}
              />
            ) : (
              <span className="ve-fill ve-fill-sweep" />
            )}
          </div>
        )}
        <span className="mono ve-status" aria-live="polite">
          {busy && <LoaderIcon size={12} />}
          {status}
        </span>
        <button
          type="button"
          className="btn btn-primary"
          onClick={apply}
          disabled={busy || phase === 'probing'}
        >
          {busy
            ? 'Working…'
            : !info
              ? 'Use this file'
              : rect
                ? `Crop to ${aspect}`
                : 'Use as is'}
        </button>
      </div>
    </div>
  )
}

/* ==========================================================================
   Scoped styles. Tokens only — every colour, radius and duration below is a
   var() from globals.css, so this cannot drift from the rest of the page.
   ========================================================================== */

const CSS = `
.ve {
  border: 1px solid var(--line);
  border-radius: var(--r-card);
  background: var(--card);
  overflow: hidden;
}

.ve-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
}

.ve-head-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--ink-2);
}

.ve-dim { color: var(--ink-3); }

.ve-stage {
  display: grid;
  place-items: center;
  padding: 14px 12px;
  background: var(--well);
  border-bottom: 1px solid var(--line);
}

.ve-frame {
  position: relative;
  max-width: 100%;
  max-height: 100%;
  border-radius: var(--r-control);
  overflow: hidden;
  /* Black, not a surface token: this is the inside of the frame, and the video
     is composited on it. */
  background: #000;
  box-shadow: 0 0 0 1px var(--line-strong), 0 8px 20px -14px rgba(31, 30, 29, 0.5);
  transition: width var(--d-state) var(--e-out);
}

.ve-frame-empty {
  background: var(--well-2);
  box-shadow: 0 0 0 1px var(--line);
  animation: pulse 1.4s var(--e-standard) infinite;
}

.ve-frame video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  /* cover == centre-crop, the same window ffmpeg is given */
  object-fit: cover;
  display: block;
  cursor: pointer;
}

.ve-play {
  position: absolute;
  left: 6px;
  bottom: 6px;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--r-pill);
  background: rgba(18, 17, 16, 0.55);
  backdrop-filter: blur(2px);
  color: #fff;
  cursor: pointer;
  transition: background-color var(--d-hover) var(--e-standard),
    transform var(--d-press) var(--e-out);
}

@media (hover: hover) and (pointer: fine) {
  .ve-play:hover { background: rgba(18, 17, 16, 0.75); }
}

.ve-play:active { transform: scale(0.94); }

.ve-play:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px #fff;
}

.ve-controls { padding: 12px; }

.ve-controls .filters { width: 100%; }

.ve-controls .chip {
  flex: 1;
  min-width: 0;
  justify-content: center;
  padding: 0 8px;
}

/* The ratio drawn as itself: a box of exactly that shape. */
.ve-glyph {
  flex: none;
  height: 11px;
  border: 1.5px solid currentColor;
  border-radius: 2px;
  opacity: 0.45;
  transition: opacity var(--d-hover) var(--e-standard);
}

.chip[aria-pressed='true'] .ve-glyph { opacity: 1; }

.ve-controls .chip:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ve-explain {
  margin: 10px 2px 0;
  color: var(--ink-2);
  font-size: var(--t-sm);
  line-height: 1.55;
}

.ve-note {
  margin: 8px 2px 0;
  color: var(--ink-3);
}

.ve-error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 12px 12px;
  padding: 10px 12px;
  background: var(--red-tint);
  border: 1px solid var(--red-line);
  border-radius: var(--r-control);
  color: var(--red);
  font-size: var(--t-sm);
  line-height: 1.5;
}

.ve-error svg { flex: none; margin-top: 1px; }

.ve-foot {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  background: var(--well);
  border-top: 1px solid var(--line);
}

.ve-status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Progress is chrome, not meaning, so it stays neutral ink — the ember in this
   card belongs to the action button alone. */
.ve-bar {
  position: absolute;
  top: -1px;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--well-2);
  overflow: hidden;
}

.ve-fill {
  display: block;
  height: 100%;
  background: var(--ink-3);
  transform-origin: left center;
  transition: transform var(--d-state) linear;
}

.ve-fill-sweep {
  width: 40%;
  transform: none;
  animation: sweep 1.1s var(--e-standard) infinite;
}

@media (max-width: 420px) {
  .ve-foot { flex-direction: column; align-items: stretch; }
  .ve-foot .btn { width: 100%; }
  .ve-status { text-align: center; justify-content: center; }
}

@media (prefers-reduced-motion: reduce) {
  .ve-frame { transition: none; }
  .ve-fill-sweep {
    width: 100%;
    animation: soft-pulse 1.6s var(--e-standard) infinite !important;
  }
}
`
