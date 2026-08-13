import { describe, it, expect } from 'vitest'
import {
  ASPECTS,
  ASPECT_RATIO,
  cropFilter,
  cropRect,
  formatBytes,
  type Aspect,
  type Size,
} from '../video'

/**
 * Nothing in here loads ffmpeg or touches the DOM. `cropRect`/`cropFilter` are
 * plain arithmetic, which is exactly why they are the part worth testing: an
 * off-by-one here is an encoder that refuses the file, or a reel with the
 * subject cropped out of frame, and neither shows up until upload time.
 *
 * Every expected number below was worked out by hand from the source size, not
 * copied out of a run.
 */

/** The four shapes real footage actually arrives in. */
const LANDSCAPE_HD: Size = { w: 1920, h: 1080 }
const PORTRAIT_HD: Size = { w: 1080, h: 1920 }
const SQUARE: Size = { w: 1080, h: 1080 }
const PHONE_4K: Size = { w: 2160, h: 3840 }

describe('cropFilter — the ffmpeg string', () => {
  it("1920x1080 -> 9:16 cuts the SIDES to 608px, it does not letterbox", () => {
    // 1080 * 9/16 = 607.5 -> 608 (even). Sides: (1920-608)/2 = 656.
    expect(cropFilter(LANDSCAPE_HD, '9:16')).toBe('crop=608:1080:656:0')
  })

  it('1920x1080 -> 1:1 keeps the full height and centres a 1080 square', () => {
    expect(cropFilter(LANDSCAPE_HD, '1:1')).toBe('crop=1080:1080:420:0')
  })

  it('1920x1080 -> 16:9 is a no-op, because it already IS 16:9', () => {
    expect(cropFilter(LANDSCAPE_HD, '16:9')).toBeNull()
  })

  it('1080x1920 -> 9:16 is a no-op; -> 1:1 and -> 16:9 cut top and bottom', () => {
    expect(cropFilter(PORTRAIT_HD, '9:16')).toBeNull()
    expect(cropFilter(PORTRAIT_HD, '1:1')).toBe('crop=1080:1080:0:420')
    // 1080 / (16/9) = 607.5 -> 608. Bars: (1920-608)/2 = 656.
    expect(cropFilter(PORTRAIT_HD, '16:9')).toBe('crop=1080:608:0:656')
  })

  it('1080x1080 -> 1:1 is a no-op', () => {
    expect(cropFilter(SQUARE, '1:1')).toBeNull()
  })

  it('2160x3840 (4K phone) -> 1:1 centres a 2160 square 840px down', () => {
    expect(cropFilter(PHONE_4K, '1:1')).toBe('crop=2160:2160:0:840')
  })

  it("'original' is never a crop, whatever the source", () => {
    for (const s of [LANDSCAPE_HD, PORTRAIT_HD, SQUARE, PHONE_4K, { w: 999, h: 501 }]) {
      expect(cropFilter(s, 'original')).toBeNull()
    }
  })

  it('emits a crop and only a crop — never scale, never pad', () => {
    const out = cropFilter({ w: 3440, h: 1440 }, '9:16')
    // 1440 * 9/16 = 810. Sides: (3440-810)/2 = 1315 -> 1314 (even offset).
    expect(out).toBe('crop=810:1440:1314:0')
    expect(out).toMatch(/^crop=\d+:\d+:\d+:\d+$/)
    expect(out).not.toMatch(/scale|pad/)
  })
})

describe('cropFilter — even pixels, or libx264 refuses the frame', () => {
  it('rounds a x.5 result up to an even number (607.5 -> 608)', () => {
    expect(cropRect(LANDSCAPE_HD, '9:16')).toEqual({ w: 608, h: 1080, x: 656, y: 0 })
  })

  it('evens an ODD source that is already at the target ratio (999x999 -> 998x998)', () => {
    // Not null: the ratio is already 1:1, but 999 is odd and would fail to
    // encode, so the even-alignment is the whole point of the crop.
    expect(cropFilter({ w: 999, h: 999 }, '1:1')).toBe('crop=998:998:0:0')
  })

  it('evens an odd source width on a ratio change (1081x1080 -> 16:9)', () => {
    // 1080 / (16/9) = 607.5 -> 608; y = (1080-608)/2 = 236.
    expect(cropFilter({ w: 1081, h: 1080 }, '16:9')).toBe('crop=1080:608:0:236')
  })

  it('keeps the offset even too, even when that costs a pixel of centring', () => {
    // 480 * 9/16 = 270 exactly; (640-270)/2 = 185, which is ODD -> 184.
    expect(cropRect({ w: 640, h: 480 }, '9:16')).toEqual({ w: 270, h: 480, x: 184, y: 0 })
  })

  it('every number of every crop is even, for every source and target', () => {
    const sizes: Size[] = [
      { w: 1920, h: 1080 },
      { w: 1080, h: 1920 },
      { w: 1081, h: 1079 },
      { w: 999, h: 501 },
      { w: 641, h: 481 },
      { w: 3440, h: 1440 },
      { w: 2160, h: 3840 },
      { w: 1280, h: 720 },
      { w: 720, h: 1280 },
      { w: 101, h: 3003 },
    ]
    for (const s of sizes) {
      for (const a of ASPECTS) {
        const r = cropRect(s, a)
        if (!r) continue
        expect(r.w % 2, `w for ${s.w}x${s.h} -> ${a}`).toBe(0)
        expect(r.h % 2, `h for ${s.w}x${s.h} -> ${a}`).toBe(0)
        expect(r.x % 2, `x for ${s.w}x${s.h} -> ${a}`).toBe(0)
        expect(r.y % 2, `y for ${s.w}x${s.h} -> ${a}`).toBe(0)
      }
    }
  })
})

describe('cropFilter — never upscales, never runs off the edge', () => {
  const sizes: Size[] = [
    { w: 1920, h: 1080 },
    { w: 1080, h: 1920 },
    { w: 1080, h: 1080 },
    { w: 640, h: 480 },
    { w: 3440, h: 1440 },
    { w: 999, h: 999 },
    { w: 1081, h: 1079 },
    { w: 101, h: 3003 },
    { w: 4096, h: 2160 },
  ]

  it('the crop window always fits inside the source', () => {
    for (const s of sizes) {
      for (const a of ASPECTS) {
        const r = cropRect(s, a)
        if (!r) continue
        const where = `${s.w}x${s.h} -> ${a}`
        expect(r.w, `w ${where}`).toBeLessThanOrEqual(s.w)
        expect(r.h, `h ${where}`).toBeLessThanOrEqual(s.h)
        expect(r.x, `x ${where}`).toBeGreaterThanOrEqual(0)
        expect(r.y, `y ${where}`).toBeGreaterThanOrEqual(0)
        expect(r.x + r.w, `right edge ${where}`).toBeLessThanOrEqual(s.w)
        expect(r.y + r.h, `bottom edge ${where}`).toBeLessThanOrEqual(s.h)
      }
    }
  })

  it('the result is within one pixel of the requested ratio', () => {
    for (const s of sizes) {
      for (const a of ASPECTS) {
        if (a === 'original') continue
        const r = cropRect(s, a)
        if (!r) continue
        const [tw, th] = ASPECT_RATIO[a]
        const want = tw / th
        // One pixel of even-rounding on the short axis is the whole budget.
        expect(Math.abs(r.w / r.h - want), `${s.w}x${s.h} -> ${a}`).toBeLessThan(
          2 / Math.min(r.w, r.h),
        )
      }
    }
  })

  it('a source narrower than 2px on the cropped axis floors at 2, not 0 or -1', () => {
    // Degenerate, but a 0-wide crop is a hard ffmpeg error and a negative
    // offset is a silent black frame, so both are worth pinning.
    expect(cropRect({ w: 3, h: 1000 }, '16:9')).toEqual({ w: 2, h: 2, x: 0, y: 498 })
  })

  it('treats a ratio that is off by less than a pixel as already correct', () => {
    // 1778x1000 is 1.7780, not 1.77778 — but the 16:9 crop rounds straight back
    // to 1778x1000, so re-encoding would cost quality and change nothing.
    expect(cropFilter({ w: 1778, h: 1000 }, '16:9')).toBeNull()
  })
})

describe('cropRect — bad input', () => {
  it('throws on a source that cannot be cropped', () => {
    expect(() => cropRect({ w: 0, h: 0 }, '1:1')).toThrow(RangeError)
    expect(() => cropRect({ w: NaN, h: 1080 }, '1:1')).toThrow(RangeError)
    expect(() => cropRect({ w: 1920, h: 1 }, '9:16')).toThrow(RangeError)
  })

  it('never throws for "original", not even on nonsense', () => {
    expect(cropRect({ w: 0, h: 0 }, 'original')).toBeNull()
  })
})

describe('the picker contract', () => {
  it('offers exactly the four options Instagram does, in that order', () => {
    expect(ASPECTS).toEqual<Aspect[]>(['original', '1:1', '9:16', '16:9'])
  })

  it('every non-original aspect has a ratio the crop math can use', () => {
    for (const a of ASPECTS) {
      if (a === 'original') continue
      const [w, h] = ASPECT_RATIO[a]
      expect(w).toBeGreaterThan(0)
      expect(h).toBeGreaterThan(0)
    }
  })
})

describe('formatBytes', () => {
  it('reads as a human would write it', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(32_232_419)).toBe('30.7 MB')
  })
})
