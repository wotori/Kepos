import type { Graph, GraphNode, NodeDefinition } from '../../api/studio'
import { tr } from '../../i18n'

export function nodeTitle(kind: string) {
  const names: Record<string, string> = {
    'memory.read': tr('Вспомнить'),
    'chat.reply': tr('Ответить'),
    'memory.propose': tr('Предложить запись'),
    'owner.approval': tr('Спросить владельца'),
    'memory.write': tr('Запомнить'),
    'branch.contains': tr('Условие'),
    'loop.limit': tr('Повтор'),
    'npc.guide': tr('Задать направление'),
    'npc.wait': tr('Пауза после хода'),
    'npc.restore': tr('Восстановить встречу'),
    'npc.observe': tr('Ход игрока'),
    'npc.prepare': tr('Собрать контекст'),
    'npc.decide': tr('Выбрать действие'),
    'npc.validate': tr('Проверить решение'),
    'npc.rules': tr('Локальные правила'),
    'npc.commit': tr('Применить решение'),
    'npc.save': tr('Сохранить встречу'),
    'file.bind': tr('Выбрать файл'),
    'file.draft': tr('Подготовить правку'),
    'file.verify': tr('Проверить файл'),
    'file.probe': tr('Пробный запуск'),
    'file.compare': tr('Сверить результат'),
    'file.receipt': tr('Итог проверки'),
    end: tr('Завершить'),
  }
  return names[kind] ?? kind
}

export function portTitle(outcome: string) {
  const outcomes: Record<string, string> = {
    ready: tr('Готово'),
    seen: tr('Учтено'),
    applied: tr('Применено'),
    ok: tr('Найдено'),
    empty: tr('Пусто'),
    unavailable: tr('Недоступно'),
    delivered: tr('Ответ получен'),
    candidate: tr('Есть предложение'),
    none: tr('Без записи'),
    approved: tr('Одобрено'),
    declined: tr('Отклонено'),
    expired: tr('Срок истёк'),
    saved: tr('Сохранено'),
    already_saved: tr('Уже сохранено'),
    conflict: tr('Конфликт'),
    yes: tr('Да'),
    no: tr('Нет'),
    again: tr('Повторить'),
    done: tr('Готово'),
    failed: tr('Ошибка'),
    online: tr('В сети'),
    offline: tr('Офлайн'),
    chosen: tr('Выбрано'),
    started: tr('Запуск'),
    finished: tr('Выполнено'),
    waiting: tr('Ожидание'),
  }
  return Object.hasOwn(outcomes, outcome) ? outcomes[outcome] : outcome
}

export function newNode(definition: NodeDefinition, nodes: GraphNode[]): GraphNode {
  const { kind, params } = definition
  let index = 1
  const base = kind.replaceAll('.', '-')
  while (nodes.some((n) => n.id === base + index)) index++
  return {
    id: base + index,
    kind,
    ...(params.includes('limit') && { limit: kind === 'loop.limit' ? 2 : 4 }),
    ...(kind === 'chat.reply' && { prompt: 'assistant.v1' }),
    ...(params.includes('text') && { text: '' }),
    ...(kind === 'memory.propose' && { source: 'current_user_turn' as const }),
  }
}

export function connect(graph: Graph, id: string, outcome: string, target: string): Graph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (n.id !== id) return n
      const next = { ...n.next }
      if (target) next[outcome] = target
      else delete next[outcome]
      return { ...n, next }
    }),
  }
}

export function withoutNode(graph: Graph, id: string): Graph {
  const nodes = graph.nodes
    .filter((n) => n.id !== id)
    .map((n) =>
      n.next
        ? { ...n, next: Object.fromEntries(Object.entries(n.next).filter(([, target]) => target !== id)) }
        : n,
    )
  return { ...graph, entry: graph.entry === id ? (nodes[0]?.id ?? '') : graph.entry, nodes }
}

// Import is a local, non-executing operation. The host also validates semantics
// before publication and before every test. Do not retain unrelated JSON fields.
export function readGraph(text: string, catalog: NodeDefinition[]): Graph {
  const bad = () => new Error(tr('Проверьте формат и типы узлов в файле.'))
  if (text.length > 131072) throw bad()
  const data = JSON.parse(text)
  const id = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(v)
  const only = (obj: unknown, keys: string[]) =>
    !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k))
  if (
    !only(data, ['format', 'on', 'id', 'revision', 'entry', 'budget', 'nodes']) ||
    data.format !== 'kepos.graph/1' ||
    !['owner.message', 'npc.turn'].includes(data.on) ||
    !id(data.id) ||
    !id(data.entry) ||
    !Number.isSafeInteger(data.revision) ||
    !only(data.budget, ['steps', 'modelCalls', 'tokens', 'seconds']) ||
    !Number.isInteger(data.budget.steps) ||
    !Number.isInteger(data.budget.modelCalls) ||
    !Object.values(data.budget).every(Number.isSafeInteger) ||
    !Array.isArray(data.nodes) ||
    !data.nodes.length ||
    data.nodes.length > 32
  )
    throw bad()
  const seen = new Set()
  for (const node of data.nodes) {
    if (!node || !id(node.id) || seen.has(node.id)) throw bad()
    seen.add(node.id)
    const def = catalog.find((c) => c.on === data.on && c.kind === node.kind)
    if (
      !def ||
      !only(node, ['id', 'kind', 'next', 'limit', 'prompt', 'source', 'text']) ||
      (node.next !== undefined && (!only(node.next, def.outcomes) || !Object.values(node.next).every(id))) ||
      (node.limit !== undefined && !Number.isInteger(node.limit)) ||
      [node.prompt, node.text, node.source].some(
        (t) => t !== undefined && (typeof t !== 'string' || t.length > 8192),
      )
    )
      throw bad()
  }
  return data
}
// Incoming JSON may reorder keys. Node order is significant for the editor.
export function graphKey(graph?: Graph) {
  return JSON.stringify(graph, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
}
export function exportGraph(graph: Graph) {
  downloadGraph(graph, graph.id + '.graph.json')
}
export function downloadGraph(graph: object, filename: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(graph, null, 2) + '\n'], { type: 'application/json' }),
  )
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
