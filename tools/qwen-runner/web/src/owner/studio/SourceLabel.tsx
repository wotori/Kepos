import type { Source } from '../../api/companion'
import { tr } from '../../i18n'

// Only display saved evidence. The active model may have changed, and a
// configured model need not have run when a graph took its local path.
function label(source?: Source) {
  switch (source?.kind) {
    case 'rules':
      return tr('Правила · без модели')
    case 'simulation':
      return tr('Симуляция без модели')
    case 'owner':
      return tr('Вручную')
    default:
      return tr('Источник неизвестен')
  }
}

export function SourceLabel({ source, proposal }: { source?: Source; proposal?: boolean }) {
  if (source?.kind !== 'model') return <span className="cp-source">{label(source)}</span>
  const prefix = source.requested ? tr('Запрошена модель') : proposal ? tr('Сохранить предложила модель') : ''
  const hint = source.requested ? tr('Провайдер не подтвердил, какая модель ответила.') : source.digest
  return (
    <span className="cp-source" title={hint}>
      {prefix && prefix + ' '}
      <bdi>{source.model}</bdi>
      {source.digest && ' · ' + source.digest.slice(0, 8)}
    </span>
  )
}
