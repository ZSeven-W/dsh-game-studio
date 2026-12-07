import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { loadManifest, paths } from './project.ts'
import { meshyGenerate, MESHY_CREDITS, MESHY_MODEL, requireMeshyPrompt } from './providers/meshy.ts'
import { resolveInside, shortId, StudioError, writeFileAtomic } from './util.ts'

export const MESHY_TOOL = 'game_studio_generate_model'
export const MESHY_DESCRIPTION = 'Export one textured GLB model from text with Meshy. This costs '
  + `about ${MESHY_CREDITS} Meshy credits and sends the prompt to Meshy. Saves the model under the project's export/ folder `
  + 'for use in an external 3D editor or engine; does not replace a sprite or change the game.'

export async function exportMeshyModel(
  dir: string,
  input: unknown,
  apiKey: string | undefined,
  approve: () => void | Promise<void>,
  signal?: AbortSignal,
) {
  const prompt = requireMeshyPrompt(input)
  await loadManifest(dir)
  if (!apiKey?.trim()) throw new StudioError('Set MESHY_API_KEY to use Meshy 3D generation.', 'NO_KEY')
  await approve()
  const exportDir = paths.exportDir(dir)
  await mkdir(exportDir, { recursive: true })
  const target = resolveInside(await realpath(dir), join(await realpath(exportDir), `meshy-${shortId()}.glb`))
  const { taskId, status, data } = await meshyGenerate(prompt, apiKey.trim(), signal)
  await writeFileAtomic(target, data)
  return { project: dir, file: target, bytes: data.length, provider: 'meshy', model: MESHY_MODEL, taskId, status }
}
