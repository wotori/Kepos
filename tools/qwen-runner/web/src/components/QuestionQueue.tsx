import type { Threads } from '../state/threads'
import './question-queue.css'

type WaitingItem = ReturnType<Threads['waiting']>[number]

function label({ request, dependsOn }: WaitingItem) {
  if (!request.protocol) return request.file ? 'Ручная правка' : ''
  if (request.selection.mode === 'chat') return 'Чат'
  if (dependsOn !== undefined) return 'Агент · Файл из предыдущей задачи'
  return request.selection.target ? 'Агент · ' + request.selection.target.name : 'Агент'
}

// Render only the selected branch. The current reply keeps its own stop control.
export function QuestionQueue({ threads }: { threads: Threads }) {
  const { paused, busy, revision, uncertain } = threads.snapshot()
  const items = threads.waiting()
  if (!items.length && !uncertain) return null
  return (
    <section className="question-queue" aria-label="Очередь вопросов">
      {uncertain && (
        <>
          <small role="alert">
            Результат действия неизвестен. Сверьте историю и файл перед продолжением.
          </small>
          <button type="button" disabled={busy} onClick={threads.acknowledgeResult}>
            Результат проверен
          </button>
        </>
      )}
      {!!items.length && (
        <details key={revision}>
          <summary>
            <strong aria-live="polite">
              {paused ? 'На паузе' : 'В очереди'} · {items.length}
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
                  aria-label={'Убрать вопрос ' + (index + 1) + ' из очереди'}
                  title="Убрать из очереди"
                  onClick={() => threads.removeWaiting(item.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ol>
          <small>Оставьте вкладку открытой. Каждый ответ попадёт в историю беседы.</small>
        </details>
      )}
      {paused &&
        !uncertain &&
        (threads.firstNeedsFile() ? (
          <>
            <small>Первый вопрос требует недоступную версию файла.</small>
            <button type="button" disabled={busy} onClick={threads.clarifyFirst}>
              Уточнить вопрос
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={threads.resume}>
            Продолжить очередь
          </button>
        ))}
    </section>
  )
}
