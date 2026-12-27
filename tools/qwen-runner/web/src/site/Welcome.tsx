import { useState, type ComponentProps } from 'react'
import { layout } from '../state/graph'
import TreeCanvas from '../owner/TreeCanvas'
import { Connect } from './Connect'

const sample = [
  ['root', 'Почему у деревьев ветвятся кроны?'],
  ['root', 'Как меняется угол ветвления?'],
  ['root', 'Как устроена корневая система?'],
  ['root', 'Как соотносятся корни и крона?'],
  ['root', 'Сколько живут деревья?'],
  ['light', 'Как свет влияет на рост побегов?'],
  ['light', 'Зачем листья поворачиваются к солнцу?'],
  ['light', 'Что такое фототропизм?'],
  ['light', 'Как дерево переносит тень?'],
  ['form', 'Можно ли считать дерево фракталом?'],
  ['form', 'Где заканчивается самоподобие?'],
  ['form', 'Как устроен лист папоротника?'],
  ['form', 'А как устроена сосудистая сеть?'],
  ['leaves', 'Почему листья расположены по спирали?'],
  ['leaves', 'Что такое золотой угол?'],
  ['leaves', 'Как измерить его в природе?'],
  ['model', 'Как описать ветвление формулой?'],
  ['model', 'Что такое L-система?'],
  ['model', 'Как нарисовать дерево по этим правилам?'],
]
const { nodes } = layout({
  title: 'Пример',
  turns: sample.map(([branch, question], i) => ({ id: String(i), question, branch, preview: '', notes: 0 })),
  branches: [
    ['form', '0'],
    ['leaves', '1'],
    ['light', '0'],
    ['model', '9'],
  ].map(([id, at]) => ({ id, at, title: id, side: 'question', quote: sample[Number(at)][1] })),
})
export function Welcome({ openFile, ...props }: ComponentProps<typeof Connect> & { openFile: () => void }) {
  const [selected, select] = useState('9')
  return (
    <div className="welcome">
      <div className="intro">
        <div className="brand">
          <span className="kepos-mark" aria-hidden />
          <span className="wordmark">Kepos</span>
          <small>WEB</small>
        </div>
        <h1>
          Чат с локальной
          <br />
          моделью
        </h1>
        <p>
          Подключите сервер на этом компьютере. Задавайте вопросы, оставляйте заметки и развивайте мысли в
          параллельных ветках.
        </p>
        <Connect {...props} />
        <button className="open-tree" onClick={openFile}>
          Открыть дерево без модели
        </button>
        <p className="privacy">
          Kepos отправляет вопросы на 127.0.0.1. Выбирайте локальную модель без облачной переадресации. Беседы
          и ключ хранятся только в памяти вкладки и исчезнут при перезагрузке.
        </p>
      </div>
      <section aria-label="Пример дерева беседы" className="example">
        <TreeCanvas nodes={nodes} selected={selected} select={select} visit={(step) => select(step.id)} />
        <div className="example-caption">
          <small>ПРИМЕР БЕСЕДЫ</small>
          <p>{nodes.get(selected)?.question}</p>
        </div>
      </section>
    </div>
  )
}
