import type { DialogueScene } from '../api/owner'
import { tr } from '../i18n'
import courtyard from '../../../../kepos-core/scenes/courtyard.json' with { type: 'json' }
import train from '../../../../kepos-core/scenes/train.json' with { type: 'json' }
import expedition from '../../../../kepos-core/scenes/expedition.json' with { type: 'json' }

export const original: DialogueScene = {
  participants: [
    {
      name: 'Ада',
      role: 'Исследовательница, ищет неожиданные связи',
      goal: 'Предложить гипотезу и уточнить её вместе с собеседником',
    },
    {
      name: 'Лев',
      role: 'Скептик, любит мысленные эксперименты',
      goal: 'Проверить идею на конкретном примере',
    },
  ],
}

export function scenarios() {
  return [
    { name: tr('Ада и Лев'), scene: original, topic: '' },
    { name: tr('Ночной поезд'), scene: train, topic: 'Можно ли вернуться домой?' },
    { name: tr('Соседи'), scene: courtyard, topic: 'Что делать с мастерской в подвале?' },
    { name: tr('Экспедиция'), scene: expedition, topic: 'Что отправить последним рейсом?' },
  ]
}

// Files contain only the cast and setting. Never accept model, endpoint,
// history, tool instructions or launch options as additional fields.
function fields(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  )
}
function line(value: unknown, max: number) {
  return (
    typeof value === 'string' &&
    [...value].length <= max &&
    !/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(value)
  )
}
export function parseScene(text: string): DialogueScene {
  const data: unknown = JSON.parse(text)
  if (
    !fields(data, ['participants', 'setting']) ||
    (data.setting !== undefined && !line(data.setting, 240)) ||
    !Array.isArray(data.participants) ||
    data.participants.length < 2 ||
    data.participants.length > 4 ||
    !data.participants.every(
      (p) =>
        fields(p, ['name', 'role', 'goal']) &&
        line(p.name, 24) &&
        line(p.role, 120) &&
        (p.goal === undefined || line(p.goal, 120)),
    )
  )
    throw Error('scene')
  const scene = cleanScene(data as DialogueScene)
  if (sceneIssue(scene)) throw Error('scene')
  return scene
}

export function cleanScene(scene: DialogueScene): DialogueScene {
  return {
    setting: scene.setting?.trim() || undefined,
    participants: scene.participants.map(({ name, role, goal }) => ({
      name: name.trim().replace(/\s+/gu, ' ').normalize('NFC'),
      role: role.trim(),
      goal: goal?.trim() || undefined,
    })),
  }
}

export function sceneIssue(scene: DialogueScene) {
  const names = new Set<string>()
  for (const { name, role, goal } of scene.participants) {
    if (!name || !role) return tr('Заполните имя и роль каждого собеседника.')
    if (!line(name, 24) || !/\p{L}/u.test(name) || !/^[\p{L}\p{N} .’'·-]+$/u.test(name))
      return tr('Проверьте имя. Используйте буквы, цифры, пробел, точку, дефис или апостроф.')
    if (names.has(name.toLowerCase())) return tr('Дайте собеседникам разные имена.')
    names.add(name.toLowerCase())
    if (!line(role, 120) || !line(goal ?? '', 120)) return tr('Проверьте роль и цель собеседника.')
  }
  if (!line(scene.setting ?? '', 240)) return tr('Проверьте описание обстановки.')
}

export function downloadScene(scene: DialogueScene) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(scene, null, 2) + '\n'], { type: 'application/json' }),
  )
  link.href = url
  link.download = 'kepos.scene.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
