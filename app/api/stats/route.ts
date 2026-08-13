import { NextResponse } from 'next/server'
import { getRecentMedia, getAccountInsights, getMediaInsights } from '@/lib/ig'
import { buildReport, type PostFacts, type AccountFacts } from '@/lib/insights'

// No env at module scope: `next build` imports this file to collect page data,
// and reading process.env out here is what crashes that import.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * The account reading.
 *
 * All the arithmetic lives in lib/insights.ts, which is pure and tested. This
 * file only fetches and hands over.
 *
 * Two things about Instagram's read side that shape it:
 *
 * 1. Per-post insights cost ONE CALL EACH, so only the newest few are fetched,
 *    in parallel, and a failure on one must not cost the others. Stories and
 *    older media support fewer metrics and Meta errors rather than returning
 *    partial data — hence `insightsRead`, which keeps "0 saves" distinct from
 *    "we never got to ask".
 *
 * 2. Account-level metrics are mostly unavailable. Probed on a real account:
 *    reach and follower_count work; views, profile_views, accounts_engaged and
 *    total_interactions ALL error. That is why the depth has to come from
 *    per-post insights rather than the account endpoint.
 */

/** One call per post. Six is enough to see a shape without being slow. */
const INSIGHTS_BUDGET = 6

export async function GET() {
  const token = process.env.IG_ACCESS_TOKEN
  const igUserId = process.env.IG_USER_ID

  if (!token || !igUserId) {
    return NextResponse.json(
      { ok: false, error: 'IG_ACCESS_TOKEN and IG_USER_ID must be set before Hoot can read your numbers.' },
      { status: 503 },
    )
  }

  const notes: string[] = []

  const [mediaResult, accountResult] = await Promise.allSettled([
    getRecentMedia(igUserId, token, { limit: 12 }),
    getAccountInsights(igUserId, token),
  ])

  if (mediaResult.status === 'rejected') {
    return NextResponse.json(
      { ok: false, error: `Could not read your posts: ${reasonOf(mediaResult.reason)}` },
      { status: 502 },
    )
  }
  if (accountResult.status === 'rejected') {
    notes.push(`account insights unavailable: ${reasonOf(accountResult.reason)}`)
  }

  const media = mediaResult.value
  const acct = accountResult.status === 'fulfilled' ? accountResult.value : null

  // Profile counts come from the plain node, not insights — followers_count is
  // the running total, while insights' follower_count is followers GAINED.
  let followers: number | null = null
  let following: number | null = null
  try {
    const profile = await fetchProfile(igUserId, token)
    followers = profile.followers
    following = profile.following
  } catch (err) {
    notes.push(`profile counts unavailable: ${reasonOf(err)}`)
  }

  // Newest first, matching what /me/media returns. buildReport re-sorts
  // internally for the trend.
  const budgeted = media.slice(0, INSIGHTS_BUDGET)
  const insightResults = await Promise.allSettled(
    budgeted.map(m => getMediaInsights(m.id, token)),
  )

  let failedInsights = 0
  const posts: PostFacts[] = media.map((m, i) => {
    const res = i < budgeted.length ? insightResults[i] : undefined
    const got = res?.status === 'fulfilled' ? res.value : null
    if (res?.status === 'rejected') failedInsights++
    return {
      id: m.id,
      kind: kindOf(m),
      caption: m.caption || null,
      permalink: m.permalink || null,
      thumbnailUrl: m.thumbnailUrl ?? null,
      postedAt: m.timestamp ? Date.parse(m.timestamp) || null : null,
      likes: got?.likes ?? (Number.isFinite(m.likes) ? m.likes : null),
      comments: got?.comments ?? (Number.isFinite(m.comments) ? m.comments : null),
      reach: got?.reach ?? null,
      saved: got?.saved ?? null,
      shares: got?.shares ?? null,
      totalInteractions: got?.totalInteractions ?? null,
      views: got?.views ?? null,
      insightsRead: !!got,
    }
  })

  if (failedInsights) {
    notes.push(`${failedInsights} post(s) would not report insights — older media and stories support fewer metrics`)
  }

  const account: AccountFacts = {
    followers,
    following,
    reach28: acct?.reach ?? null,
    followersGained28: acct?.followerCount ?? null,
  }

  const report = buildReport(account, posts)
  return NextResponse.json({ ok: true, report, notes })
}

/** A reel reads back as VIDEO; media_product_type is the honest one. */
function kindOf(m: { mediaType?: string; productType?: string }): string {
  const product = (m.productType ?? '').toUpperCase()
  if (product === 'REELS') return 'reel'
  if (product === 'STORY') return 'story'
  const type = (m.mediaType ?? '').toUpperCase()
  if (type === 'VIDEO') return 'reel'
  if (type === 'CAROUSEL_ALBUM') return 'carousel'
  if (type === 'IMAGE') return 'photo'
  return 'post'
}

async function fetchProfile(igUserId: string, token: string) {
  const url =
    `https://graph.instagram.com/v23.0/${encodeURIComponent(igUserId)}` +
    `?fields=followers_count,follows_count&access_token=${encodeURIComponent(token)}`
  const res = await fetch(url, { cache: 'no-store' })
  const body = await res.json()
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`)
  return {
    followers: typeof body.followers_count === 'number' ? body.followers_count : null,
    following: typeof body.follows_count === 'number' ? body.follows_count : null,
  }
}

function reasonOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}
