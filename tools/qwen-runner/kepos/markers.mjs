// Notes and highlights are private. Older highlights saved the quote verbatim.
export const markerLabels = {
  note: 'Заметка',
  blue: 'Голубой',
  mint: 'Мятный',
  rose: 'Розовый',
}

/** @typedef {keyof typeof markerLabels} Marker */

/** @param {{marker?: Marker, text: string, quote: string}} item
 * @returns {Marker} */
export function markerOf(item) {
  if (item.marker && Object.hasOwn(markerLabels, item.marker)) return item.marker
  return item.text === item.quote ? 'blue' : 'note'
}
