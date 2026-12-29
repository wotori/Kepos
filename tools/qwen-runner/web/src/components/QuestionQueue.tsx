import { tr } from '../i18n'
import type { Threads } from '../state/threads'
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
                <div>
                  {label(item) && <small>{label(item)}</small>}
                  <span>{item.question}</span>
                </div>
                <button
                  type="button"
                  className="minor"
                  aria-label={tr('Убрать вопрос') + ' ' + (index + 1) + ' ' + tr('из очереди')}
                  title={tr('Убрать из очереди')}
                  onClick={() => threads.removeWaiting(item.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ol>
          <small>{tr('Оставьте вкладку открытой. Каждый ответ попадёт в историю беседы.')}</small>
        </details>
      )}
      {paused &&
        !uncertain &&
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
