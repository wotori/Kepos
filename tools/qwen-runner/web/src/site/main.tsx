import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createRoot } from 'react-dom/client'
import type { Model, Theme, Target } from '../api/owner'
import { BranchBar } from '../owner/BranchBar'
import { Composer } from '../components/Composer'
import { Modal } from '../components/Modal'
import { Visuals } from '../markdown/Markdown'
import { Graph, type GraphRequest } from '../math/Graph'
import { Editor, useActions, type Edit } from '../owner/Editor'
import { History } from '../owner/History'
import { Feed, type Navigation } from '../owner/Feed'
import { Notebook } from '../owner/Notebook'
import { Threads } from '../state/threads'
import { siteClient } from './client'
import type { Config, Provider } from './local'
import { Connect } from './Connect'
import { Welcome } from './Welcome'
import '../style.css'
import '../owner/style.css'
import './site.css'

const ConversationMap = lazy(() => import('../owner/ConversationMap'))
const narrow = matchMedia('(max-width:920px)')

function Site() {
  const [client] = useState(siteClient)
  const [threads] = useState(() => new Threads(client.api))
  const { chat, chats, activity, busy, notice, draft, pending, revision, focus, temporary } =
    useSyncExternalStore(threads.subscribe, threads.snapshot)
  const [provider, setProvider] = useState<Provider>()
  const [models, setModels] = useState<Model[]>([])
  const [model, select] = useState('')
  const [theme, choose] = useState<Theme>('green')
  const [visible, show] = useState(!narrow.matches)
  const [edit, editor] = useState<Edit>()
  const [notes, notebook] = useState(false)
  const [panel, setPanel] = useState<'connect' | 'map' | GraphRequest>()
  const working = activity.length > 0
  const navigation = useRef<Navigation>(null)
  const actions = useActions(threads, editor, notebook, model, false)
  const visuals = useMemo(
    () => ({
      plot: (expression: string) => setPanel({ mode: 'slope', expression }),
      diagram: (source: string) => <pre>{source}</pre>,
    }),
    [],
  )
  const close = () => setPanel(undefined)
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme
    document.body.classList.toggle('collapsed', !visible || !provider)
  }, [theme, visible, provider])
  useEffect(() => {
    const resize = () => show(!narrow.matches)
    narrow.addEventListener('change', resize)
    return () => narrow.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    notebook(false)
    if (narrow.matches) show(false)
  }, [revision])
  function connected(config: Config, list: Model[]) {
    client.connect(config, list)
    setProvider(config.provider)
    setModels(list)
    select(list[0].id)
    threads.notice('')
    close()
  }
  async function open(target: Target) {
    const data = await threads.open(target)
    const previous = data?.turns.at(-1)?.model
    if (previous && models.some((m) => m.id === previous)) select(previous)
    return data
  }
  if (!provider) return <Welcome connected={connected} />
  return (
    <Visuals.Provider value={visuals}>
      <button
        id="shade"
        aria-label="Закрыть историю"
        hidden={!visible || !narrow.matches}
        onClick={() => show(false)}
      />
      <History
        {...{ chats, theme, choose, open, busy: working, actions }}
        hide={() => show(false)}
        fresh={threads.fresh}
        guest={false}
        id={chat.id}
        branch={chat.branch}
      />
      <main>
        <header>
          <button id="showHistory" className="icon" aria-label="Открыть историю" onClick={() => show(true)}>
            ☰<span className="kepos-mark" aria-hidden />
          </button>
          <select
            id="model"
            aria-label="Локальная модель"
            value={model}
            disabled={busy}
            onChange={(e) => select(e.target.value)}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <button disabled={working} id="connection" onClick={() => setPanel('connect')}>
            Сервер
          </button>
          <div className="spacer" />
          {chat.id && (
            <button id="openMap" disabled={busy} onClick={() => setPanel('map')}>
              Карта
            </button>
          )}
          <button id="notes" aria-expanded={notes} onClick={() => notebook(!notes)}>
            Заметки · {chat.notes.length + temporary.length}
          </button>
        </header>
        <Feed key={revision} ref={navigation} chat={chat} pending={pending} actions={actions} />
        <Composer
          value={draft}
          change={threads.type}
          send={() => void threads.send({ model, allowMultiple: false })}
          stop={threads.stop}
          notice={notice || 'История исчезнет при перезагрузке вкладки.'}
          busy={busy}
          queued={activity.indexOf(chat.branch) > 0}
          enqueue={!busy && working}
          focus={focus}
        >
          <BranchBar chat={chat} activity={activity} open={open} />
        </Composer>
        {notes && (
          <Notebook
            notes={chat.notes}
            temporary={temporary}
            discard={threads.discard}
            actions={actions}
            close={() => notebook(false)}
            jump={(anchor) => {
              if (innerWidth <= 1100) notebook(false)
              navigation.current?.jump(anchor)
            }}
          />
        )}
      </main>
      {panel === 'connect' && (
        <Modal id="serverSettings" title="Локальный сервер" close={close}>
          <p>
            При смене сервера следующий вопрос отправит ему до 12 предыдущих пар сообщений. Для отдельного
            диалога начните новую беседу.
          </p>
          <Connect initial={provider} connected={connected} />
          <button
            disabled={busy}
            onClick={() => {
              client.disconnect()
              setProvider(undefined)
              setModels([])
              select('')
              close()
            }}
          >
            Отключить сервер
          </button>
          <p>Отключение забывает ключ. Чтобы очистить историю, перезагрузите вкладку.</p>
        </Modal>
      )}
      {panel === 'map' && (
        <Suspense fallback={null}>
          <ConversationMap
            api={client.api}
            chat={chat}
            current={navigation.current?.current()}
            close={close}
            visit={async (step) => {
              close()
              if (step.branch !== chat.branch && !(await open({ id: chat.id, branch: step.branch }))) return
              if (!step.empty) requestAnimationFrame(() => navigation.current?.goTo(step.id))
            }}
            fork={(step) => {
              close()
              actions.fork(
                { at: step.id, side: 'question', start: 0, quote: step.question.slice(0, 2000) },
                { id: chat.id, branch: step.branch },
              )
            }}
          />
        </Suspense>
      )}
      {typeof panel === 'object' && <Graph initial={panel} close={close} ask={threads.prefill} />}
      {edit && <Editor key={edit.title} edit={edit} close={() => editor(undefined)} />}
    </Visuals.Provider>
  )
}
const root = document.getElementById('root')!
if (window.top !== window.self) root.textContent = 'Откройте Kepos в отдельной вкладке.'
else createRoot(root).render(<Site />)
