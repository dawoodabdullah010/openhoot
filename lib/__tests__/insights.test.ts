import { describe, it, expect } from 'vitest'
import {
  ENGAGEMENT_BENCHMARK,
  MISSING,
  REPORTABLE_MIN_N,
  SPREAD_MIN_N,
  TREND_FLAT_BAND,
  TREND_MIN_N,
  aggregateRatio,
  benchmarkEngagement,
  buildReport,
  confidence,
  deltaVsMedian,
  derivePost,
  fmtCompact,
  fmtCount,
  fmtMultiple,
  fmtPercent,
  fmtRatio,
  fmtSignedPercent,
  interactionsOf,
  isNum,
  mean,
  median,
  nonFollowerReachFloor,
  present,
  ratio,
  reachPerFollowerGained,
  spread,
  sum,
  trend,
  type PostFacts,
} from '../insights'

/**
 * The numbers in the "real account" blocks below are not invented. They came
 * out of a live probe on 2026-08-12:
 *
 *   GET /me?fields=followers_count,follows_count,media_count
 *     -> {"followers_count":160,"follows_count":85,"media_count":4}
 *   GET /me/insights?metric=reach,follower_count&period=days_28
 *     -> reach 2831, follower_count 19   (last value in the series)
 *   GET /17940492891320755/insights?metric=reach,likes,comments,saved,shares,
 *                                          total_interactions,views
 *     -> {"reach":1890,"likes":50,"comments":27,"saved":24,"shares":17,
 *         "total_interactions":120,"views":2318}
 *   GET /18108885319717042/insights?...   (the viral one)
 *     -> {"reach":30125,"likes":740,"comments":3,"saved":99,"shares":606,
 *         "total_interactions":1457,"views":40544}
 *
 * Asserting on those exact values is the point: it pins the maths to ground
 * truth, so a refactor that quietly changes a denominator fails here.
 */

const FOLLOWERS = 160

function post(over: Partial<PostFacts> = {}): PostFacts {
  return {
    id: 'm1',
    kind: 'reel',
    caption: null,
    permalink: null,
    thumbnailUrl: null,
    postedAt: Date.UTC(2026, 7, 11),
    likes: null,
    comments: null,
    reach: null,
    saved: null,
    shares: null,
    totalInteractions: null,
    views: null,
    insightsRead: false,
    ...over,
  }
}

/** The real top post. */
const TOP = post({
  id: '17940492891320755',
  postedAt: Date.parse('2026-08-11T19:49:07+0000'),
  reach: 1890,
  likes: 50,
  comments: 27,
  saved: 24,
  shares: 17,
  totalInteractions: 120,
  views: 2318,
  insightsRead: true,
})

/** The real viral post from May. */
const VIRAL = post({
  id: '18108885319717042',
  postedAt: Date.parse('2026-05-07T09:38:29+0000'),
  reach: 30125,
  likes: 740,
  comments: 3,
  saved: 99,
  shares: 606,
  totalInteractions: 1457,
  views: 40544,
  insightsRead: true,
})

/** A real quiet post. */
const QUIET = post({
  id: '17878327515685444',
  postedAt: Date.parse('2026-08-05T19:01:55+0000'),
  reach: 217,
  likes: 8,
  comments: 8,
  saved: 2,
  shares: 0,
  totalInteractions: 20,
  views: 288,
  insightsRead: true,
})

/* ========================================================================== */

describe('isNum', () => {
  it('accepts finite numbers including 0 and negatives', () => {
    expect(isNum(0)).toBe(true)
    expect(isNum(-4)).toBe(true)
    expect(isNum(1890)).toBe(true)
  })

  it('rejects null, undefined, NaN, Infinity and numeric strings', () => {
    expect(isNum(null)).toBe(false)
    expect(isNum(undefined)).toBe(false)
    expect(isNum(NaN)).toBe(false)
    expect(isNum(Infinity)).toBe(false)
    expect(isNum(-Infinity)).toBe(false)
    expect(isNum('160')).toBe(false)
  })
})

describe('ratio', () => {
  it('divides', () => {
    expect(ratio(120, 1890)).toBeCloseTo(0.063492, 6)
  })

  it('returns a real 0 when the numerator is a real 0', () => {
    // 0 shares on 217 reached is a fact, not a gap. It must not become "—".
    expect(ratio(0, 217)).toBe(0)
  })

  it('returns null on divide-by-zero rather than 0 or Infinity', () => {
    expect(ratio(27, 0)).toBeNull()
    expect(ratio(0, 0)).toBeNull()
  })

  it('returns null for a negative denominator', () => {
    expect(ratio(10, -5)).toBeNull()
  })

  it('returns null when either side is missing', () => {
    expect(ratio(null, 1890)).toBeNull()
    expect(ratio(120, null)).toBeNull()
    expect(ratio(undefined, undefined)).toBeNull()
  })

  it('returns null for non-finite input', () => {
    expect(ratio(NaN, 10)).toBeNull()
    expect(ratio(10, NaN)).toBeNull()
    expect(ratio(Infinity, 10)).toBeNull()
  })
})

describe('sum / present / mean / median', () => {
  it('sum ignores nulls and returns null when nothing is present', () => {
    expect(sum([1, null, 2, undefined, 3])).toBe(6)
    expect(sum([null, undefined])).toBeNull()
    expect(sum([])).toBeNull()
  })

  it('sum of real zeroes is 0, not null', () => {
    expect(sum([0, 0])).toBe(0)
  })

  it('present drops nulls and keeps order', () => {
    expect(present([3, null, 1, undefined, 2])).toEqual([3, 1, 2])
  })

  it('mean ignores nulls', () => {
    expect(mean([10, null, 20])).toBe(15)
    expect(mean([null])).toBeNull()
    expect(mean([])).toBeNull()
  })

  it('median averages the two middle values on an even count', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5)
  })

  it('median takes the middle value on an odd count', () => {
    expect(median([3, 1, 2])).toBe(2)
  })

  it('median does not care about input order', () => {
    expect(median([30125, 217, 1890])).toBe(1890)
  })

  it('median of nothing is null', () => {
    expect(median([])).toBeNull()
    expect(median([null, undefined])).toBeNull()
  })

  it('median does not mutate its input', () => {
    const input = [3, 1, 2]
    median(input)
    expect(input).toEqual([3, 1, 2])
  })
})

describe('aggregateRatio', () => {
  it('weights by the denominator instead of averaging the ratios', () => {
    // Per-post rates are 6.35% and 4.84%; the mean of those is 5.59%.
    // Weighted, the 30,125-reach post dominates and the answer is 4.93%.
    const out = aggregateRatio([
      [120, 1890],
      [1457, 30125],
    ])
    expect(out.n).toBe(2)
    expect(out.value).toBeCloseTo(1577 / 32015, 8)
    expect(out.value).not.toBeCloseTo((120 / 1890 + 1457 / 30125) / 2, 4)
  })

  it('skips a pair when either side is missing', () => {
    const out = aggregateRatio([
      [120, 1890],
      [50, null],
      [null, 400],
    ])
    expect(out.n).toBe(1)
    expect(out.value).toBeCloseTo(120 / 1890, 8)
  })

  it('is null with no usable pairs', () => {
    expect(aggregateRatio([]).value).toBeNull()
    expect(aggregateRatio([[null, null]]).n).toBe(0)
  })

  it('is null when every denominator is 0', () => {
    expect(aggregateRatio([[5, 0], [3, 0]]).value).toBeNull()
  })
})

describe('spread', () => {
  it('reports n, mean, median, best and worst with their indices', () => {
    const s = spread([1890, 217, 30125])
    expect(s.n).toBe(3)
    expect(s.best).toBe(30125)
    expect(s.bestIndex).toBe(2)
    expect(s.worst).toBe(217)
    expect(s.worstIndex).toBe(1)
    expect(s.median).toBe(1890)
    expect(s.mean).toBeCloseTo(32232 / 3, 6)
  })

  it('indices point into the ORIGINAL array, nulls included', () => {
    const s = spread([null, 5, null, 99])
    expect(s.bestIndex).toBe(3)
    expect(s.worstIndex).toBe(1)
    expect(s.n).toBe(2)
  })

  it('is entirely null when nothing is present', () => {
    const s = spread([null, undefined])
    expect(s).toEqual({
      n: 0,
      mean: null,
      median: null,
      best: null,
      worst: null,
      bestIndex: null,
      worstIndex: null,
    })
  })

  it('handles a single value without pretending it is a distribution', () => {
    const s = spread([42])
    expect(s.n).toBe(1)
    expect(s.median).toBe(42)
    expect(s.best).toBe(42)
    expect(s.worst).toBe(42)
  })
})

describe('deltaVsMedian', () => {
  it('measures the gap as a share of the median', () => {
    expect(deltaVsMedian(1890, 217)).toBeCloseTo((1890 - 217) / 217, 8)
  })

  it('is null when the median is 0 — no percentage exists', () => {
    expect(deltaVsMedian(5, 0)).toBeNull()
  })

  it('is null on missing input', () => {
    expect(deltaVsMedian(null, 100)).toBeNull()
    expect(deltaVsMedian(100, null)).toBeNull()
  })

  it('is a real 0 when the value IS the median', () => {
    expect(deltaVsMedian(217, 217)).toBe(0)
  })
})

describe('trend', () => {
  it('refuses to split fewer than TREND_MIN_N posts', () => {
    expect(TREND_MIN_N).toBe(4)
    const t = trend([1, 2, 3])
    expect(t.reportable).toBe(false)
    expect(t.direction).toBeNull()
  })

  it('compares the median of each half, oldest first', () => {
    const t = trend([10, 10, 30, 30])
    expect(t.reportable).toBe(true)
    expect(t.olderN).toBe(2)
    expect(t.recentN).toBe(2)
    expect(t.older).toBe(10)
    expect(t.recent).toBe(30)
    expect(t.delta).toBe(20)
    expect(t.changeRatio).toBe(2)
    expect(t.direction).toBe('up')
  })

  it('inverts when the series is reversed — order is load-bearing', () => {
    expect(trend([30, 30, 10, 10]).direction).toBe('down')
  })

  it('calls a change inside the flat band flat, not a trend', () => {
    expect(TREND_FLAT_BAND).toBe(0.05)
    // +4% is inside the band.
    const t = trend([100, 100, 104, 104])
    expect(t.changeRatio).toBeCloseTo(0.04, 8)
    expect(t.direction).toBe('flat')
  })

  it('calls a change just outside the band a trend', () => {
    expect(trend([100, 100, 106, 106]).direction).toBe('up')
  })

  it('uses medians so one viral post cannot decide the verdict', () => {
    // Means would say "up" (2530 vs 10). Medians say flat: the typical
    // recent post is exactly as good as the typical older one.
    const t = trend([10, 10, 10, 10, 10, 10000])
    expect(t.direction).toBe('flat')
  })

  it('gives the middle post to the recent half on an odd count', () => {
    const t = trend([1, 2, 3, 4, 5])
    expect(t.olderN).toBe(2)
    expect(t.recentN).toBe(3)
  })

  it('has no changeRatio when the older half is 0, but still has a direction', () => {
    const t = trend([0, 0, 5, 5])
    expect(t.changeRatio).toBeNull()
    expect(t.delta).toBe(5)
    expect(t.direction).toBe('up')
  })

  it('is flat when both halves are 0', () => {
    const t = trend([0, 0, 0, 0])
    expect(t.direction).toBe('flat')
    expect(t.changeRatio).toBeNull()
  })

  it('drops nulls before counting, so 3 real values out of 6 is not reportable', () => {
    expect(trend([1, null, 2, null, 3, null]).reportable).toBe(false)
  })
})

describe('confidence', () => {
  it('grades by sample size', () => {
    expect(SPREAD_MIN_N).toBe(3)
    expect(REPORTABLE_MIN_N).toBe(8)
    expect(confidence(0)).toBe('none')
    expect(confidence(2)).toBe('none')
    expect(confidence(3)).toBe('indicative')
    expect(confidence(4)).toBe('indicative')
    expect(confidence(7)).toBe('indicative')
    expect(confidence(8)).toBe('reportable')
    expect(confidence(120)).toBe('reportable')
  })

  it('treats rubbish input as no confidence', () => {
    expect(confidence(NaN)).toBe('none')
  })
})

describe('benchmarkEngagement', () => {
  it('is the only external benchmark and it is 1–3%', () => {
    expect(ENGAGEMENT_BENCHMARK.low).toBe(0.01)
    expect(ENGAGEMENT_BENCHMARK.high).toBe(0.03)
    expect(ENGAGEMENT_BENCHMARK.source).toMatch(/general/i)
  })

  it('bands a rate', () => {
    expect(benchmarkEngagement(0.005)).toBe('below')
    expect(benchmarkEngagement(0.01)).toBe('typical')
    expect(benchmarkEngagement(0.02)).toBe('typical')
    expect(benchmarkEngagement(0.03)).toBe('typical')
    expect(benchmarkEngagement(0.0635)).toBe('above')
  })

  it('bands a real 0 as below, not as missing', () => {
    expect(benchmarkEngagement(0)).toBe('below')
  })

  it('is null for a missing rate', () => {
    expect(benchmarkEngagement(null)).toBeNull()
  })
})

describe('nonFollowerReachFloor', () => {
  it('is the real account 28-day floor', () => {
    // (2831 − 160) / 2831 = 94.3%
    expect(nonFollowerReachFloor(2831, 160)).toBeCloseTo(0.94348, 5)
  })

  it('clamps to 0 when followers outnumber reach', () => {
    expect(nonFollowerReachFloor(100, 500)).toBe(0)
  })

  it('is null when reach is 0 or missing', () => {
    expect(nonFollowerReachFloor(0, 160)).toBeNull()
    expect(nonFollowerReachFloor(null, 160)).toBeNull()
    expect(nonFollowerReachFloor(2831, null)).toBeNull()
  })
})

describe('reachPerFollowerGained', () => {
  it('is the real account figure', () => {
    // 2831 / 19 = 149.0 people reached per follower gained
    expect(reachPerFollowerGained(2831, 19)).toBeCloseTo(149.0, 1)
  })

  it('is null when 0 followers were gained — not Infinity', () => {
    expect(reachPerFollowerGained(2831, 0)).toBeNull()
  })
})

describe('interactionsOf', () => {
  it('prefers the reported total_interactions', () => {
    expect(interactionsOf(TOP)).toBe(120)
  })

  it('falls back to likes+comments+saved+shares when all four are present', () => {
    const p = post({ likes: 50, comments: 27, saved: 24, shares: 17 })
    expect(interactionsOf(p)).toBe(118)
  })

  it('refuses a PARTIAL sum — an undercount is worse than "—"', () => {
    expect(interactionsOf(post({ likes: 50, comments: 27, saved: 24 }))).toBeNull()
    expect(interactionsOf(post({ likes: 50, comments: 27 }))).toBeNull()
  })

  it('sums real zeroes rather than rejecting them', () => {
    expect(interactionsOf(post({ likes: 0, comments: 0, saved: 0, shares: 0 }))).toBe(0)
  })
})

describe('derivePost — the real top post, every formula', () => {
  const r = derivePost(TOP, FOLLOWERS)

  it('engagement rate = 120 / 1890 = 6.3%', () => {
    expect(r.engagementRate).toBeCloseTo(0.063492, 6)
    expect(fmtPercent(r.engagementRate)).toBe('6.3%')
    expect(benchmarkEngagement(r.engagementRate)).toBe('above')
  })

  it('reach multiple = 1890 / 160 = 11.8x', () => {
    expect(r.reachMultiple).toBeCloseTo(11.8125, 4)
    expect(fmtMultiple(r.reachMultiple)).toBe('11.8×')
  })

  it('comment-to-like = 27 / 50 = 0.54', () => {
    expect(r.commentToLike).toBeCloseTo(0.54, 10)
    expect(fmtRatio(r.commentToLike)).toBe('0.54')
  })

  it('save rate = 24 / 1890 = 1.3%', () => {
    expect(r.saveRate).toBeCloseTo(0.012698, 6)
  })

  it('share rate = 17 / 1890 = 0.9%', () => {
    expect(r.shareRate).toBeCloseTo(0.008995, 6)
  })

  it('propagation = (24 + 17) / 1890 = 2.2%', () => {
    expect(r.propagationRate).toBeCloseTo(41 / 1890, 8)
  })

  it('rewatch = 2318 / 1890 = 1.23', () => {
    expect(r.rewatch).toBeCloseTo(1.22646, 5)
    expect(fmtRatio(r.rewatch)).toBe('1.23')
  })

  it('engagement count = likes + comments = 77', () => {
    expect(r.engagementCount).toBe(77)
  })
})

describe('derivePost — degenerate inputs', () => {
  it('gives null rates, not zeroes, when reach is missing', () => {
    const r = derivePost(post({ likes: 50, comments: 27, insightsRead: false }), FOLLOWERS)
    expect(r.engagementRate).toBeNull()
    expect(r.saveRate).toBeNull()
    expect(r.shareRate).toBeNull()
    expect(r.rewatch).toBeNull()
    expect(r.reachMultiple).toBeNull()
    // ...but comment-to-like needs no reach, so it survives.
    expect(r.commentToLike).toBeCloseTo(0.54, 10)
  })

  it('gives null comment-to-like on a post with 0 likes', () => {
    const r = derivePost(post({ likes: 0, comments: 4 }), FOLLOWERS)
    expect(r.commentToLike).toBeNull()
  })

  it('gives a real 0 comment-to-like on a post with likes and no comments', () => {
    const r = derivePost(post({ likes: 10, comments: 0 }), FOLLOWERS)
    expect(r.commentToLike).toBe(0)
    expect(fmtRatio(r.commentToLike)).toBe('0.00')
  })

  it('gives a real 0 share rate when a reached post got no shares', () => {
    const r = derivePost(QUIET, FOLLOWERS)
    expect(r.shareRate).toBe(0)
    expect(fmtPercent(r.shareRate)).toBe('0.0%')
  })

  it('gives null reach multiple when the account has 0 followers', () => {
    expect(derivePost(TOP, 0).reachMultiple).toBeNull()
    expect(derivePost(TOP, null).reachMultiple).toBeNull()
  })
})

describe('buildReport — the real account', () => {
  const account = { followers: 160, following: 85, reach28: 2831, followersGained28: 19 }
  const report = buildReport(account, [TOP, QUIET, VIRAL])

  it('counts the two different sample sizes separately', () => {
    expect(report.n.media).toBe(3)
    expect(report.n.insights).toBe(3)
  })

  it('derives the account block', () => {
    expect(report.account.reachMultiple28).toBeCloseTo(2831 / 160, 8)
    expect(fmtMultiple(report.account.reachMultiple28)).toBe('17.7×')
    expect(report.account.nonFollowerFloor28).toBeCloseTo(0.94348, 5)
    expect(report.account.followerConversion28).toBeCloseTo(19 / 2831, 8)
    expect(fmtPercent(report.account.followerConversion28, 2)).toBe('0.67%')
    expect(report.account.reachPerFollower28).toBeCloseTo(149.0, 1)
  })

  it('weights the aggregate engagement rate by reach', () => {
    // (120 + 20 + 1457) / (1890 + 217 + 30125)
    expect(report.aggregate.engagementRate).toBeCloseTo(1597 / 32232, 8)
  })

  it('finds the viral post as best reach and the quiet one as worst', () => {
    expect(report.spreads.reach.best).toBe(30125)
    expect(report.spreads.reach.bestIndex).toBe(2)
    expect(report.spreads.reach.worst).toBe(217)
    expect(report.spreads.reach.worstIndex).toBe(1)
    expect(report.spreads.reach.median).toBe(1890)
  })

  it('shows why the median comment-to-like beats the aggregate here', () => {
    // Aggregate: 38 comments over 798 likes = 0.048, dragged down by the one
    // 740-like post. Median of the three per-post ratios = 0.54.
    expect(report.aggregate.commentToLike).toBeCloseTo(38 / 798, 8)
    expect(report.spreads.commentToLike.median).toBeCloseTo(0.54, 10)
  })

  it('grades confidence honestly at n = 3', () => {
    expect(report.confidence.insights).toBe('indicative')
    expect(report.confidence.media).toBe('indicative')
  })

  it('suppresses the reach trend and consistency at n = 3, and says why', () => {
    const ids = report.suppressed.map(s => s.id)
    expect(ids).toContain('reach-trend')
    expect(ids).toContain('variance')
    expect(ids).toContain('trend')
    expect(ids).toContain('timing')
    // The spread itself is NOT suppressed at 3 — it is shown with its n.
    expect(ids).not.toContain('spread')
    for (const s of report.suppressed) expect(s.reason.length).toBeGreaterThan(10)
  })

  it('cannot report a trend from 3 posts', () => {
    expect(report.trend.reportable).toBe(false)
  })
})

describe('buildReport — sorting and sample-size edges', () => {
  const account = { followers: 160, following: 85, reach28: 2831, followersGained28: 19 }

  it('re-sorts to chronological for the trend even though display is newest-first', () => {
    // Newest first, engagement counts 100, 80, 20, 10 — i.e. rising over time.
    const newestFirst = [
      post({ id: 'd', postedAt: 4000, likes: 100, comments: 0 }),
      post({ id: 'c', postedAt: 3000, likes: 80, comments: 0 }),
      post({ id: 'b', postedAt: 2000, likes: 20, comments: 0 }),
      post({ id: 'a', postedAt: 1000, likes: 10, comments: 0 }),
    ]
    const report = buildReport(account, newestFirst)
    expect(report.trend.reportable).toBe(true)
    expect(report.trend.older).toBe(15) // median of 10, 20
    expect(report.trend.recent).toBe(90) // median of 80, 100
    expect(report.trend.direction).toBe('up')
    // Display order is untouched.
    expect(report.posts.map(p => p.id)).toEqual(['d', 'c', 'b', 'a'])
  })

  it('suppresses the spread outright below 3 posts with insights', () => {
    const report = buildReport(account, [TOP, post({ likes: 5, comments: 1 })])
    expect(report.n.insights).toBe(1)
    expect(report.confidence.insights).toBe('none')
    expect(report.suppressed.map(s => s.id)).toContain('spread')
  })

  it('does not count a post whose insights call failed as an insight sample', () => {
    const unread = post({ id: 'x', likes: 9, comments: 2, insightsRead: false })
    const report = buildReport(account, [TOP, QUIET, VIRAL, unread])
    expect(report.n.media).toBe(4)
    expect(report.n.insights).toBe(3)
  })

  it('survives an empty account with no posts at all', () => {
    const report = buildReport(
      { followers: null, following: null, reach28: null, followersGained28: null },
      [],
    )
    expect(report.n.media).toBe(0)
    expect(report.account.reachMultiple28).toBeNull()
    expect(report.aggregate.engagementRate).toBeNull()
    expect(report.spreads.reach.median).toBeNull()
    expect(report.trend.reportable).toBe(false)
    expect(report.confidence.insights).toBe('none')
  })

  it('keeps a real 0 followers gained as 0 while its rate stays null', () => {
    const report = buildReport({ ...account, followersGained28: 0 }, [TOP])
    expect(report.account.followersGained28).toBe(0)
    expect(fmtCount(report.account.followersGained28)).toBe('0')
    expect(report.account.followerConversion28).toBe(0)
    expect(report.account.reachPerFollower28).toBeNull()
  })

  it('drops to reportable confidence at 8 posts with insights', () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      post({ id: `m${i}`, postedAt: 1000 + i, reach: 100 + i, likes: 5, comments: 1, totalInteractions: 6, insightsRead: true }),
    )
    const report = buildReport(account, many)
    expect(report.n.insights).toBe(8)
    expect(report.confidence.insights).toBe('reportable')
    expect(report.suppressed.map(s => s.id)).not.toContain('reach-trend')
    expect(report.suppressed.map(s => s.id)).not.toContain('variance')
  })
})

describe('formatters', () => {
  it('prints an em dash for missing and never for a real 0', () => {
    expect(MISSING).toBe('—')
    expect(fmtCount(null)).toBe(MISSING)
    expect(fmtPercent(null)).toBe(MISSING)
    expect(fmtMultiple(null)).toBe(MISSING)
    expect(fmtRatio(null)).toBe(MISSING)
    expect(fmtCompact(null)).toBe(MISSING)
    expect(fmtSignedPercent(null)).toBe(MISSING)

    expect(fmtCount(0)).toBe('0')
    expect(fmtPercent(0)).toBe('0.0%')
    expect(fmtMultiple(0)).toBe('0.0×')
    expect(fmtRatio(0)).toBe('0.00')
    expect(fmtCompact(0)).toBe('0')
  })

  it('groups thousands', () => {
    expect(fmtCount(2831)).toBe('2,831')
    expect(fmtCount(30125)).toBe('30,125')
  })

  it('compacts only above 10,000', () => {
    expect(fmtCompact(9999)).toBe('9,999')
    expect(fmtCompact(30125)).toBe('30.1k')
    expect(fmtCompact(40544)).toBe('40.5k')
    expect(fmtCompact(2_400_000)).toBe('2.4M')
  })

  it('formats percentages and multiples at the asked precision', () => {
    expect(fmtPercent(0.063492)).toBe('6.3%')
    expect(fmtPercent(0.0067114, 2)).toBe('0.67%')
    expect(fmtMultiple(11.8125)).toBe('11.8×')
    expect(fmtRatio(1.22646)).toBe('1.23')
  })

  it('signs deltas with a real minus sign, and never signs a zero', () => {
    expect(fmtSignedPercent(0.38)).toBe('+38.0%')
    expect(fmtSignedPercent(-0.125)).toBe('−12.5%')
    expect(fmtSignedPercent(-0.125).startsWith('-')).toBe(false)
    expect(fmtSignedPercent(0)).toBe('0.0%')
    // Rounds to zero: no misleading "+0.0%".
    expect(fmtSignedPercent(0.0001)).toBe('0.0%')
  })

  it('rounds counts rather than printing a fractional person', () => {
    expect(fmtCount(148.99)).toBe('149')
  })
})
