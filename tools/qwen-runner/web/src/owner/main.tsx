import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createRoot } from 'react-dom/client'
import { ownerApi, type Theme, type Target } from '../api/owner'
import { RequestError, describe } from '../api/transport'
import { Threads } from '../state/threads'
import { Visuals } from '../markdown/Markdown'
import { BranchBar } from '../owner/BranchBar'
import { Composer } from '../components/Composer'
import { Graph, type GraphRequest } from '../math/Graph'
import { Diagram } from './Diagram'
import { History } from './History'
import { Feed, type Navigation } from './Feed'
import { Notebook } from './Notebook'
import { Editor, useActions, type Edit } from './Editor'
import { useModels } from './useModels'
import { MemoryPanel, loaded } from './MemoryPanel'
import { Remote, lockRemote } from './Remote'
import { Sharing } from './Sharing'
import { Preferences } from './Preferences'
import '../style.css'
import './style.css'

const ConversationMap = lazy(() => import('./ConversationMap'))
const start = new URLSearchParams(location.search).get('view')
const remote = document.documentElement.dataset.remote === 'true'
const token = remote ? '' : location.hash.slice(1) || sessionStorage.getItem('token') || ''
if (token) sessionStorage.setItem('token', token)
history.replaceState(null, '', '/')
const mobile = matchMedia('(max-width:920px)')

function useAppearance(threads: Threads) {
  const api = threads.api
  const [theme, set] = useState(document.documentElement.dataset.theme as Theme)
  const [visible, show] = useState(!mobile.matches)
  const writes = useRef(Promise.resolve())
  useEffect(() => {
    const resize = () => show(!mobile.matches)
    mobile.addEventListener('change', resize)
    return () => mobile.removeEventListener('change', resize)
  }, [])
  useLayoutEffect(() => {
    document.body.classList.toggle('collapsed', !visible)
  }, [visible])
  const choose = useCallback(
    (theme: Theme) => {
      set(theme)
      document.documentElement.dataset.theme = theme
      writes.current = writes.current
        .then(async () => {
          await api.call('/theme', { theme })
        })
        .catch(() => threads.notice('Тема изменена в этой вкладке. Не удалось сохранить выбор на диске.'))
    },
    [threads],
  )
  return { theme, choose, visible, show }
}

type Panel = 'map' | 'preferences' | 'sharing' | 'memory' | GraphRequest
function Kepos({ credential }: { credential: string }) {
  const [api] = useState(() => ownerApi(credential, remote))
  const [panel, setPanel] = useState<Panel | undefined>(
    start === 'guest' && !remote
      ? 'sharing'
      : start === 'math'
        ? { mode: 'yang', expression: 'sin(x)' }
        : undefined,
  )
  const [guard, warn] = useState('')
  const memory = useCallback((message = '') => {
    warn(message)
    setPanel('memory')
  }, [])
  const [threads] = useState(
    () =>
      new Threads(api, (error) => {
        if (error instanceof RequestError && error.status === 412) memory(error.message)
      }),
  )
  const { chat, chats, activity, notice, busy, draft, pending, temporary, revision, focus } =
    useSyncExternalStore(threads.subscribe, threads.snapshot)
  const [guest, badge] = useState(false)
  const [notes, notebook] = useState(false)
  const [edit, editor] = useState<Edit>()
  const working = activity.length > 0
  const navigation = useRef<Navigation>(null)
  const { theme, choose, visible, show } = useAppearance(threads)
  const hub = useModels(api, threads.notice, panel === 'memory', badge, memory)
  const { model, select, models, allowMultiple } = hub
  const actions = useActions(threads, editor, notebook, model, allowMultiple)
  const visuals = useMemo(
    () => ({
      plot: (expression: string) => setPanel({ mode: 'slope', expression }),
      diagram: (source: string) => <Diagram source={source} key={theme} />,
    }),
    [theme],
  )

  useEffect(() => {
    void threads.refresh()
  }, [threads])
  useEffect(() => {
    notebook(false)
    if (mobile.matches) show(false)
  }, [revision, show])
  useEffect(() => {
    if (!guest || panel === 'sharing') return
    const timer = setInterval(() => {
      void api
        .call('/guest', { action: 'status' })
        .then((info) => badge(!!info.expires))
        .catch(() => {})
    }, 5000)
    return () => clearInterval(timer)
  }, [guest, panel])
  useEffect(() => {
    if (!working && chat.id) void hub.scan()
  }, [working, chat.id, hub.scan])
  const open = useCallback(
    async (target: Target) => {
      const result = await threads.open(target)
      const previous = result?.turns.at(-1)?.model
      if (!previous) return result
      if (models.some((m) => m.id === previous)) select(previous)
      else threads.notice('Предыдущая модель недоступна. Выберите другую.')
      return result
    },
    [models, threads, select],
  )
  const fresh = useCallback(() => {
    threads.fresh()
  }, [threads])
  const close = () => setPanel(undefined)
  const hide = useCallback(() => show(false), [show])
  const invite = useCallback(() => setPanel('sharing'), [])
  const refresh = () => {
    threads.notice('')
    void threads.refresh()
    void hub.refresh()
    void hub.scan()
  }
  const missing = !model ? 'Запустите llama.cpp на порту 8080 или Ollama, затем нажмите ↻.' : ''
  return (
    <Visuals.Provider value={visuals}>
      <button id="shade" aria-label="Закрыть историю" hidden={!visible || !mobile.matches} onClick={hide} />
      <History
        {...{ chats, theme, choose, hide, fresh, guest, invite, busy: working, actions, open }}
        lock={remote ? lockRemote : undefined}
        id={chat.id}
        branch={chat.branch}
      />
      <main>
        <header>
          <button
            id="showHistory"
            className="icon"
            aria-label="Открыть историю Kepos"
            title="Открыть историю Kepos"
            onClick={() => show(true)}
          >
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
          <button
            id="refresh"
            className="icon"
            title="Обновить список моделей"
            aria-label="Обновить список моделей"
            disabled={busy}
            onClick={refresh}
          >
            ↻
          </button>
          {hub.canLaunch && (
            <button
              id="start"
              disabled={working || hub.loading}
              onClick={() => hub.load().catch((e) => threads.notice(describe(e)))}
            >
              Запустить Qwen
            </button>
          )}
          <div className="spacer" />
          <button id="memory" onClick={() => memory()}>
            Память <span id="loaded">{hub.scanError ? '?' : loaded(hub.memory)}</span>
          </button>
          <button
            id="settings"
            disabled={working}
            aria-label="Настройки моделей"
            onClick={() => setPanel('preferences')}
          >
            Настройки
          </button>
          {chat.id && (
            <button
              id="openMap"
              aria-label="Карта беседы"
              title={busy ? 'Карта будет доступна после ответа' : 'Карта беседы'}
              disabled={busy}
              onClick={() => setPanel('map')}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <circle cx="5" cy="4" r="2.2" />
                <circle cx="5" cy="16" r="2.2" />
                <circle cx="15" cy="16" r="2.2" />
                <path d="M5 6v8M5 7c0 5 10 0 10 7" />
              </svg>
              Карта
            </button>
          )}
          <button id="notes" aria-controls="notebook" aria-expanded={notes} onClick={() => notebook(!notes)}>
            Заметки <span id="count">{chat.notes.length + temporary.length}</span>
          </button>
        </header>
        <Feed key={revision} ref={navigation} chat={chat} pending={pending} actions={actions} />
        <Composer
          value={draft}
          change={threads.type}
          send={() => {
            void threads.send({ model, allowMultiple })
          }}
          stop={threads.stop}
          notice={notice || missing}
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
      {panel === 'map' && (
        <Suspense fallback={null}>
          <ConversationMap
            api={api}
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
      {panel === 'sharing' && <Sharing {...{ api, hub, close, badge }} />}
      {panel === 'memory' && <MemoryPanel {...{ api, hub, close }} message={guard} edit={editor} />}
      {panel === 'preferences' && <Preferences {...{ api, hub, close, memory }} />}
      {typeof panel === 'object' && <Graph initial={panel} close={close} ask={threads.prefill} />}
      {edit && <Editor key={edit.title} edit={edit} close={() => editor(undefined)} />}
    </Visuals.Provider>
  )
}
createRoot(document.getElementById('root')!).render(
  remote ? <Remote>{(key) => <Kepos credential={key} />}</Remote> : <Kepos credential={token} />,
)
