import { expect, test } from '@playwright/test'
import { readAnswer } from '../../src/api/transport'
import type { ContextUsage } from '../../src/state/answer'
import { start } from './server.mjs'

const meter = { capacity: 4096, input: 1024, output: 0, limit: 512, estimated: false, omitted: 6 }

test('only bounded counts of recalled questions survive the turn transport', async () => {
  const expected = { requestId: 'fixture', branch: 'root', mode: 'chat' as const }
  const points = [1, 4, undefined, '2', 0, -1, 2.5, 5].map((recalled) => ({ ...meter, recalled }))
  points.push({ ...meter, omitted: 1, recalled: 2 })
  const events: object[] = points.map((context) => ({ type: 'context', context }))
  events.push({
    type: 'result',
    id: 'chat',
    turn: 'turn',
    branch: 'root',
    execution: { mode: 'chat', outcome: 'completed' },
  })
  const body = events.map(
    (e, i) => JSON.stringify({ ...e, requestId: expected.requestId, seq: i + 1 }) + '\n',
  )
  const received: ContextUsage[] = []
  await readAnswer(
    new Response(body.join('')),
    () => {},
    undefined,
    {
      stage() {},
      characters() {},
      plan() {},
      think() {},
      context: (point) => received.push(point),
    },
    expected,
  )
  expect(received).toHaveLength(points.length)
  expect(received.slice(0, 2)).toEqual(points.slice(0, 2))
  for (const point of received.slice(2, -1)) expect(point).toEqual(meter)
  expect(received.at(-1)).toEqual({ ...meter, omitted: 1 })
})

test('the live meter explains recalled questions only on the reply that used them', async ({ page }) => {
  const app = await start()
  try {
    // Inject one early meter reading ahead of the fixture's delayed answer.
    // The host still generates and stores each turn and returns its real receipt.
    await page.addInitScript((usage) => {
      const send = window.fetch.bind(window)
      let first = true
      window.fetch = async (path, init) => {
        const response = await send(path, init)
        if (path !== '/send' || !response.ok) return response
        const { requestId } = JSON.parse(String(init?.body))
        const context = first ? { ...usage, recalled: 2 } : usage
        first = false
        const encoder = new TextEncoder()
        return new Response(
          new ReadableStream({
            async start(controller) {
              const event = { type: 'context', context, requestId, seq: 1 }
              controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
              for (const line of (await response.text()).trimEnd().split('\n')) {
                const row = JSON.parse(line)
                if (row.context) continue
                controller.enqueue(encoder.encode(JSON.stringify(row) + '\n'))
              }
              controller.close()
            },
          }),
        )
      }
    }, meter)
    await page.setViewportSize({ width: 360, height: 780 })
    await page.goto(app.url)
    await expect(page.locator('#model')).toHaveValue('ollama:fixture')
    const ask = async () => {
      await page.fill('#input', 'Поток')
      await page.click('#send')
      await expect(page.locator('.answer .content').last()).toHaveAttribute('data-at', 'pending')
    }
    await ask()
    const details = page.locator('.answer details.thinking')
    const summary = details.first().locator('summary')
    const badge = summary.getByText('Ранние вопросы · 2', { exact: true })
    await expect(badge).toBeVisible()
    await expect(badge).toHaveAttribute('title', /без ответов модели/)
    await expect(summary).toHaveAccessibleDescription(/отдельные вопросы .* без ответов модели/)
    await expect(summary).toContainText('Контекст 25%')
    expect(await summary.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await summary.click()
    await expect(details.first()).toContainText('Пропущено ранних пар сообщений · 6')
    await expect(details.first().locator('.context-details')).toContainText('без ответов модели')
    app.chunk('Первый ответ')
    app.end()
    await expect(page.locator('.answer .content').first()).toHaveText('Первый ответ')
    await ask()
    await expect(details).toHaveCount(2)
    await expect(details.last().locator('summary')).toContainText('Контекст 25%')
    await expect(details.last()).not.toContainText('Ранние вопросы')
    await expect(badge).toBeVisible()
    app.chunk('Второй ответ')
    app.end()
    await expect(page.locator('.answer .content').last()).toHaveText('Второй ответ')
  } finally {
    await app.stop()
  }
})
