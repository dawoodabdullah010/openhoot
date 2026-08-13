import type { Metadata, Viewport } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'Hoot — schedule Instagram posts from your own server',
  description:
    'A self-hosted Instagram post scheduler. Pick a file, write a caption, set a time; a cron tick publishes it through the Instagram Graph API. No seat pricing, no middleman holding your token.',
  applicationName: 'Hoot',
  robots: { index: false, follow: false },
}

/* The ground colour is declared twice on purpose: `themeColor` paints the
   browser chrome on mobile so the page does not sit in a white letterbox
   above the fold. Values match --ground in globals.css. */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f4f3f0' },
    { media: '(prefers-color-scheme: dark)', color: '#121110' },
  ],
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
