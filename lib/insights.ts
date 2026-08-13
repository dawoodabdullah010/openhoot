/**
 * Derived statistics for the account panel.
 *
 * Everything in here is PURE: numbers in, numbers out, no fetch, no Date.now(),
 * no env. The route does the I/O and hands the facts to `buildReport`.
 *
 * ---------------------------------------------------------------------------
 * THE THREE RULES THIS FILE EXISTS TO ENFORCE
 *
 * 1. NULL IS NOT ZERO. `null` means "Instagram did not tell us". `0` means
 *    "Instagram told us none". Those are different facts and they must not
 *    render the same way, so every metric is `number | null` and nothing is
 *    ever defaulted to 0 to make the arithmetic tidier.
 *
 * 2. A RATIO WITH NO DENOMINATOR IS NOT ZERO EITHER. `ratio()` returns null
 *    for a 0, negative, missing or non-finite denominator. A save rate of 0%
 *    on a post nobody reached is a lie; "—" is the truth.
 *
 * 3. SAMPLE SIZE IS PART OF THE ANSWER. A median of 4 is not a median in any
 *    useful sense. `confidence()` grades n, and `buildReport` returns an
 *    explicit `suppressed` list naming every statistic it refused to compute
 *    and why — so the panel can print the refusal instead of pretending.
 *
 * ---------------------------------------------------------------------------
 * THE FORMULAS (all verified against a live probe of the real account,
 * see lib/__tests__/insights.test.ts, which asserts these exact numbers)
 *
 *   interactions        = total_interactions, else likes+comments+saved+shares
 *   engagement rate     = interactions / reach          120 / 1890  = 6.3%
 *   reach multiple      = reach / followers_count      1890 / 160   = 11.8x
 *   comment-to-like     = comments / likes               27 / 50    = 0.54
 *   save rate           = saved / reach                  24 / 1890  = 1.27%
 *   share rate          = shares / reach                 17 / 1890  = 0.90%
 *   propagation rate    = (saved + shares) / reach       41 / 1890  = 2.17%
 *   rewatch factor      = views / reach                2318 / 1890  = 1.23
 *   follower conversion = followers gained / reach       19 / 2831  = 0.67%
 *   reach per follower  = reach / followers gained     2831 / 19    = 149
 *   non-follower floor  = (reach - followers) / reach  (2831-160)/2831 = 94.3%
 *
 * The non-follower floor is a BOUND, not an estimate: at most `followers`
 * of the people reached could have been followers, so at least this share
 * were not. It assumes every follower saw the post, which is generous to the
 * follower side, which is what makes it a floor.
 */

/* ============================================================================
   Primitives
   ========================================================================== */

/** Present, numeric and finite. NaN and Infinity are not numbers we can show. */
export function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

type Maybe = number | null | undefined

/**
 * a / b, or null when the answer would be a fiction.
 *
 * Null on: either side missing, denominator 0 (divide-by-zero), denominator
 * negative (no metric here can legitimately be negative, so a negative one is
 * corrupt input), or a non-finite result. `ratio(0, 5)` is 0 — a real zero.
 */
export function ratio(numerator: Maybe, denominator: Maybe): number | null {
  if (!isNum(numerator) || !isNum(denominator)) return null
  if (denominator <= 0) return null
  const out = numerator / denominator
  return Number.isFinite(out) ? out : null
}

/** Sum of the values that exist. Null when none of them do — not 0. */
export function sum(values: ReadonlyArray<Maybe>): number | null {
  let total = 0
  let seen = 0
  for (const v of values) {
    if (!isNum(v)) continue
    total += v
    seen += 1
  }
  return seen === 0 ? null : total
}

/** Drops the nulls. Order preserved. */
export function present(values: ReadonlyArray<Maybe>): number[] {
  return values.filter(isNum)
}

export function mean(values: ReadonlyArray<Maybe>): number | null {
  const xs = present(values)
  if (xs.length === 0) return null
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

/** Even counts average the two middle values, which is the standard definition. */
export function median(values: ReadonlyArray<Maybe>): number | null {
  const xs = present(values).sort((a, b) => a - b)
  if (xs.length === 0) return null
  const mid = xs.length >> 1
  return xs.length % 2 === 1 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

/**
 * A weighted ratio across many rows: sum(numerators) / sum(denominators).
 *
 * This is NOT the mean of the per-row ratios, and the difference matters. One
 * post that reached 30,125 people should dominate a rate for the account; a
 * mean of ratios would let a post that reached 30 people carry equal weight.
 * A pair is only counted when BOTH sides are present, because adding a
 * numerator whose denominator is missing inflates the result silently.
 */
export function aggregateRatio(
  pairs: ReadonlyArray<readonly [Maybe, Maybe]>,
): { value: number | null; n: number } {
  let top = 0
  let bottom = 0
  let n = 0
  for (const [a, b] of pairs) {
    if (!isNum(a) || !isNum(b)) continue
    top += a
    bottom += b
    n += 1
  }
  if (n === 0) return { value: null, n: 0 }
  return { value: ratio(top, bottom), n }
}

/* ============================================================================
   Spread — mean / median / best / worst, with n carried alongside
   ========================================================================== */

export interface Spread {
  /** How many rows actually had this number. The headline caveat lives here. */
  n: number
  mean: number | null
  median: number | null
  best: number | null
  worst: number | null
  /** Index into the ORIGINAL array, so a table row can be marked. */
  bestIndex: number | null
  worstIndex: number | null
}

const EMPTY_SPREAD: Spread = {
  n: 0,
  mean: null,
  median: null,
  best: null,
  worst: null,
  bestIndex: null,
  worstIndex: null,
}

/**
 * Best = largest. Every metric here is "more is better" (reach, rates, ratios),
 * so there is no metric that needs the sense inverted. If one is ever added,
 * it needs its own function rather than a boolean argument.
 */
export function spread(values: ReadonlyArray<Maybe>): Spread {
  let n = 0
  let best: number | null = null
  let worst: number | null = null
  let bestIndex: number | null = null
  let worstIndex: number | null = null

  values.forEach((v, i) => {
    if (!isNum(v)) return
    n += 1
    if (best === null || v > best) {
      best = v
      bestIndex = i
    }
    if (worst === null || v < worst) {
      worst = v
      worstIndex = i
    }
  })

  if (n === 0) return EMPTY_SPREAD
  return { n, mean: mean(values), median: median(values), best, worst, bestIndex, worstIndex }
}

/** How far a row sits from the middle of the pack: (value − median) / median. */
export function deltaVsMedian(value: Maybe, medianValue: Maybe): number | null {
  if (!isNum(value) || !isNum(medianValue)) return null
  if (medianValue === 0) return null
  return (value - medianValue) / medianValue
}

/* ============================================================================
   Trend — is the recent half better than the older half?
   ========================================================================== */

/**
 * Under this, "up" and "down" are noise. 5% between two halves of a dozen
 * posts is one person clicking like, and calling that a trend would be the
 * whole problem with analytics panels.
 */
export const TREND_FLAT_BAND = 0.05

/** Fewer than this many posts and there is no such thing as two halves. */
export const TREND_MIN_N = 4

export interface Trend {
  older: number | null
  recent: number | null
  /** recent − older, in the metric's own units. */
  delta: number | null
  /** (recent − older) / |older|. Null when older is 0 — no percentage exists. */
  changeRatio: number | null
  direction: 'up' | 'down' | 'flat' | null
  olderN: number
  recentN: number
  /** False when n is too small to split at all. The panel must then say so. */
  reportable: boolean
}

const NO_TREND: Trend = {
  older: null,
  recent: null,
  delta: null,
  changeRatio: null,
  direction: null,
  olderN: 0,
  recentN: 0,
  reportable: false,
}

/**
 * Split a CHRONOLOGICAL (oldest first) series in half and compare medians.
 *
 * Medians, not means: one viral post in either half would otherwise decide the
 * verdict on its own. On an odd count the middle item goes to the recent half.
 */
export function trend(chronological: ReadonlyArray<Maybe>): Trend {
  const xs = present(chronological)
  if (xs.length < TREND_MIN_N) {
    return { ...NO_TREND, olderN: 0, recentN: 0 }
  }

  const cut = Math.floor(xs.length / 2)
  const older = xs.slice(0, cut)
  const recent = xs.slice(cut)

  const olderMid = median(older)
  const recentMid = median(recent)
  if (olderMid === null || recentMid === null) return NO_TREND

  const delta = recentMid - olderMid
  const changeRatio = olderMid === 0 ? null : delta / Math.abs(olderMid)

  let direction: Trend['direction']
  if (changeRatio === null) direction = delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down'
  else if (Math.abs(changeRatio) < TREND_FLAT_BAND) direction = 'flat'
  else direction = changeRatio > 0 ? 'up' : 'down'

  return {
    older: olderMid,
    recent: recentMid,
    delta,
    changeRatio,
    direction,
    olderN: older.length,
    recentN: recent.length,
    reportable: true,
  }
}

/* ============================================================================
   Confidence — the honest handling of small n
   ========================================================================== */

/** Below this, a median/best/worst is not a distribution, it is a list. */
export const SPREAD_MIN_N = 3
/** At or above this, a spread can be stated without a hedge. */
export const REPORTABLE_MIN_N = 8

export type Confidence = 'none' | 'indicative' | 'reportable'

export function confidence(n: number): Confidence {
  if (!isNum(n) || n < SPREAD_MIN_N) return 'none'
  if (n < REPORTABLE_MIN_N) return 'indicative'
  return 'reportable'
}

/* ============================================================================
   Benchmarks — exactly one, and it is cited every time it is shown
   ========================================================================== */

/**
 * The ONLY external benchmark in this file. It is a general industry figure
 * for Instagram, not a measurement of this account, and the UI says so
 * wherever it appears. No other metric here gets a benchmark, because no other
 * one has a number that could be honestly sourced — comment-to-like, save rate
 * and rewatch are all compared against the account's OWN median instead.
 */
export const ENGAGEMENT_BENCHMARK = {
  low: 0.01,
  high: 0.03,
  label: '1–3%',
  source: 'general Instagram industry range',
} as const

export type Band = 'below' | 'typical' | 'above'

export function benchmarkEngagement(rate: Maybe): Band | null {
  if (!isNum(rate)) return null
  if (rate < ENGAGEMENT_BENCHMARK.low) return 'below'
  if (rate > ENGAGEMENT_BENCHMARK.high) return 'above'
  return 'typical'
}

/* ============================================================================
   Account-level derivations
   ========================================================================== */

/**
 * The floor on the share of reach that cannot have been followers.
 * Clamped to [0, 1]: if followers outnumber reach the floor is simply 0, and a
 * negative percentage on screen would be an arithmetic artefact, not a fact.
 */
export function nonFollowerReachFloor(reach: Maybe, followers: Maybe): number | null {
  if (!isNum(reach) || !isNum(followers)) return null
  if (reach <= 0) return null
  return Math.min(1, Math.max(0, (reach - followers) / reach))
}

/**
 * How many people had to see you to gain one follower.
 *
 * Null when the window gained 0 followers — the answer is not "infinity", it is
 * "there is no rate to quote". The panel prints the 0 gained instead.
 */
export function reachPerFollowerGained(reach: Maybe, gained: Maybe): number | null {
  return ratio(reach, gained)
}

/* ============================================================================
   Facts in
   ========================================================================== */

export interface AccountFacts {
  /** Total followers right now. */
  followers: number | null
  following: number | null
  /** 28-day reach. */
  reach28: number | null
  /** Followers GAINED in the 28 days, not the total. A real 0 is possible. */
  followersGained28: number | null
}

export interface PostFacts {
  id: string
  /** 'reel' | 'photo' | 'carousel' | 'story' | 'post' — already normalised. */
  kind: string
  caption: string | null
  permalink: string | null
  thumbnailUrl: string | null
  /** Epoch ms. Null when Instagram sent no timestamp. */
  postedAt: number | null
  likes: number | null
  comments: number | null
  reach: number | null
  saved: number | null
  shares: number | null
  totalInteractions: number | null
  views: number | null
  /** Did the per-post insights call succeed? Distinguishes "0" from "unread". */
  insightsRead: boolean
}

/* ============================================================================
   Facts out
   ========================================================================== */

export interface PostRow extends PostFacts {
  /** likes + comments. Available for every post from the media list alone. */
  engagementCount: number | null
  interactions: number | null
  engagementRate: number | null
  reachMultiple: number | null
  commentToLike: number | null
  saveRate: number | null
  shareRate: number | null
  propagationRate: number | null
  rewatch: number | null
}

/**
 * total_interactions when Instagram reports it. The fallback sum is only used
 * when ALL FOUR components are present — a partial sum would look like a real
 * interaction count while being systematically too low, which is worse than "—".
 */
export function interactionsOf(post: PostFacts): number | null {
  if (isNum(post.totalInteractions)) return post.totalInteractions
  const parts = [post.likes, post.comments, post.saved, post.shares]
  if (parts.some(p => !isNum(p))) return null
  return sum(parts)
}

export function derivePost(post: PostFacts, followers: number | null): PostRow {
  const interactions = interactionsOf(post)
  const engagementCount =
    isNum(post.likes) && isNum(post.comments) ? post.likes + post.comments : null
  const saved = post.saved
  const shares = post.shares
  const socialShares =
    isNum(saved) && isNum(shares) ? saved + shares : null

  return {
    ...post,
    engagementCount,
    interactions,
    engagementRate: ratio(interactions, post.reach),
    reachMultiple: ratio(post.reach, followers),
    commentToLike: ratio(post.comments, post.likes),
    saveRate: ratio(saved, post.reach),
    shareRate: ratio(shares, post.reach),
    propagationRate: ratio(socialShares, post.reach),
    rewatch: ratio(post.views, post.reach),
  }
}

export interface SuppressedNote {
  id: string
  label: string
  reason: string
}

export interface Report {
  n: {
    /** Posts read from the media list. */
    media: number
    /** Posts whose per-post insights call succeeded. Capped by the API budget. */
    insights: number
  }
  account: {
    followers: number | null
    following: number | null
    reach28: number | null
    followersGained28: number | null
    reachMultiple28: number | null
    nonFollowerFloor28: number | null
    followerConversion28: number | null
    reachPerFollower28: number | null
  }
  posts: PostRow[]
  /** Weighted across posts: sum(numerator) / sum(denominator). */
  aggregate: {
    reach: number | null
    interactions: number | null
    engagementRate: number | null
    commentToLike: number | null
    saveRate: number | null
    shareRate: number | null
    propagationRate: number | null
    rewatch: number | null
  }
  spreads: {
    reach: Spread
    engagementRate: Spread
    commentToLike: Spread
    saveRate: Spread
    shareRate: Spread
    rewatch: Spread
    reachMultiple: Spread
    engagementCount: Spread
  }
  benchmark: {
    engagementRate: Band | null
    aggregateEngagementRate: Band | null
  }
  /** On likes+comments, which every post has — the widest sample available. */
  trend: Trend
  confidence: {
    /** Grades n.insights: reach, save rate, rewatch all depend on it. */
    insights: Confidence
    /** Grades n.media: comment-to-like and the trend depend on it. */
    media: Confidence
  }
  suppressed: SuppressedNote[]
}

/**
 * Compose the whole reading.
 *
 * `posts` arrives NEWEST FIRST (the order /me/media returns) and is kept that
 * way for display; the trend re-sorts to chronological internally, because
 * feeding a reversed series to `trend()` inverts the verdict silently.
 */
export function buildReport(account: AccountFacts, posts: ReadonlyArray<PostFacts>): Report {
  const rows = posts.map(p => derivePost(p, account.followers))
  const insightsN = rows.filter(r => r.insightsRead && isNum(r.reach)).length

  const spreads = {
    reach: spread(rows.map(r => r.reach)),
    engagementRate: spread(rows.map(r => r.engagementRate)),
    commentToLike: spread(rows.map(r => r.commentToLike)),
    saveRate: spread(rows.map(r => r.saveRate)),
    shareRate: spread(rows.map(r => r.shareRate)),
    rewatch: spread(rows.map(r => r.rewatch)),
    reachMultiple: spread(rows.map(r => r.reachMultiple)),
    engagementCount: spread(rows.map(r => r.engagementCount)),
  }

  const aggregate = {
    reach: sum(rows.map(r => r.reach)),
    interactions: sum(rows.map(r => r.interactions)),
    engagementRate: aggregateRatio(rows.map(r => [r.interactions, r.reach] as const)).value,
    commentToLike: aggregateRatio(rows.map(r => [r.comments, r.likes] as const)).value,
    saveRate: aggregateRatio(rows.map(r => [r.saved, r.reach] as const)).value,
    shareRate: aggregateRatio(rows.map(r => [r.shares, r.reach] as const)).value,
    propagationRate: aggregateRatio(
      rows.map(r => [
        isNum(r.saved) && isNum(r.shares) ? r.saved + r.shares : null,
        r.reach,
      ] as const),
    ).value,
    rewatch: aggregateRatio(rows.map(r => [r.views, r.reach] as const)).value,
  }

  // Oldest first for the trend. Posts with no timestamp keep their incoming
  // order at the end rather than being dropped, so the sample size is stable.
  const chronological = [...rows].sort((a, b) => (a.postedAt ?? 0) - (b.postedAt ?? 0))
  const engagementTrend = trend(chronological.map(r => r.engagementCount))

  const insights = confidence(insightsN)
  const media = confidence(rows.length)

  const suppressed: SuppressedNote[] = []
  if (insights === 'none') {
    suppressed.push({
      id: 'spread',
      label: 'Median, best and worst',
      reason: `needs ${SPREAD_MIN_N}+ posts with insights, read ${insightsN}`,
    })
  }
  if (insightsN < REPORTABLE_MIN_N) {
    suppressed.push({
      id: 'reach-trend',
      label: 'Reach trend over time',
      reason: `needs ${REPORTABLE_MIN_N}+ posts with insights, read ${insightsN} (one API call each)`,
    })
    suppressed.push({
      id: 'variance',
      label: 'Consistency (how much reach swings post to post)',
      reason: `a standard deviation over ${insightsN} posts is noise, not a range`,
    })
  }
  if (!engagementTrend.reportable) {
    suppressed.push({
      id: 'trend',
      label: 'Recent versus older',
      reason: `needs ${TREND_MIN_N}+ posts to split into halves, read ${rows.length}`,
    })
  }
  suppressed.push({
    id: 'timing',
    label: 'Best day and time to post',
    reason: 'Instagram exposes no per-post timing breakdown; inferring it from a dozen posts would be guesswork',
  })

  return {
    n: { media: rows.length, insights: insightsN },
    account: {
      followers: account.followers,
      following: account.following,
      reach28: account.reach28,
      followersGained28: account.followersGained28,
      reachMultiple28: ratio(account.reach28, account.followers),
      nonFollowerFloor28: nonFollowerReachFloor(account.reach28, account.followers),
      followerConversion28: ratio(account.followersGained28, account.reach28),
      reachPerFollower28: reachPerFollowerGained(account.reach28, account.followersGained28),
    },
    posts: rows,
    aggregate,
    spreads,
    benchmark: {
      engagementRate: benchmarkEngagement(spreads.engagementRate.median),
      aggregateEngagementRate: benchmarkEngagement(aggregate.engagementRate),
    },
    trend: engagementTrend,
    confidence: { insights, media },
    suppressed,
  }
}

/* ============================================================================
   Formatting — pure, and the null/zero rule lives here too
   ========================================================================== */

/** U+2212 MINUS SIGN. A hyphen next to tabular figures reads as a dash. */
const MINUS = '−'
/** U+2014 EM DASH: "not reported". Never printed for a real 0. */
export const MISSING = '—'

export function fmtCount(value: Maybe): string {
  return isNum(value) ? Math.round(value).toLocaleString('en-US') : MISSING
}

/** Big numbers in a narrow column: 30,125 -> 30.1k. Exact below 10,000. */
export function fmtCompact(value: Maybe): string {
  if (!isNum(value)) return MISSING
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (abs >= 10_000) return `${(value / 1000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}

export function fmtPercent(value: Maybe, dp = 1): string {
  return isNum(value) ? `${(value * 100).toFixed(dp)}%` : MISSING
}

export function fmtMultiple(value: Maybe, dp = 1): string {
  return isNum(value) ? `${value.toFixed(dp)}×` : MISSING
}

export function fmtRatio(value: Maybe, dp = 2): string {
  return isNum(value) ? value.toFixed(dp) : MISSING
}

/** Signed percentage for deltas: +38.0% / −12.5% / 0.0%. */
export function fmtSignedPercent(value: Maybe, dp = 1): string {
  if (!isNum(value)) return MISSING
  const pct = value * 100
  const rounded = pct.toFixed(dp)
  if (Number(rounded) === 0) return `${(0).toFixed(dp)}%`
  return pct > 0 ? `+${rounded}%` : `${MINUS}${Math.abs(pct).toFixed(dp)}%`
}
