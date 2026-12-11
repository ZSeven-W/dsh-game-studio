/**
 * One-click RomDeck (https://romdeck.com) submission & status-check integration.
 *
 * Uploads a project's self-contained `dist/index.html` (auto-building if missing)
 * plus optional `.studio/cover.jpg` and metadata directly to RomDeck's isolated
 * R2 staging sandbox (`POST /api/submissions/upload`), returning an instant
 * sandboxed preview link (`https://play.finiyang.com/preview/<key>/`) and a
 * live review status page (`https://romdeck.com/submit/?id=<id>&key=<key>`).
 */
import { readFile, stat } from 'node:fs/promises'
import { buildProject } from './build.ts'
import { writeState } from './assets.ts'
import { loadManifest, paths, type GameManifest } from './project.ts'
import { readJson, sha256, StudioError, writeJson } from './util.ts'

export const DEFAULT_ROMDECK_ENDPOINT = 'https://romdeck.com'
export const ROMDECK_MAX_HTML_BYTES = 8 * 1024 * 1024
export const ROMDECK_MAX_COVER_BYTES = 1536 * 1024
export const ROMDECK_STUDIO_VERSION = '0.1.0-rc.10'

export interface RomDeckSubmissionReceipt {
  id: number
  slug: string
  lookupKey: string
  status: string
  endpoint: string
  previewUrl: string
  statusUrl: string
  apiStatusUrl: string
  contentHash: string
  bundleBytes: number
  coverUploaded: boolean
  submittedAt: string
  reviewNote?: string | null
}

export interface SubmitRomDeckOptions {
  dir: string
  creatorName: string
  contact: string
  title?: string
  tagline?: string
  controls?: string
  orientation?: 'portrait' | 'landscape' | 'flex'
  dims?: '2d' | '3d'
  sourceUrl?: string
  note?: string
  rightsConfirmed: boolean
  endpoint?: string
  studioVersion?: string
  onApprove?: (notice: { en: string; zh: string }) => Promise<void>
  signal?: AbortSignal
}

function normalizeEndpoint(endpoint?: string): string {
  const raw = (endpoint || process.env.ROMDECK_API_BASE || DEFAULT_ROMDECK_ENDPOINT).trim()
  if (!/^https?:\/\/\S+$/u.test(raw)) {
    throw new StudioError(`Invalid RomDeck endpoint URL: ${raw}`, 'BAD_ENDPOINT')
  }
  return raw.replace(/\/+$/u, '')
}

function inferDims(manifest: GameManifest): '2d' | '3d' {
  if (manifest.template === 'voxel') return '3d'
  if (Array.isArray(manifest.runtime) && manifest.runtime.includes('three')) return '3d'
  return '2d'
}

function inferOrientation(manifest: GameManifest): 'portrait' | 'landscape' | 'flex' {
  if (manifest.orientation === 'landscape') return 'landscape'
  if (manifest.orientation === 'portrait') return 'portrait'
  return 'portrait'
}

async function readOptionalPublishedUrl(dir: string): Promise<string | undefined> {
  try {
    const pub = await readJson<{ url?: string }>(paths.published(dir))
    if (typeof pub?.url === 'string' && /^https:\/\/\S+$/u.test(pub.url.trim())) {
      return pub.url.trim()
    }
  } catch {
    // not published to GitHub Pages
  }
  return undefined
}

async function readOptionalCover(dir: string): Promise<{ bytes: Buffer; filename: string; contentType: string } | null> {
  const coverPath = paths.cover(dir)
  try {
    const info = await stat(coverPath)
    if (!info.isFile() || info.size === 0 || info.size > ROMDECK_MAX_COVER_BYTES) return null
    const bytes = await readFile(coverPath)
    return { bytes, filename: 'cover.jpg', contentType: 'image/jpeg' }
  } catch {
    return null
  }
}

async function ensureBuiltHtml(dir: string): Promise<Buffer> {
  try {
    return await readFile(paths.artifact(dir))
  } catch {
    const build = await buildProject(dir, 'Built for RomDeck submission')
    await writeState(dir, build)
    return readFile(build.artifact)
  }
}

export async function submitProjectToRomDeck(opts: SubmitRomDeckOptions) {
  const {
    dir,
    creatorName,
    contact,
    title,
    tagline,
    controls,
    orientation,
    dims,
    sourceUrl,
    note,
    rightsConfirmed,
    endpoint,
    studioVersion = ROMDECK_STUDIO_VERSION,
    onApprove,
    signal,
  } = opts

  const cleanCreator = String(creatorName || '').trim()
  const cleanContact = String(contact || '').trim()
  if (!cleanCreator || !cleanContact) {
    throw new StudioError(
      'Both `creatorName` (your name or @handle) and `contact` (@handle or email) are required to submit to RomDeck.',
      'MISSING_CREATOR',
    )
  }
  if (rightsConfirmed !== true) {
    throw new StudioError(
      'Ask the user to confirm rights ownership and non-exclusive RomDeck showcase hosting, then pass `rightsConfirmed: true`.',
      'RIGHTS_REQUIRED',
    )
  }

  const manifest = await loadManifest(dir)
  const finalTitle = (title || manifest.title || '').trim().slice(0, 80)
  if (!finalTitle) {
    throw new StudioError('Game title is missing in game.json and options.', 'MISSING_TITLE')
  }

  const finalOrientation = orientation && ['portrait', 'landscape', 'flex'].includes(orientation)
    ? orientation
    : inferOrientation(manifest)
  const finalDims = dims === '2d' || dims === '3d' ? dims : inferDims(manifest)
  const resolvedSourceUrl = (sourceUrl || (await readOptionalPublishedUrl(dir)) || '').trim()
  if (resolvedSourceUrl && !/^https:\/\/\S+$/u.test(resolvedSourceUrl)) {
    throw new StudioError('`sourceUrl` must be a valid https:// URL when provided.', 'BAD_SOURCE_URL')
  }

  const htmlBytes = await ensureBuiltHtml(dir)
  if (htmlBytes.byteLength === 0) {
    throw new StudioError('Built dist/index.html is empty.', 'EMPTY_BUILD')
  }
  if (htmlBytes.byteLength > ROMDECK_MAX_HTML_BYTES) {
    const mb = (htmlBytes.byteLength / (1024 * 1024)).toFixed(2)
    throw new StudioError(
      `Built dist/index.html is ${mb} MB, which exceeds RomDeck's 8.00 MB direct-upload limit.`,
      'BUNDLE_TOO_LARGE',
    )
  }

  const cover = await readOptionalCover(dir)
  const baseUrl = normalizeEndpoint(endpoint)
  const sizeMb = (htmlBytes.byteLength / (1024 * 1024)).toFixed(2)

  if (onApprove) {
    await onApprove({
      en: `Upload "${finalTitle}" (${sizeMb} MB self-contained HTML${cover ? ' + cover' : ''}) to RomDeck (${baseUrl}) for playtest review. Creators keep 100% copyright.`,
      zh: `将《${finalTitle}》（${sizeMb} MB 自包含 HTML${cover ? ' + 封面' : ''}）上传至 RomDeck 游盒（${baseUrl}）沙箱预览并进入试玩审核队列，创作者保留 100% 版权。`,
    })
  }

  const meta = {
    title: finalTitle,
    creator_name: cleanCreator.slice(0, 60),
    contact: cleanContact.slice(0, 120),
    orientation: finalOrientation,
    dims: finalDims,
    tagline: (tagline || manifest.style || '').trim().slice(0, 140),
    controls: (controls || '').trim().slice(0, 200),
    note: (note || '').trim().slice(0, 300),
    ...(resolvedSourceUrl ? { source_url: resolvedSourceUrl.slice(0, 500) } : {}),
    rights_confirmed: true,
    studio_version: studioVersion,
  }

  const form = new FormData()
  form.set('meta', JSON.stringify(meta))
  form.set('html', new Blob([new Uint8Array(htmlBytes)], { type: 'text/html; charset=utf-8' }), 'index.html')
  if (cover) {
    form.set('cover', new Blob([new Uint8Array(cover.bytes)], { type: cover.contentType }), cover.filename)
  }

  let res: Response
  try {
    res = await fetch(`${baseUrl}/api/submissions/upload`, {
      method: 'POST',
      headers: {
        'X-RomDeck-Client': `dsh-game-studio/${studioVersion}`,
      },
      body: form,
      signal,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError(`Failed to reach RomDeck upload API (${baseUrl}): ${msg}`, 'ROMDECK_NETWORK')
  }

  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || !payload || payload.ok !== true) {
    const code = typeof payload?.error === 'string' ? payload.error : `http_${res.status}`
    throw new StudioError(`RomDeck rejected submission (${res.status}): ${code}`, 'ROMDECK_REJECTED')
  }

  const receipt: RomDeckSubmissionReceipt = {
    id: Number(payload.id || 0),
    slug: String(payload.slug || ''),
    lookupKey: String(payload.lookup_key || ''),
    status: String(payload.status || 'pending'),
    endpoint: baseUrl,
    previewUrl: String(payload.preview_url || ''),
    statusUrl: String(payload.status_url || ''),
    apiStatusUrl: String(payload.api_status_url || ''),
    contentHash: String(payload.content_hash || sha256(htmlBytes)),
    bundleBytes: Number(payload.bundle_bytes || htmlBytes.byteLength),
    coverUploaded: Boolean(payload.cover_uploaded ?? Boolean(cover)),
    submittedAt: new Date().toISOString(),
  }

  await writeJson(paths.romdeck(dir), receipt)

  return {
    project: dir,
    duplicate: Boolean(payload.duplicate),
    ...receipt,
  }
}

export async function checkRomDeckSubmission(dir: string, options: { endpoint?: string; signal?: AbortSignal } = {}) {
  let saved: RomDeckSubmissionReceipt
  try {
    saved = await readJson<RomDeckSubmissionReceipt>(paths.romdeck(dir))
  } catch {
    throw new StudioError(
      'This game has not been submitted to RomDeck yet (.studio/romdeck.json not found).',
      'NO_SUBMISSION',
    )
  }
  const baseUrl = normalizeEndpoint(options.endpoint || saved.endpoint)
  const url = `${baseUrl}/api/submissions?id=${encodeURIComponent(String(saved.id))}&key=${encodeURIComponent(saved.lookupKey)}`
  let res: Response
  try {
    res = await fetch(url, { method: 'GET', signal: options.signal })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new StudioError(`Failed to check RomDeck status (${baseUrl}): ${msg}`, 'ROMDECK_NETWORK')
  }
  const payload = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; submission?: Record<string, unknown> } | null
  if (!res.ok || !payload?.ok || !payload.submission) {
    const code = payload?.error || `http_${res.status}`
    throw new StudioError(`RomDeck status check failed (${res.status}): ${code}`, 'ROMDECK_STATUS_FAILED')
  }
  const sub = payload.submission
  const updated: RomDeckSubmissionReceipt = {
    ...saved,
    status: String(sub.status || saved.status),
    reviewNote: typeof sub.review_note === 'string' ? sub.review_note : null,
    previewUrl: typeof sub.preview_url === 'string' ? sub.preview_url : saved.previewUrl,
  }
  await writeJson(paths.romdeck(dir), updated)
  return {
    project: dir,
    ...updated,
    createdAt: sub.created_at ?? null,
  }
}
