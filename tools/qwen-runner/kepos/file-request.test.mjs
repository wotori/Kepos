import { test } from 'node:test'
import assert from 'node:assert/strict'
import { programFile, requestedFile } from './file-request.mjs'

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
    'создай файл ~/../test.py',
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

test('program requests choose a default, keep explicit locations and skip ordinary discussion', () => {
  for (const [question, expected] of [
    ['Напиши программу', 'main.py'],
    ['Можешь написать мини игру на питоне?', 'main.py'],
    ['Напиши скрипт на JavaScript', 'main.js'],
    ['Создай сайт с таймером', 'index.html'],
    ['Сделай игру и сохрани в ~/Desktop/life.py', '~/Desktop/life.py'],
    ['Создай файл /Users/me/Code/life.py', '/Users/me/Code/life.py'],
    ['Напиши программу hello.py', 'hello.py'],
    ['Как написать программу?'],
    ['Не создавай программу'],
    ['Напиши программу тренировок'],
    ['Напиши программу без сохранения файла'],
    ['Напиши программу в ../bad.py'],
    ['Напиши скрипт в ~/.hidden/setup.py'],
    ['Напиши программу в a.py и b.py'],
    ['Расскажи про Python'],
  ])
    assert.equal(programFile(question), expected, question)
})
