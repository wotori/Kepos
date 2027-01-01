import type { Companion, CompanionResult } from '../../api/companion'
import { tr } from '../../i18n'
import { useLab, type Send } from './Lab'

type Item = { id: string; name: string; revision: number }
type Props = {
  data: CompanionResult
  person?: Companion | null
  busy: boolean
  send: Send
  close: () => void
}
export function CompanionArchive({ data, person, busy, send, close }: Props) {
  const { bind, attach } = useLab()
  async function move(item: Item, restore: boolean) {
    const prompt = restore ? tr('Вернуть спутника в каталог?') : tr('Перенести спутника в архив?')
    if (!window.confirm(prompt + '\n' + item.name)) return
    if ((await send({ op: 'archive', ...item, restore, confirm: true })) && !restore) {
      bind(item.id)
      attach(item.id)
    }
  }
  return (
    <section className="cp-shell cp-start">
      <div style={{ margin: 'auto', width: 'min(100%, 520px)' }}>
        <h4>{tr('Архив спутников')}</h4>
        <p>{tr('В архиве сохраняются характер, история и память. Спутник освобождает место в каталоге.')}</p>
        {person && (
          <div className="sg-actions">
            <strong>{person.config.name}</strong>
            <button
              disabled={busy}
              onClick={() =>
                void move({ id: person.id, name: person.config.name, revision: person.revision }, false)
              }
            >
              {tr('Перенести в архив')}
            </button>
          </div>
        )}
        <hr />
        {!data.archived?.length && <p>{tr('В архиве пока нет спутников.')}</p>}
        {!!data.archiveUnavailable && (
          <p>
            {tr('Недоступные базы спутников пропущены')} · {data.archiveUnavailable}
          </p>
        )}
        {data.archived?.map((item) => (
          <div key={item.id} className="sg-actions">
            <span>{item.name}</span>
            <button disabled={busy} onClick={() => void move(item, true)}>
              {tr('Вернуть в каталог')}
            </button>
          </div>
        ))}
        <div className="sg-actions">
          <button className="sg-primary" disabled={busy} onClick={close}>
            {tr('Закрыть')}
          </button>
        </div>
      </div>
    </section>
  )
}
