// Called only by the provider's preflight counter. An adjustment may
// remove context from a view, never replace the task, diagnostic or source.
import { CoreTransportError } from '../core-transport.mjs'

const ensure = (ok) => {
  if (!ok) throw new CoreTransportError()
}
const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
const prefix = (full, short) =>
  typeof short === 'string' && (!short || full === short || full.startsWith(short + '\n'))

export function compactEdit(request, inputs, steps, repairs, report) {
  const { revision } = inputs
  let before = inputs.window
  let content = JSON.stringify(inputs)
  const optional = inputs.memory?.recent || inputs.memory?.visited
  if (before.start === before.end && !before.outline && !optional) return
  return async (level) => {
    const state = await request({ type: 'compact_edit', revision, steps, repairs, level })
    const { window, changes } = state
    ensure(
      state.type === 'reduced_edit' &&
        state.revision === revision &&
        state.steps === steps &&
        state.repairs === repairs &&
        state.level === level &&
        Array.isArray(changes) &&
        changes.length === revision &&
        changes.every((at) => Number.isSafeInteger(at) && at >= 1 && at <= 16384),
    )
    ensure(
      window &&
        Number.isSafeInteger(window.start) &&
        Number.isSafeInteger(window.end) &&
        window.lines === before.lines &&
        window.start >= before.start &&
        window.end <= before.end &&
        window.start <= window.end &&
        prefix(before.outline, window.outline),
    )
    const text = lines(before.text)
      .slice(window.start - before.start, window.end - before.start + 1)
      .join('')
    ensure(text && window.text === text)
    if (
      !(level === 1 && optional) &&
      before.start === window.start &&
      before.end === window.end &&
      before.outline === window.outline
    )
      return content
    report(window)
    before = window
    const reduced = {
      ...inputs,
      window: { start: window.start, end: window.end, lines: window.lines, text, outline: window.outline },
    }
    if (inputs.memory) {
      const { changedAtByRevision, failedRevision, stepsLeft, repairsLeft } = inputs.memory
      ensure(changes.every((at, i) => at === changedAtByRevision[i]))
      reduced.memory = { changedAtByRevision, failedRevision, stepsLeft, repairsLeft }
      content = JSON.stringify(reduced)
      return content
    }
    // Keep a request-last profile in the same order after a reduction.
    const { request: task, ...context } = reduced
    const summary =
      revision &&
      JSON.stringify(
        Object.keys(inputs).at(-1) === 'request'
          ? { ...context, changedAtByRevision: changes, request: task }
          : { ...reduced, changedAtByRevision: changes },
      )
    content = summary && summary.length < content.length ? summary : JSON.stringify(reduced)
    return content
  }
}

// A shorter checkpoint must not silently revert the selected input layout.
export function draftContent(input, checkpoint, requestLast) {
  const body = checkpoint ? { ...input, checkpoint } : input
  if (!requestLast) return JSON.stringify(body)
  const { request, ...data } = body
  return JSON.stringify({ ...data, request })
}

export function compactDraft(request, input, state, report) {
  const { attempt, part } = state
  let before = state.checkpoint
  if (!before || (!before.outline && lines(before.tail).length <= 1)) return
  return async (level) => {
    const reply = await request({ type: 'compact_draft', attempt, part, level })
    const next = reply.checkpoint
    ensure(
      reply.type === 'reduced_draft' &&
        reply.attempt === attempt &&
        reply.part === part &&
        reply.level === level &&
        next &&
        next.completedLines === before.completedLines &&
        next.remainingCharacters === before.remainingCharacters &&
        prefix(before.outline, next.outline) &&
        typeof next.tail === 'string' &&
        (next.tail === before.tail || before.tail.endsWith('\n' + next.tail)),
    )
    // The last meaningful line and its following blank lines carry indentation.
    const suffix = lines(before.tail)
    const last = suffix.findLastIndex((line) => line.trim())
    ensure(next.tail.endsWith(suffix.slice(Math.max(0, last)).join('')))
    const { completedLines, remainingCharacters, outline, tail } = next
    if (before.tail !== tail || before.outline !== outline) report()
    before = next
    return draftContent(
      input,
      { completedLines, outline, tail, remainingCharacters },
      state.guide?.request_last,
    )
  }
}
