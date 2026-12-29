import { randomUUID } from 'node:crypto'
import { expect, test as base, type Page } from '@playwright/test'
import { start } from './server.mjs'

const title = 'Время и память'
const question = 'Откуда берётся чувство времени?'
const answer = 'Мозг связывает события в последовательность.'
const test = base.extend<{ tree: { id: string; branch: string; graphs: unknown[]; reads: unknown[] } }>({
  tree: async ({ page }, use) => {
    const app = await start()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      app.seed(1, 'Линия горизонта')
      const id = app.seed(3, title)
      const chat = app.read(id)
      const branch = randomUUID()
      chat.branches.push({
        id: branch,
        at: 't1',
        parent: 'root',
        title: 'Восприятие',
        side: 'answer',
        quote: 'Разберём',
        start: 0,
      })
      chat.turns.push(
        { id: 'memory', branch, question, answer, model: 'llama' },
        {
          id: 'later',
          branch,
          question: 'А что меняется во сне?',
          answer: chat.turns[0].answer,
          model: 'llama',
        },
      )
      app.save(chat)
      const before = app.read(id)
      const graphs: unknown[] = []
      const reads: unknown[] = []
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname
        if (path === '/graph') graphs.push(req.postDataJSON())
        if (path === '/read') reads.push(req.postDataJSON())
      })
      await page.goto(app.url)
      await expect(page.locator('#model option')).toHaveCount(2)
      await use({ id, branch, graphs, reads })
      expect(app.calls).toEqual([])
      expect(app.ideas).toEqual([])
      expect(app.read(id)).toEqual(before)
      expect(errors).toEqual([])
    } finally {
      await app.stop()
    }
  },
})

async function walk(page: Page) {
  if (!(await page.locator('#openGarden').isVisible())) await page.click('#showHistory')
  await page.click('#openGarden')
  await page.getByRole('button', { name: 'Прогулка' }).click()
  const scene = page.locator('.garden-walk')
  await expect(scene).toBeVisible()
  return scene
}

test('garden walk previews leaves with one graph request and opens the exact fork question', async ({
  tree,
  page,
}) => {
  await page.fill('#input', 'Черновик перед прогулкой')
  const scene = await walk(page)
  const plant = scene.locator('.walk-tree[data-chat="' + tree.id + '"]')
  await scene.locator('.walk-tree[aria-label="Линия горизонта"]').hover()
  await expect(scene.locator('.walk-name')).toHaveText('Линия горизонта')
  await plant.hover()
  await expect(scene.locator('.walk-name')).toHaveText(title)
  expect(tree.graphs).toEqual([])
  await plant.click()
  await expect(scene.locator('.walk-leaf')).toHaveCount(5)
  await scene.locator('.walk-leaf[data-turn="t0"]').hover()
  await scene.locator('.walk-leaf[data-turn="memory"]').hover()
  // The accessible copy is complete from the outset. Check the moving ink too.
  const reader = scene.locator('.walk-reader')
  await expect(reader.locator('h3 .walk-writing [aria-hidden=true]')).toHaveText(question)
  await expect(reader.locator('p .walk-writing [aria-hidden=true]')).toHaveText(answer)
  expect(tree.graphs).toEqual([{ id: tree.id, withThoughts: true }])
  expect(tree.reads).toEqual([])
  await scene.getByRole('button', { name: 'Открыть в чате' }).click()
  await expect(page.locator('#garden')).toHaveCount(0)
  await expect(page).toHaveURL(
    new RegExp('chat=' + tree.id + '&branch=' + tree.branch + '&turn=memory&side=question'),
  )
  await expect(page.locator('article.user').filter({ hasText: question })).toBeInViewport()
  await page.click('#fresh')
  await expect(page.locator('#input')).toHaveValue('Черновик перед прогулкой')
})

test('reduced motion walk supports keyboard focus and Escape returns to the filtered garden', async ({
  tree,
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.click('#openGarden')
  await page.getByLabel('Поиск в саду').fill('память')
  await page.getByRole('button', { name: 'Прогулка' }).click()
  const scene = page.locator('.garden-walk')
  await expect(scene.locator('.walk-tree')).toHaveCount(1)
  const plant = scene.locator('.walk-tree[data-chat="' + tree.id + '"]')
  await plant.press('Enter')
  await scene.locator('.walk-leaf[data-turn="memory"]').focus()
  await expect(scene.locator('.walk-reader')).toContainText(question)
  await page.keyboard.press('ArrowRight')
  await expect(scene.locator('.walk-reader')).toContainText('А что меняется во сне?')
  await page.keyboard.press('Escape')
  await expect(plant).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(scene).not.toBeVisible()
  await expect(page.getByLabel('Поиск в саду')).toHaveValue('память')
  expect(tree.reads).toEqual([])
})

test('fullscreen traversal wraps across trees without fetching conversations', async ({ tree, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const scene = await walk(page)
  const stage = scene.locator('.walk-stage')
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await stage.press('f')
    await expect.poll(() => stage.evaluate((el) => document.fullscreenElement === el)).toBe(true)
    await scene.getByRole('button', { name: 'Выйти из полноэкранного режима' }).click()
    await expect.poll(() => page.evaluate(() => !document.fullscreenElement)).toBe(true)
  }
  await page.mouse.move(3, 3)
  const name = scene.locator('.walk-name')
  const first = await name.innerText()
  const next = first === title ? 'Линия горизонта' : title
  await stage.press('ArrowRight')
  await expect(name).toHaveText(next)
  await stage.press('ArrowRight')
  await expect(name).toHaveText(first)
  const slider = scene.getByRole('slider', { name: 'Выбрать дерево' })
  await slider.press('ArrowRight')
  await expect(slider).toBeFocused()
  await expect(name).toHaveText(next)
  await scene.getByRole('button', { name: 'Предыдущее дерево' }).click()
  await expect(name).toHaveText(first)
  expect(tree.graphs).toEqual([])
  expect(tree.reads).toEqual([])
})

test('a late graph cannot replace the next tree after returning to the path', async ({ tree, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const scene = await walk(page)
  let release!: () => void
  const pause = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/graph',
    async (route) => {
      const response = await route.fetch()
      await pause
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const late = page.waitForEvent(
    'requestfinished',
    (request) => new URL(request.url()).pathname === '/graph' && request.postDataJSON().id === tree.id,
  )
  try {
    await scene.locator('.walk-tree[data-chat="' + tree.id + '"]').click()
    await expect.poll(() => tree.graphs.length).toBe(1)
    await page.keyboard.press('Escape')
    await scene.locator('.walk-tree[aria-label="Линия горизонта"]').click()
    await expect(scene.locator('.walk-leaf')).toHaveCount(1)
  } finally {
    release()
  }
  await late
  await expect(scene.locator('.walk-name')).toHaveText('Линия горизонта')
  await expect(scene.locator('.walk-leaf')).toHaveCount(1)
  expect(tree.reads).toEqual([])
})

test.describe('touch garden walk', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' })

  test('a tap on a leaf reveals its preview without opening the chat', async ({ tree, page }) => {
    const scene = await walk(page)
    await scene.locator('.walk-tree[data-chat="' + tree.id + '"]').tap()
    await scene.locator('.walk-leaf[data-turn="memory"]').tap()
    await expect(scene.locator('.walk-reader')).toContainText(question)
    await expect(scene.getByRole('button', { name: 'Открыть в чате' })).toBeInViewport()
    expect(await scene.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(tree.reads).toEqual([])
  })
})
