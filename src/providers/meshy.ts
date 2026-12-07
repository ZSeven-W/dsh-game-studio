import { setTimeout as delay } from 'node:timers/promises'
import pkg from '../../package.json' with { type: 'json' }
import { StudioError } from '../util.ts'

const API = 'https://api.meshy.ai/openapi/v2'
const USER_AGENT = `dsh-game-studio/${pkg.version}`
export const MESHY_MODEL = 'latest'
export const MESHY_CREDITS = 30
export const MESHY_TIMEOUT_MS = 5 * 60_000

export function requireMeshyPrompt(value: unknown): string {
  const prompt = typeof value === 'string' ? value.trim() : ''
  if (!prompt || Array.from(prompt).length > 800) {
    throw new StudioError('Describe the 3D model in 1–800 characters.', 'BAD_PROMPT')
  }
  return prompt
}

function retryDelay(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 5_000
}

export async function meshyGenerate(prompt: string, apiKey: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(MESHY_TIMEOUT_MS)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = { Authorization: `Bearer ${apiKey}`, 'User-Agent': USER_AGENT }
  let taskId: string | undefined
  try {
    const submitted = await fetch(`${API}/text-to-3d`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal: requestSignal, redirect: 'error',
      body: JSON.stringify({
        prompt: requireMeshyPrompt(prompt), ai_model: MESHY_MODEL, should_texture: true,
        texture_model: 'meshy-7', target_formats: ['glb'],
      }),
    })
    if (!submitted.ok) throw new StudioError(`Meshy rejected the request (HTTP ${submitted.status}).`, 'PROVIDER')
    const { id } = await submitted.json()
    if (typeof id !== 'string' || !/^[\w-]+$/u.test(id)) {
      throw new StudioError('Meshy did not return a task ID.', 'PROVIDER')
    }
    taskId = id
    let wait = retryDelay(submitted)

    for (;;) {
      await delay(wait, undefined, { signal: requestSignal })
      const response = await fetch(`${API}/tasks/${taskId}`, { headers, signal: requestSignal, redirect: 'error' })
      if (!response.ok) throw new StudioError(`Meshy task ${taskId} could not be read (HTTP ${response.status}).`, 'PROVIDER')
      const task = await response.json()
      if (task.status === 'SUCCEEDED') {
        const glb = task.output?.model_urls?.glb
        const url = typeof glb === 'string' && URL.canParse(glb) ? new URL(glb) : null
        if (url?.protocol !== 'https:') {
          throw new StudioError(`Meshy task ${taskId} did not return a GLB download.`, 'PROVIDER')
        }
        const download = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: requestSignal, redirect: 'error' })
        if (!download.ok) throw new StudioError(`Meshy task ${taskId} GLB download failed (HTTP ${download.status}).`, 'PROVIDER')
        const data = Buffer.from(await download.arrayBuffer())
        if (data.length < 12 || data.toString('ascii', 0, 4) !== 'glTF' || data.readUInt32LE(8) !== data.length) {
          throw new StudioError(`Meshy task ${taskId} returned an invalid GLB.`, 'PROVIDER')
        }
        return { taskId, status: 'SUCCEEDED' as const, data }
      }
      if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') {
        throw new StudioError(`Meshy task ${taskId} did not succeed (${task.status === 'CANCELED' ? 'canceled' : 'failed'}).`, 'PROVIDER')
      }
      wait = retryDelay(response)
    }
  } catch (error) {
    if (error instanceof StudioError) throw error
    if (signal?.aborted) throw signal.reason
    const task = taskId ? ` (task ${taskId})` : ''
    throw new StudioError(timeout.aborted ? `Meshy timed out${task}.` : `Could not complete the Meshy request${task}.`, 'PROVIDER')
  }
}
