import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SourceLabel } from '../src/owner/studio/SourceLabel'
import { inline } from '../src/markdown/Inline'
import { curve } from '../src/math/curve'
import { tableAt, cells, markdownParts, parse } from '../src/markdown/parser'
import { readAnswer, InterruptedTurnError } from '../src/api/transport'

test('attribution distinguishes stored decisions from requests and records with no evidence', () => {
  const digest = 'bc87d524'.repeat(8)
  const source = { kind: 'model', model: 'ollama:fixture', digest } as const
  const label = renderToStaticMarkup(createElement(SourceLabel, { source }))
  assert.ok(label.includes('title="' + digest + '"'))
  assert.match(label, /ollama:fixture<\/bdi> · bc87d524</)
  const requested = renderToStaticMarkup(
    createElement(SourceLabel, {
      source: { kind: 'model', model: 'openrouter:vendor/engine', requested: true },
      proposal: true,
    }),
  )
  assert.match(requested, /Запрошена модель .*openrouter:vendor\/engine/)
  assert.doesNotMatch(requested, /предложила/)
  assert.match(renderToStaticMarkup(createElement(SourceLabel, {})), /Источник неизвестен/)
})

test('live Markdown recognizes split bold delimiters and leaves literal code alone', () => {
  const render = (value: string, live = true) =>
    renderToStaticMarkup(inline(value, live)).replace(/<\/?span>/g, '')
  for (const [source, label] of [
    ['между **внешним', 'внешним'],
    ['между **внешним порядком*', 'внешним порядком'],
    ['между **внешним порядком**', 'внешним порядком'],
    ['между \\*\\*внешним\\*\\*', 'внешним'],
  ]) {
    assert.equal(render(source), 'между <strong>' + label + '</strong>')
  }
  assert.equal(render('`**literal**` и **без пары', false), '<code>**literal**</code> и **без пары')
  assert.equal(render('$-12В$ <img src=x>', false), '-12\u00a0В &lt;img src=x&gt;')
})
test('sealed blocks retain identity and an unfinished table is reparsed', () => {
  const initial = parse('Заметка\n\n| A | B |\n|--', true)
  const next = parse(initial.source + '-|---|\n| 1 | 2 |', true, initial)
  assert.equal(next.parts[0], initial.parts[0])
  assert.notEqual(next.parts[1], initial.parts[1])
  assert.deepEqual(next.parts, [...markdownParts(next.source, true)])
  assert.deepEqual(parse('Другое', false, next), parse('Другое', false))
})
test('NDJSON decodes split UTF-8 and rejects a missing receipt or error', async () => {
  const bytes = new TextEncoder().encode('{"text":"Первая"}\n{"text":" часть"}\n{"id":"ok","turn":"t"}\n')
  const data = new ReadableStream({
    start(out) {
      for (const byte of bytes) out.enqueue(Uint8Array.of(byte))
      out.close()
    },
  })
  const chunks: string[] = []
  assert.deepEqual(await readAnswer(new Response(data), (s) => chunks.push(s)), {
    answer: 'Первая часть',
    saved: { id: 'ok', turn: 't' },
  })
  assert.deepEqual(chunks, ['Первая', ' часть'])
  await assert.rejects(
    readAnswer(new Response('{"text":"X"}\n'), () => {}),
    /прерван/,
  )
  await assert.rejects(
    readAnswer(new Response('{"error":"отказ"}\n'), () => {}),
    /отказ/,
  )
})

test('graph expressions are bounded arithmetic, never interpreted as JavaScript', () => {
  assert.equal(curve('y = x² + 2 * x')(3), 15)
  assert.equal(curve('2^3^2')(0), 512)
  assert.equal(curve('-x^2')(2), -4)
  assert.equal(curve('sin(π/2)')(0), 1)
  assert.equal(curve('sqrt(abs(x)) + ln(e)')(-4), 3)
  for (const bad of ['window.alert(1)', 'constructor(x)', 'x;exit()', 'x+', '2x', 'x)', '', '('.repeat(1000)])
    assert.throws(() => curve(bad))
})

test('stream only seals completed paragraphs and fences, leaving partial tables and math editable', () => {
  const prefix = '## Заголовок\n\n',
    code = '```mermaid\ngraph LR\n\nA-->B\n'
  for (const tail of [code, code + '``', '$$x\n\n+1', '\\[x', '| A | B |\n|---|---|']) {
    const parts = [...markdownParts(prefix + tail, true)]
    assert.deepEqual(
      parts.filter((p) => p.end).map((p) => p.end),
      [prefix.length],
    )
    assert.equal(parts.at(-1)!.type, tail.startsWith('|') ? 'prose' : 'pre')
  }
  const done = prefix + code + '```' + '$$x+1$$\\[a\\]'
  const parts = [...markdownParts(done, true)]
  assert.deepEqual(
    parts.map((p) => p.type),
    ['prose', 'mermaid', 'math', 'math'],
  )
  assert.equal(parts.at(-1)!.end, done.length)
  assert.deepEqual(parts, [...markdownParts(done, false)])
})

test('Markdown tables keep escaped pipes, code and alignment', () => {
  assert.deepEqual(cells('| A \\| B | `c|d` |'), ['A | B', '`c|d`'])
  assert.deepEqual(
    tableAt(['| Тип | RS-232 | RS-485 |', ':--- | :----: | ---:', 'Сеть | 1 | 2', '', 'prose'], 0),
    { head: ['Тип', 'RS-232', 'RS-485'], align: ['left', 'center', 'right'], rows: [['Сеть', '1', '2']] },
  )
  assert.equal(tableAt(['a | b', '--|oops'], 0), undefined)
})

test('a turn stream must match the request, branch, mode and sequence through one terminal receipt', async () => {
  const expected = { requestId: 'r1', branch: 'root', mode: 'chat' as const }
  const delta = { requestId: 'r1', seq: 1, type: 'delta', text: 'Текст' }
  const saved = {
    requestId: 'r1',
    seq: 2,
    type: 'result',
    id: 'chat',
    turn: 't',
    branch: 'root',
    execution: { mode: 'chat', outcome: 'completed' },
  }
  const parse = (...events: object[]) =>
    readAnswer(
      new Response(events.map((e) => JSON.stringify(e) + '\n').join('')),
      () => {},
      undefined,
      undefined,
      expected,
    )
  assert.deepEqual(await parse(delta, saved), { answer: 'Текст', saved })
  for (const events of [
    [delta],
    [delta, delta, saved],
    [delta, saved, saved],
    [delta, { ...saved, seq: 3 }],
    [delta, { ...saved, requestId: 'r2' }],
    [delta, { ...saved, branch: 'child' }],
    [delta, { ...saved, execution: { mode: 'agent', outcome: 'needs_input' } }],
    [delta, { ...saved, activeFile: { name: 'example' } }],
    [delta, { ...saved, execution: { mode: 'chat', outcome: 'completed', operation: 'run' } }],
    [delta, { ...saved, type: 'unexpected' }],
    [delta, { type: 'error', requestId: 'r1', seq: 2, error: 'Сбой', code: 'outcome_unknown' }],
  ])
    await assert.rejects(parse(...events), InterruptedTurnError)
  await assert.rejects(
    parse({ type: 'error', requestId: 'r1', seq: 1, error: 'Ошибка запроса', code: 'generation' }),
    /Ошибка запроса/,
  )
})
