import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestedFile } from './file-request.mjs'

test('file drafts require an explicit request and a single supported simple name', () => {
  assert.equal(
    requestedFile('можешь на питоне написать мини игру? файлик создай в ~/main-game-life.py'),
    '~/main-game-life.py',
  )
  assert.equal(requestedFile('Создай файл «страница.html».'), 'страница.html')
  assert.equal(requestedFile('Создай hello.py'), 'hello.py')
  assert.equal(requestedFile('Save as `~/demo.js`'), '~/demo.js')
  for (const text of [
    'Что лежит в ~/notes.txt?',
    'Как создать файл main.py?',
    'Не создавай файл index.html',
    'Создай файл /tmp/test.py',
    'создай файл ~/dir/test.py',
    'Создай файл ~/.profile',
    'создай файл ../app.py',
    'создай файл ./main.js',
    'Создай файлы test.py и data.json',
    'Расскажи про node.js',
    'Сохрани файл ```\nmain.py\n```',
  ]) {
    assert.equal(requestedFile(text), undefined, text)
  }
})
