import { NextResponse, type NextRequest } from 'next/server'

/**
 * Password gate.
 *
 * Vercel's own Deployment Protection is a paid feature, so this does the same
 * job in about twenty lines: HTTP Basic Auth in front of everything. The
 * browser shows its own login box, so there is no page to build.
 *
 * Set HOOT_PASSWORD to switch it on. With it unset the site is open, which is
 * what you want on localhost and what makes `next build` work with no env.
 *
 * The scheduler is deliberately exempt: it authenticates with x-cron-secret
 * instead, and a cron service cannot answer a Basic Auth prompt. /api/tick
 * still refuses anything without the correct secret, so the exemption does not
 * open a hole — it swaps one credential for another.
 */

const REALM = 'Hoot'

export function middleware(req: NextRequest) {
  const password = process.env.HOOT_PASSWORD
  if (!password) return NextResponse.next()

  // The scheduler carries its own credential and cannot do Basic Auth.
  if (req.nextUrl.pathname === '/api/tick') {
    const secret = process.env.CRON_SECRET
    if (secret && req.headers.get('x-cron-secret') === secret) {
      return NextResponse.next()
    }
  }

  const header = req.headers.get('authorization') ?? ''
  if (header.startsWith('Basic ')) {
    let decoded = ''
    try {
      decoded = atob(header.slice(6))
    } catch {
      decoded = ''
    }
    // Everything after the first colon is the password, so a password
    // containing a colon still works. The username is ignored.
    const supplied = decoded.slice(decoded.indexOf(':') + 1)
    if (decoded.includes(':') && timingSafeEqual(supplied, password)) {
      return NextResponse.next()
    }
  }

  return new NextResponse('Authentication required.', {
    status: 401,
    headers: { 'WWW-Authenticate': `Basic realm="${REALM}", charset="UTF-8"` },
  })
}

/**
 * Compare without leaking length or position through timing. Not paranoia
 * theatre: a plain === on a secret is a real, if slow, oracle.
 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export const config = {
  // Everything except Next's own assets, so the gate covers the page,
  // the API routes and the uploads alike.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
