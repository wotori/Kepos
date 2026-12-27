import { test, expect } from '@playwright/test'
import { site } from './site.mjs'

test('static site connects only on request, isolates tabs and sends no messages to the host', async ({
  page,
  context,
}) => {
  const app = await site()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  try {
    await page.goto(app.url)
    await expect(page.locator('.tree-leaf')).toHaveCount(19)
    await expect(page.locator('.connect option[value=airllm]')).toHaveCount(0)
    expect(app.calls).toHaveLength(0)
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model option')).toHaveCount(2)
    await expect(page.locator('#invite,#settings,#memory')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Графики', exact: true })).toHaveCount(0)
    await page.click('#connection')
    await page.getByRole('slider', { name: 'Яркость текста' }).press('Home')
    await expect(page.locator('#textLevel')).toHaveValue('70')
    await page.getByRole('button', { name: 'Матрица' }).click()
    await page.getByRole('slider', { name: 'Толщина шрифта' }).press('End')
    await page.keyboard.press('Escape')
    await expect(page.locator('#input')).toHaveCSS('font-weight', '700')
    await page.selectOption('#model', 'demo2')
    await page.fill('#input', 'Первая беседа')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer strong')).toHaveText('Тест')
    await expect(page.locator('#openMap')).toBeEnabled()
    expect(JSON.parse(app.calls[1].body).model).toBe('demo2')
    expect(JSON.parse(app.calls[1].body).options).toBeUndefined()
    const length = page.getByRole('slider', { name: 'Длина ответа' })
    await length.press('ArrowRight')
    await length.press('ArrowRight')
    await page.click('.answer .plot-button')
    await expect(page.locator('#expression')).toHaveValue('cos(x)')
    await page.keyboard.press('Escape')
    await page.click('#openMap')
    await page.getByRole('button', { name: 'Дерево 3D' }).click()
    await expect(page.locator('.tree-leaf')).toHaveCount(1)
    await page.getByRole('button', { name: 'Создать ветку' }).click()
    await page.fill('#value', 'Изучить деталь')
    await page.press('#value', 'Enter')
    await expect(page.locator('.tree')).toHaveCount(2)
    await expect(page.locator('.answer strong')).toHaveCount(2)
    expect(app.calls[2].body).toContain('Первая беседа')
    expect(JSON.parse(app.calls[2].body).options.num_predict).toBe(1024)
    await page.fill('#input', 'Черновик ветки')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.branch-bar > button').click()
    await expect(page.locator('article.user')).toHaveCount(1)
    await expect(page.locator('#input')).toHaveValue('')
    await page.fill('#input', 'Черновик основы')
    await page.locator('.branch-bar > div button').first().click()
    await expect(page.locator('#input')).toHaveValue('Черновик ветки')
    await page.setViewportSize({ width: 1340, height: 860 })
    const other = await context.newPage()
    await other.goto(app.url)
    await expect(other.locator('.connect')).toBeVisible()
    expect(app.calls).toHaveLength(3)
    await other.close()
    await page.click('#connection')
    await page.getByRole('button', { name: 'Сервер', exact: true }).click()
    await page.locator('.connect select').selectOption('studio')
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('[type=password]').fill('demo-key')
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model')).toHaveValue('example')
    await length.press('ArrowLeft')
    const limit = page.getByLabel('Лимит токенов')
    await expect(limit).toHaveValue('256')
    await limit.fill('320')
    await page.fill('#input', 'Продолжаем')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer').last()).toContainText('Hello')
    expect(app.calls.at(-1).auth).toBe('Bearer demo-key')
    expect(JSON.parse(app.calls.at(-1).body).max_tokens).toBe(320)
    await page.reload()
    await expect(page.locator('.connect')).toBeVisible()
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0])
    expect(app.requests.every(([method, url]: string[]) => method === 'GET' && !url.includes('?'))).toBe(true)
    expect(errors).toEqual([])
  } finally {
    app.close()
  }
})

test('mobile browser builds a cited leaf locally and keeps extraction manual', async ({ page }) => {
  const app = await site()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(app.url)
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await page.fill('#input', 'Тестовая беседа')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer strong')).toHaveText('Тест')
    await page.click('#openMap')
    await page.getByRole('button', { name: 'Дерево 3D' }).click()
    await page.click('.idea-toggle')
    await expect(page.locator('.idea-settings input')).toHaveCount(0)
    await page.locator('.idea-run button').click()
    await expect(page.locator('.tree-idea')).toHaveCount(1)
    await page.click('.idea-toggle')
    await page.locator('.idea-target').click()
    await expect(page.locator('.idea-quote')).toBeInViewport()
    await expect(page.locator('.idea-quote')).toHaveText('Тест завершён')
    await expect(page.locator('.idea-quote strong')).toHaveText('Тест')
    await page.getByRole('button', { name: 'Крона', exact: true }).click()
    await expect(page.locator('.tree-idea')).toHaveCount(0)
    await expect(page.locator('.idea-quote')).toHaveText('Тест завершён')
    await expect(page.locator('.idea-quote strong')).toHaveText('Тест')
    await page.getByRole('button', { name: 'Линии', exact: true }).click()
    await expect(page.locator('.tree-idea')).toHaveAttribute('aria-pressed', 'true')
    expect(app.calls).toHaveLength(3)
    expect(app.requests.every(([method]: string[]) => method === 'GET')).toBe(true)
  } finally {
    app.close()
  }
})

test('static viewer opens an imported branch offline and continues on the chosen model only after send', async ({
  page,
}) => {
  const app = await site()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(app.url)
    await page.getByText('Открыть дерево без модели').click()
    const doc = {
      format: 'kepos.tree/v1',
      title: 'Связь',
      turns: [
        { id: 'one', branch: 'root', question: 'Протокол?', answer: 'Modbus' },
        { id: 'two', branch: 'root', question: 'Дальше?', answer: 'Не в контексте' },
        { id: 'three', branch: 'b', question: 'Интерфейс?', answer: 'RS-485' },
      ],
      branches: [
        { id: 'b', title: 'Сигнал', parent: 'root', at: 'one', quote: 'Modbus', side: 'answer', start: 0 },
      ],
    }
    await page.getByLabel('Файл дерева').setInputFiles({
      name: 'tree.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(doc)),
    })
    await page.getByText('Импортировать как новую беседу').click()
    await page.click('#showHistory')
    await page.click('#openGarden')
    await expect(page.locator('.garden-tree svg')).toHaveCount(1)
    await expect(page.locator('.garden-details')).toContainText('Вопросов 3')
    await page.locator('.garden-tree').click()
    await expect(page.locator('.garden-preview')).toContainText('Modbus')
    await page.getByLabel('Ветка беседы', { exact: true }).selectOption({ label: 'Сигнал · 1' })
    await expect(page.locator('.garden-preview article')).toContainText('RS-485')
    await expect(page.locator('.garden-preview article')).not.toContainText('Не в контексте')
    await page.getByLabel('Закрыть предпросмотр').click()
    await page.getByRole('button', { name: '3D · по дням' }).click()
    await expect(page.locator('.space-tree .fork[d]')).toBeVisible()
    await expect(page.locator('.garden-details')).not.toContainText('Без даты')
    await page.keyboard.press('Escape')
    await page.click('#hideHistory')
    await page.click('#focusMode')
    await expect(page.locator('#showHistory')).toBeHidden()
    await page.locator('.reading-tools').getByText('Дерево').click()
    await expect(page.locator('.tree-leaf')).toHaveCount(3)
    await page.keyboard.press('Escape')
    await expect(page.locator('#focusMode')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await page.click('#openMap')
    await page.getByRole('button', { name: 'Дерево 3D' }).click()
    await expect(page.locator('.tree-leaf')).toHaveCount(3)
    await page.keyboard.press('Escape')
    await page.locator('.branch-bar > div button').first().click()
    await expect(page.locator('.answer .content').last()).toHaveText('RS-485')
    await expect(page.getByRole('button', { name: 'Скопировать весь ответ' })).toHaveCount(2)
    expect(app.calls).toHaveLength(0)
    await page.click('#connection')
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model')).toHaveValue('demo')
    expect(app.calls).toHaveLength(1)
    await page.fill('#input', 'Продолжить')
    await page.press('#input', 'Enter')
    await expect(page.locator('.answer strong')).toHaveText('Тест')
    expect(app.calls[1].body).toContain('RS-485')
    expect(app.calls[1].body).not.toContain('Не в контексте')
    await page.locator('.branch-bar .prune').click()
    await expect(page.locator('#snippet')).toHaveText('Сигнал')
    await page.click('#apply')
    await expect(page.locator('.branch-bar')).toHaveCount(0)
    await expect(page.locator('.answer .content').last()).toHaveText('Не в контексте')
    expect(app.calls).toHaveLength(2)
    expect(app.requests.every(([method]: string[]) => method === 'GET')).toBe(true)
  } finally {
    app.close()
  }
})

test('web projects are local to the current tab and never reach a provider', async ({ page }) => {
  const app = await site()
  try {
    await page.goto(app.url)
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await page.getByRole('button', { name: 'Новый проект' }).click()
    await page.fill('#value', 'Личный проект')
    await page.click('#apply')
    await page.getByLabel('Новая беседа в проекте «Личный проект»').click()
    await page.fill('#input', 'Привет')
    await page.press('#input', 'Enter')
    await expect(page.locator('#sessions .chat-project')).toHaveCount(1)
    await page.locator('#sessions .title').dragTo(page.locator('#sessions .unassigned'))
    await expect(page.locator('#sessions .chat-project')).toHaveCount(0)
    await expect(page.locator('#sessions .tree')).toHaveCount(1)
    await page.locator('#sessions .title').dragTo(page.locator('.folder-name'))
    await expect(page.locator('#sessions .chat-project')).toHaveCount(1)
    expect(app.calls).toHaveLength(2)
    expect(app.calls[1].body).not.toContain('Личный проект')
    await page.reload()
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await expect(page.locator('.new-project')).toBeVisible()
    await expect(page.locator('.project')).toHaveCount(0)
  } finally {
    app.close()
  }
})

test('delete one exchange in the offline browser library without contacting a provider', async ({ page }) => {
  const app = await site()
  const library = async () => {
    await page.locator('.browser-library summary').click()
    await page.getByRole('button', { name: 'Открыть историю браузера' }).click()
    await expect(page.locator('#sessions')).toBeVisible()
  }
  try {
    await page.goto(app.url)
    await library()
    await page.click('#connection')
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model')).toHaveValue('demo')
    for (const question of ['Черновая проверка', 'Оставить']) {
      await page.fill('#input', question)
      await page.press('#input', 'Enter')
      await expect(
        page.locator('article.user').filter({ hasText: question }).locator('.delete-turn'),
      ).toBeVisible()
    }
    await page.reload()
    await library()
    await page.click('.tree .title')
    const calls = app.calls.length
    await page.locator('.delete-turn').first().click()
    await page.click('#apply')
    await expect(page.locator('article.user')).toHaveCount(1)
    await page.reload()
    await library()
    await page.click('.tree .title')
    await expect(page.locator('article.user')).toHaveCount(1)
    await expect(page.locator('article.user')).toContainText('Оставить')
    expect(app.calls).toHaveLength(calls)
  } finally {
    app.close()
  }
})

test('IndexedDB is opt-in, restores projects and replies offline and never stores a model key', async ({
  page,
  context,
}) => {
  const app = await site()
  async function library() {
    await page.locator('.browser-library summary').click()
    await page.getByRole('button', { name: 'Открыть историю браузера' }).click()
    await expect(page.locator('#sessions')).toBeVisible()
  }
  try {
    await page.goto(app.url)
    expect(await page.evaluate(() => indexedDB.databases())).toHaveLength(0)
    await library()
    expect(app.calls).toHaveLength(0)
    await page.click('#connection')
    await page.locator('.connect select').selectOption('studio')
    await page.getByLabel('Порт', { exact: true }).fill(String(app.model.port))
    await page.locator('[type=password]').fill('private-demo-key')
    await page.locator('.connect .primary').click()
    await expect(page.locator('#model')).toHaveValue('example')
    await page.click('.new-project')
    await page.fill('#value', 'Моя папка')
    await page.click('#apply')
    await page.getByLabel('Новая беседа в проекте «Моя папка»').click()
    await page.fill('#input', 'Сохранённый вопрос')
    await page.press('#input', 'Enter')
    await expect(page.locator('#sessions .chat-project')).toHaveCount(1)
    await page.click('#openGarden')
    await page.getByLabel('Изменить направления').click()
    await page.getByLabel('Своя область').fill('Архитектура')
    await page.locator('#editDirections .primary').click()
    await expect(page.locator('.tree-directions')).toContainText('Архитектура')
    await page.keyboard.press('Escape')
    const records = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open('kepos-history')
        request.onsuccess = () => resolve(request.result)
      })
      const values = await Promise.all(
        [...db.objectStoreNames].map(
          (name) =>
            new Promise((resolve) => {
              const request = db.transaction(name).objectStore(name).getAll()
              request.onsuccess = () => resolve(request.result)
            }),
        ),
      )
      db.close()
      return JSON.stringify(values)
    })
    expect(records).toContain('Сохранённый вопрос')
    expect(records).not.toContain('private-demo-key')
    const other = await context.newPage()
    await other.goto(app.url)
    await other.locator('.browser-library summary').click()
    await other.getByRole('button', { name: 'Открыть историю браузера' }).click()
    await expect(other.locator('.folder-name')).toBeVisible()
    await expect(other.locator('#history option[value="area/архитектура"]')).toHaveText('Архитектура · 1')
    await page.reload()
    await expect(page.locator('.connect')).toBeVisible()
    await library()
    await page.locator('.folder-name').click()
    await page.locator('#sessions .title').click()
    await expect(page.locator('.answer')).toContainText('Hello')
    expect(app.calls).toHaveLength(2)
    await page.locator('.tree.active .menu').click()
    await page.click('#remove')
    await page.click('#apply')
    await expect(page.locator('.tree')).toHaveCount(0)
    await other.locator('.folder-name').click()
    await other.locator('.tree .menu').click()
    await other.fill('#value', 'Конфликт')
    await other.click('#apply')
    await expect(other.getByText(/История изменилась в другой вкладке/).first()).toBeVisible()
    await other.close()
    await page.reload()
    await library()
    await page.locator('.folder-name').click()
    await expect(page.locator('#sessions .chat-project')).toHaveCount(0)
    expect(app.requests.every(([method]: string[]) => method === 'GET')).toBe(true)
  } finally {
    app.close()
  }
})

test('AirLLM launcher preselects local CPU inference and waits for explicit connection', async ({ page }) => {
  const app = await site()
  try {
    await page.route(app.url, async (route) => {
      const response = await route.fetch()
      const body = (await response.text()).replace('<html ', '<html data-airllm="true" ')
      await route.fulfill({ response, body })
    })
    await page.goto(app.url)
    await expect(page.locator('.connect select')).toHaveValue('airllm')
    await expect(page.getByLabel('Порт', { exact: true })).toHaveValue('8181')
    await expect(page.getByLabel('Порт', { exact: true })).not.toBeEditable()
    await expect(page.locator('[type=password]')).toHaveCount(0)
    expect(app.calls).toHaveLength(0)
  } finally {
    app.close()
  }
})
