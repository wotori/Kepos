import { LanguagePicker } from '../i18n/LanguagePicker'
import { tr, useLanguage } from '../i18n'
import { useMemo, useState, type ComponentProps } from 'react'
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
] as const
function exampleTree() {
  return layout({
    title: tr('Пример'),
    turns: sample.map(([branch, question], i) => ({
      id: String(i),
      question: tr(question),
      branch,
      preview: '',
      notes: 0,
    })),
    branches: [
      ['form', '0'],
      ['leaves', '1'],
      ['light', '0'],
      ['model', '9'],
    ].map(([id, at]) => ({ id, at, title: id, side: 'question', quote: tr(sample[Number(at)][1]) })),
  })
}
export function Welcome({
  openFile,
  openHistory,
  ...props
}: ComponentProps<typeof Connect> & { openFile: () => void; openHistory: () => Promise<void> }) {
  const lang = useLanguage()
  const { nodes } = useMemo(exampleTree, [lang])
  const [error, report] = useState('')
  const [opening, setOpening] = useState(false)
  const [selected, select] = useState('9')
  return (
    <div className="welcome">
      <div className="intro">
        <div className="brand">
          <span className="kepos-mark" aria-hidden />
          <span className="wordmark">Kepos</span>
          <small>WEB</small>
          <LanguagePicker compact />
        </div>
        <h1>
          {tr('Чат с локальной')}
          {lang === 'ru' && <br />}
          {tr('моделью')}
        </h1>
        <p>
          {tr(
            'Подключите сервер на этом компьютере. Задавайте вопросы, оставляйте заметки и развивайте мысли в параллельных ветках.',
          )}
        </p>
        {opening ? (
          <p role="status">{tr('Открываю историю…')}</p>
        ) : (
          <>
            <Connect {...props} />
            <button className="open-tree" onClick={openFile}>
              {tr('Открыть дерево без модели')}
            </button>
            <details className="browser-library">
              <summary>{tr('Сохранять беседы в браузере')}</summary>
              <p>
                {tr(
                  'История и проекты будут храниться на этом устройстве. Доступ к ним получат другие страницы на',
                )}{' '}
                {location.origin}
                {' ' + tr('и пользователи этого профиля браузера. Ключ модели не сохраняется.')}
              </p>
              <button
                onClick={async () => {
                  setOpening(true)
                  try {
                    await openHistory()
                  } catch (e) {
                    report(e instanceof Error ? e.message : tr('Хранилище недоступно.'))
                    setOpening(false)
                  }
                }}
              >
                {tr('Открыть историю браузера')}
              </button>
            </details>
            {error && <p role="alert">{error}</p>}
          </>
        )}
        <p className="privacy">
          {tr(
            'Kepos отправляет вопросы на 127.0.0.1. Выбирайте локальную модель без облачной переадресации. По умолчанию беседы и ключ хранятся только в памяти вкладки и исчезнут при перезагрузке.',
          )}
        </p>
      </div>
      <section aria-label={tr('Пример дерева беседы')} className="example">
        <TreeCanvas nodes={nodes} selected={selected} select={select} visit={(step) => select(step.id)} />
        <div className="example-caption">
          <small>{tr('ПРИМЕР БЕСЕДЫ')}</small>
          <p>{nodes.get(selected)?.question}</p>
        </div>
      </section>
    </div>
  )
}
