import { readFile } from 'node:fs/promises'
import { createRoom, ollama } from './space-host.mjs'

const [, , binary, model] = process.argv
if (!binary || !model) throw new Error('Usage: node demo.mjs <kepos-npc binary> <ollama model>')
const scene = JSON.parse(await readFile(new URL('./scene.json', import.meta.url), 'utf8'))
const room = await createRoom({ binary, scene, infer: ollama(model) })
try {
  const first = await room.turn(0, 'С берега слышны три коротких сигнала.')
  console.log(first)
  console.log(await room.turn(first.event.interaction.target))
} finally {
  room.dispose()
}
