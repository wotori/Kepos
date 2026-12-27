// Notes and highlights are private. Older highlights saved the quote verbatim.
export const markerLabels = {
  note: 'Заметка',
  red: 'Красный',
  orange: 'Оранжевый',
  yellow: 'Жёлтый',
  green: 'Зелёный',
  mint: 'Мятный',
  blue: 'Голубой',
  indigo: 'Синий',
  violet: 'Фиолетовый',
  rose: 'Розовый',
}

/** @typedef {keyof typeof markerLabels} Marker */
export const thoughtColors = /** @type {Exclude<Marker,'note'>[]} */ (
  Object.keys(markerLabels).filter(key=>key!=='note')
)

/** @param {{marker?: Marker, text: string, quote: string}} item
 * @returns {Marker} */
export function markerOf(item) {
  if (item.marker && Object.hasOwn(markerLabels, item.marker)) return item.marker
  return item.text === item.quote ? 'blue' : 'note'
}
