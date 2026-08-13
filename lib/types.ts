/**
 * Hoot — shared contract.
 *
 * Every other module builds against this file. Do not change a signature here
 * without saying so; three modules are written against it in parallel.
 */

export type PostStatus =
  | 'queued'      // waiting for its time
  | 'publishing'  // a tick has claimed it; container being made/polled
  | 'posted'      // live on Instagram
  | 'failed'      // gave up; `error` says why

/** Probed live against a real account — all three are accepted by v23.0. */
export type MediaType = 'REELS' | 'IMAGE' | 'STORIES'

export interface ScheduledPost {
  id: string
  /** Public URL Meta will cURL. It cannot be a local path. */
  mediaUrl: string
  mediaType: MediaType
  caption: string
  /**
   * Reel cover. Two ways, both verified against the live API:
   *  - `thumbOffset` — milliseconds into the video to freeze as the cover
   *  - `coverUrl`    — a public image URL to use instead
   * Supply at most one. Meta ignores both for IMAGE and STORIES.
   */
  thumbOffset?: number
  coverUrl?: string
  /** Epoch ms. Due when Date.now() >= scheduledFor. */
  scheduledFor: number
  status: PostStatus
  /** Instagram container id, once created. */
  containerId?: string
  /** Instagram media id, once published. */
  mediaId?: string
  /** Human-readable reason for `failed`. */
  error?: string
  /** How many ticks have tried this. Used to give up rather than loop forever. */
  attempts: number
  createdAt: number
  postedAt?: number
}

/**
 * Storage is an interface so tests run against memory and prod runs against
 * Vercel Blob. Nothing outside lib/store.ts may know which is in use.
 */
export interface Store {
  list(): Promise<ScheduledPost[]>
  /** Write these posts. Does NOT delete anything absent from the list. */
  save(posts: ScheduledPost[]): Promise<void>
  /** Write exactly one post. The safe way to add or update. */
  upsert(post: ScheduledPost): Promise<void>
  /** Delete one post by id. The only thing that removes anything. */
  remove(id: string): Promise<void>
}

/** Result of one tick, returned by the API route so failures are visible. */
export interface TickResult {
  ok: boolean
  checked: number
  published: number
  failed: number
  skipped: number
  log: string[]
  ms: number
}

export const MAX_ATTEMPTS = 3
export const CAPTION_MAX_BYTES = 2200
