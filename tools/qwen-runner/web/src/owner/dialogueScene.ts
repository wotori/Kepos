import type { DialogueScene, VoiceStyle } from '../api/owner'
import { tr } from '../i18n'
import ghosts from '../../../../kepos-core/scenes/ghosts.json' with { type: 'json' }
import island from '../../../../kepos-core/scenes/island.json' with { type: 'json' }
import seeds from '../../../../kepos-core/scenes/seeds.json' with { type: 'json' }
import raven from '../../../../kepos-core/scenes/raven.json' with { type: 'json' }
import fresco from '../../../../kepos-core/scenes/fresco.json' with { type: 'json' }
import silence from '../../../../kepos-core/scenes/silence.json' with { type: 'json' }
import promise from '../../../../kepos-core/scenes/promise.json' with { type: 'json' }
import copies from '../../../../kepos-core/scenes/copies.json' with { type: 'json' }
import digits from '../../../../kepos-core/scenes/digits.json' with { type: 'json' }
import chords from '../../../../kepos-core/scenes/chords.json' with { type: 'json' }
import printer from '../../../../kepos-core/scenes/printer.json' with { type: 'json' }
import trace from '../../../../kepos-core/scenes/trace.json' with { type: 'json' }
import pulse from '../../../../kepos-core/scenes/pulse.json' with { type: 'json' }
import echo from '../../../../kepos-core/scenes/echo.json' with { type: 'json' }

export const styles = {
  expressive: 'Эмоционально',
  concise: 'Лаконично',
  reflective: 'Вдумчиво',
  storyteller: 'Образно',
} as const satisfies Record<VoiceStyle, string>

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

type Question = { scene: DialogueScene; topic: string }
// Hidden cast members are editor-only. They never enter a scene export,
// validation, the model request or the saved conversation.
export type SceneDraft = Question & { reserve?: DialogueScene['participants'] }
export const castSizes = [2, 3, 4] as const

export function blankDraft(): SceneDraft {
  return {
    topic: '',
    scene: {
      participants: [
        { name: '', role: '' },
        { name: '', role: '' },
      ],
    },
  }
}

export function resizeCast(draft: SceneDraft, count: (typeof castSizes)[number]): SceneDraft {
  const members = [...draft.scene.participants, ...(draft.reserve ?? [])]
  while (members.length < count) members.push({ name: '', role: '' })
  return {
    topic: draft.topic,
    scene: { ...draft.scene, participants: members.slice(0, count) },
    reserve: members.slice(count),
  }
}

type Discipline = { name: Parameters<typeof tr>[0]; questions: Question[] }

// Keep the imports in the same portable format used by the terminal.
// Only the studio pairs a starting question with each cast.
export const scenarios: Discipline[] = [
  {
    name: 'Космология',
    questions: [
      { scene: ghosts, topic: 'Можем ли мы видеть одну галактику в двух концах неба?' },
      { scene: island, topic: 'Как открыть расширение Вселенной из последней видимой галактики?' },
    ],
  },
  {
    name: 'Наука',
    questions: [
      { scene: seeds, topic: 'Тысяча семян под одним динамиком — сколько это опытов?' },
      { scene: raven, topic: 'Как узнать, строит ли ворон планы на завтра?' },
    ],
  },
  {
    name: 'Искусство',
    questions: [
      { scene: fresco, topic: 'Как сохранить картину, которая должна исчезнуть?' },
      { scene: silence, topic: 'Кому принадлежит пауза перед последней нотой?' },
    ],
  },
  {
    name: 'Философия',
    questions: [
      { scene: promise, topic: 'Имеет ли вчерашний я право запретить мне передумать?' },
      { scene: copies, topic: 'Если я проснусь в двух телах, кто из нас исполнит обещание?' },
    ],
  },
  {
    name: 'Математика',
    questions: [
      { scene: digits, topic: 'Как часто натуральное число начинается с единицы?' },
      { scene: chords, topic: 'Получится ли 32, если продолжить ряд 1, 2, 4, 8, 16?' },
    ],
  },
  {
    name: 'Программирование',
    questions: [
      { scene: printer, topic: 'Как напечатать билет ровно один раз, если пропала связь?' },
      { scene: trace, topic: 'Что делать с ошибкой, которая исчезает при включении логов?' },
    ],
  },
  {
    name: 'Физика',
    questions: [
      { scene: pulse, topic: 'Можно ли сдвинуть закрытую коробку вспышкой света?' },
      { scene: echo, topic: 'Если обратить все скорости, соберётся ли разбитая чашка?' },
    ],
  },
  { name: 'Ада и Лев', questions: [{ scene: original, topic: '' }] },
]
export const opening = scenarios[0].questions[0]

const entries = scenarios.flatMap((group) =>
  group.questions.map(({ scene, topic }, index) => ({
    group,
    index,
    topic,
    key: JSON.stringify(cleanScene(scene)),
  })),
)

export function isPresetTopic(value: string) {
  return entries.some((entry) => entry.topic === value)
}

export function matchScene(scene: DialogueScene) {
  const serialized = JSON.stringify(cleanScene(scene))
  return entries.find((entry) => entry.key === serialized)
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
export function validTopic(value: string) {
  return !!value.trim() && line(value.trim(), 80)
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
        fields(p, ['name', 'role', 'goal', 'style', 'behavior']) &&
        (p.behavior === undefined ||
          (fields(p.behavior, ['drive', 'empathy', 'resolve', 'curiosity']) &&
            typeof p.behavior.drive === 'string' &&
            ['lead', 'learn', 'bond'].includes(p.behavior.drive) &&
            [p.behavior.empathy, p.behavior.resolve, p.behavior.curiosity].every(
              (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 100,
            ))) &&
        (p.style === undefined || (typeof p.style === 'string' && Object.hasOwn(styles, p.style))) &&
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
    participants: scene.participants.map(({ name, role, goal, style, behavior }) => ({
      name: name.trim().replace(/\s+/gu, ' ').normalize('NFC'),
      role: role.trim(),
      goal: goal?.trim() || undefined,
      ...(style && { style }),
      ...(behavior && { behavior }),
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
