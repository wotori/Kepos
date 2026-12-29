import { tr } from '../i18n'
import { useSyncExternalStore } from 'react'
import type { Summary } from '../api/owner'
import type { Threads } from '../state/threads'
import { ReflectionMeter, useReflectionTask } from './Reflection'

export function reflectionStatus(chat: Summary) {
  const topics = chat.topicSizes ?? []
  const remaining = Math.max(0, chat.questions - topics.reduce((n, size) => n + size, 0))
  const partial = topics.length > 0 && remaining > 0
  const complete = topics.length > 0 && !remaining
  const label = partial
    ? tr('Рефлексия · новых вопросов') + ' ' + remaining
    : complete
      ? tr('Рефлексия завершена · тем') + ' ' + topics.length
      : ''
  return { partial, complete, remaining, label }
}

export function ReflectionMark({ chat }: { chat: Summary }) {
  const { label, partial } = reflectionStatus(chat)
  return label ? (
    <span
      className="reflection-mark"
      data-partial={partial || undefined}
      role="img"
      title={label}
      aria-label={label}
    />
  ) : null
}

export type ReflectionTarget = { id: string; threads: Threads; model: string; allowMultiple: boolean }

export function ChatReflection({
  id,
  threads,
  model,
  allowMultiple,
  saving,
  running,
  setRunning,
}: ReflectionTarget & {
  saving: boolean
  running: boolean
  setRunning: (value: boolean) => void
}) {
  const { chats, activity } = useSyncExternalStore(threads.subscribe, threads.snapshot)
  const chat = chats.find((c) => c.id === id)
  const status = chat && reflectionStatus(chat)
  const busy = saving || activity.length > 0 || !chat || chat.questions < 2 || !!status?.complete
  const { run, stop, progress, error } = useReflectionTask({
    api: threads.api,
    id,
    model,
    allowMultiple,
    setRunning,
    busy,
    save: threads.refresh,
  })
  if (!chat || !status) return null
  const { partial, complete, remaining, label } = status
  if (running)
    return (
      <div className="chat-reflection">
        <ReflectionMeter {...{ progress, remaining, stop }} />
      </div>
    )
  const hint = complete
    ? label
    : chat.questions < 2
      ? tr('Нужно хотя бы два сохранённых вопроса.')
      : !model
        ? tr('Сначала выберите модель в чате.')
        : activity.length
          ? tr('Дождитесь, пока модель освободится.')
          : partial
            ? model + ' ' + tr('получит только новые вопросы и названия прежних тем.')
            : model + ' ' + tr('получит вопросы из всех веток и распределит их по темам.')
  return (
    <div className="chat-reflection">
      <div role="status">
        <ReflectionMark chat={chat} />
        {error || hint}
      </div>
      <button disabled={busy || !model} onClick={() => void run()}>
        {complete ? tr('Всё разобрано') : partial ? tr('Дополнить · +') + remaining : tr('Рефлексия')}
      </button>
    </div>
  )
}
