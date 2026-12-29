// UI and model budgets count UTF-16 units. Keep a complete Unicode scalar
// at a cut without altering the source string or shifting annotation offsets.
export function excerpt(text, limit) {
  const split =
    text.length > limit && /[\uD800-\uDBFF]/.test(text[limit - 1]) && /[\uDC00-\uDFFF]/.test(text[limit])
  return text.slice(0, split ? limit - 1 : limit)
}
