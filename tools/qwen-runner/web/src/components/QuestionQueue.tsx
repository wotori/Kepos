import type { Threads } from '../state/threads'
import './question-queue.css'

// Render only the selected branch. The current reply keeps its own stop control.
export function QuestionQueue({ threads }: { threads: Threads }) {
  const { paused, busy, revision } = threads.snapshot()
  const items = threads.waiting()
  if (!items.length) return null
  return (
    <section className="question-queue" aria-label="Очередь вопросов">
      <details key={revision}>
        <summary>
          <strong aria-live="polite">
            {paused ? 'На паузе' : 'В очереди'} · {items.length}
          </strong>
          <span>{items[0].question}</span>
        </summary>
        <ol>
          {items.map(({ id, question }, index) => (
            <li key={id}>
              <span>{question}</span>
              <button
                type="button"
                className="minor"
                aria-label={'Убрать вопрос ' + (index + 1) + ' из очереди'}
                title="Убрать из очереди"
                onClick={() => threads.removeWaiting(id)}
              >
                ×
              </button>
            </li>
          ))}
        </ol>
        <small>Оставьте вкладку открытой. Каждый ответ попадёт в историю беседы.</small>
      </details>
      {paused && (
        <button type="button" disabled={busy} onClick={threads.resume}>
          Продолжить очередь
        </button>
      )}
    </section>
  )
}
