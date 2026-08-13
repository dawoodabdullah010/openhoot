import { handleUpload, type HandleUploadBody } from '@vercel/blob/client'
import { NextResponse } from 'next/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Hands the browser a short-lived token so it can upload STRAIGHT to Blob
 * storage, without the file passing through this function.
 *
 * Why: Vercel caps a serverless request body at 4.5MB. Uploading through the
 * function worked on localhost, where no such limit exists, and failed in
 * production with `413 FUNCTION_PAYLOAD_TOO_LARGE` for anything larger — which
 * is every real reel. Nothing appeared in the queue because the post was never
 * created; the upload died first.
 *
 * The browser now talks to Blob directly, so file size is bounded by Blob's
 * own limit rather than by the function's.
 */
export async function POST(request: Request) {
  const token = process.env.BLOB_READ_WRITE_TOKEN
  if (!token) {
    return NextResponse.json(
      {
        ok: false,
        error:
          'BLOB_READ_WRITE_TOKEN is not set, so there is nowhere to put the file. Create a Blob store in the Vercel dashboard, add the token, and redeploy.',
        missingEnv: 'BLOB_READ_WRITE_TOKEN',
      },
      { status: 503 },
    )
  }

  const body = (await request.json()) as HandleUploadBody

  try {
    const result = await handleUpload({
      body,
      request,
      token,
      onBeforeGenerateToken: async () => ({
        // Meta fetches the media from this URL on its own servers, so it has
        // to be public. There is no private option Instagram can read.
        addRandomSuffix: true,
        allowedContentTypes: [
          'video/mp4',
          'video/quicktime',
          'image/jpeg',
          'image/png',
        ],
        maximumSizeInBytes: 500 * 1024 * 1024,
      }),
      // Fired by Blob after the upload finishes. Nothing to do — the queue
      // entry is created separately by /api/posts once the URL is known.
      onUploadCompleted: async () => {},
    })

    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    )
  }
}
