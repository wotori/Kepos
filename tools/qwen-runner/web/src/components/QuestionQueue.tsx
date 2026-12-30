import { tr } from '../i18n'
import type { Threads } from '../state/threads'
import { QueueControls, QueueEditor } from './QueueControls'
import './question-queue.css'

type WaitingItem = ReturnType<Threads['waiting']>[number]

function label({ request, dependsOn }: WaitingItem) {
  if (!request.protocol) return request.file ? tr('Ручная правка') : tr('Чат')
  if (request.selection.mode === 'chat') return tr('Чат')
  if (dependsOn !== undefined) return tr('Агент · Файл из предыдущей задачи')
  return request.selection.target ? tr('Агент ·') + ' ' + request.selection.target.name : tr('Агент')
}

// Render only the selected branch. The current reply keeps its own stop control.
export function QuestionQueue({ threads }: { threads: Threads }) {
  const { paused, busy, revision, uncertain } = threads.snapshot()
  const items = threads.waiting()
  const editing = items.some((item) => item.editDraft !== undefined)
  if (!items.length && !uncertain) return null
  return (
    <section className="question-queue" aria-label={tr('Очередь вопросов')}>
      {uncertain && (
        <>
          <small role="alert">
            {tr('Результат действия неизвестен. Сверьте историю и файл перед продолжением.')}
          </small>
          <button type="button" disabled={busy} onClick={threads.acknowledgeResult}>
            {tr('Результат проверен')}
          </button>
        </>
      )}
      {!!items.length && (
        <details key={revision}>
          <summary>
            <strong aria-live="polite">
              {paused ? tr('На паузе') : tr('В очереди')} · {items.length}
            </strong>
            <span>
              {label(items[0]) && label(items[0]) + ' · '}
              {items[0].question}
            </span>
          </summary>
          <ol>
            {items.map((item, index) => (
              <li key={item.id}>
                {item.editDraft !== undefined ? (
                  <QueueEditor
                    value={item.editDraft}
                    change={(value) => threads.draftWaiting(item.id, value)}
                    save={() => threads.saveWaiting(item.id)}
                    cancel={() => threads.draftWaiting(item.id)}
                  />
                ) : (
                  <>
                    <div className="queue-question">
                      <small>{label(item)}</small>
                      <span>{item.question}</span>
                    </div>
                    <QueueControls
                      index={index}
                      disabled={editing}
                      edit={() => threads.draftWaiting(item.id, item.question)}
                      up={
                        index > 0 && item.dependsOn !== items[index - 1].id
                          ? () => threads.moveWaiting(item.id, -1)
                          : undefined
                      }
                      down={
                        index + 1 < items.length && items[index + 1].dependsOn !== item.id
                          ? () => threads.moveWaiting(item.id, 1)
                          : undefined
                      }
                      discard={
                        !items.some((next) => next.dependsOn === item.id)
                          ? () => threads.removeWaiting(item.id)
                          : undefined
                      }
                    />
                  </>
                )}
              </li>
            ))}
          </ol>
          <small>{tr('Оставьте вкладку открытой. Каждый ответ попадёт в историю беседы.')}</small>
        </details>
      )}
      {paused && editing && <small role="status">{tr('Завершите правку и продолжите очередь.')}</small>}
      {paused &&
        !uncertain &&
        !editing &&
        (threads.firstNeedsFile() ? (
          <>
            <small>{tr('Первый вопрос требует недоступную версию файла.')}</small>
            <button type="button" disabled={busy} onClick={threads.clarifyFirst}>
              {tr('Уточнить вопрос')}
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={threads.resume}>
            {tr('Продолжить очередь')}
          </button>
        ))}
    </section>
  )
}
