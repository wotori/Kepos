import { tr, useLanguage } from '../i18n'
import { powerMode } from '../state/energy'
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
import { ReadingControls } from '../owner/ReadingControls'
import { shortcut } from '../owner/shortcuts'
import { Composer } from '../components/Composer'
import { QuestionQueue } from '../components/QuestionQueue'
import { SettingsDialog } from '../owner/Appearance'
import { useTypography } from '../owner/useTypography'
import { Visuals } from '../markdown/Markdown'
import { Graph, type GraphRequest } from '../math/Graph'
import { Editor, useActions, type Edit } from '../owner/Editor'
import { ProjectBadge } from '../owner/Projects'
import { History } from '../owner/History'
import { Feed, type Navigation } from '../owner/Feed'
import { Notebook } from '../owner/Notebook'
import { Threads } from '../state/threads'
import { siteClient } from './client'
import type { Config, Provider } from './local'
import { Connect } from './Connect'
import { TreeTransfer } from '../owner/TreeTransfer'
import { Welcome } from './Welcome'
import '../style.css'
import '../owner/style.css'
import './site.css'

const ConversationMap = lazy(() => import('../owner/ConversationMap'))
const narrow = matchMedia('(max-width:920px)')

function Site() {
  useLanguage()
  const [client] = useState(siteClient)
  const [threads] = useState(() => new Threads(client.api))
  const {
    chat,
    chats,
    projects,
    power,
    replyLength,
    activity,
    busy,
    notice,
    draft,
    pending,
    revision,
    focus,
    temporary,
  } = useSyncExternalStore(threads.subscribe, threads.snapshot)
  const [importing, setImporting] = useState(false)
  const [persistent, setPersistent] = useState(false)
  const [offline, setOffline] = useState(false)
  const [provider, setProvider] = useState<Provider>()
  const [models, setModels] = useState<Model[]>([])
  const [model, select] = useState('')
  const [theme, choose] = useState<Theme>('green')
  const appearance = useTypography(theme, choose, false)
  const [visible, show] = useState(!narrow.matches)
  const [edit, editor] = useState<Edit>()
  const [notes, notebook] = useState(false)
  const [panel, setPanel] = useState<'connect' | 'map' | 'tree' | GraphRequest>()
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
    document.body.classList.toggle('collapsed', !visible || (!provider && !offline))
  }, [theme, visible, provider, offline])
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
    setOffline(false)
    client.connect(config, list)
    threads.setPower(
      config.provider === 'airllm' ? powerMode(document.documentElement.dataset.mode) : 'standard',
    )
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
  if (!provider && !offline)
    return (
      <>
        <Welcome
          connected={connected}
          openFile={() => setImporting(true)}
          openHistory={async () => {
            await client.enable()
            await threads.refresh()
            setPersistent(true)
            setOffline(true)
            show(true)
          }}
        />
        {importing && (
          <TreeTransfer
            threads={threads}
            close={() => setImporting(false)}
            imported={() => setOffline(true)}
          />
        )}
      </>
    )
  return (
    <Visuals.Provider value={visuals}>
      <button
        id="shade"
        aria-label={tr('Закрыть историю')}
        hidden={!visible || !narrow.matches}
        onClick={() => show(false)}
      />
      <History
        threads={threads}
        visitTurn={async ({ id, branch, turn }) => {
          // Standalone Web has no owner URLs. Reveal the local turn after the new feed mounts.
          const data = await open({ id, branch })
          if (!data) return
          if (!data.turns.some((t) => t.id === turn))
            return threads.notice(tr('Этого сообщения нет в выбранной ветке.'))
          const opened = threads.snapshot().revision
          requestAnimationFrame(() => {
            if (threads.snapshot().revision === opened) navigation.current?.goTo(turn)
          })
        }}
        {...{ chats, projects, open, busy: working, actions }}
        hide={() => show(false)}
        guest={false}
        persistent={persistent}
        id={chat.id}
        branch={chat.branch}
      />
      <main>
        <header>
          <button
            id="showHistory"
            className="icon"
            aria-label={tr('Открыть историю')}
            onClick={() => show(true)}
          >
            ☰<span className="kepos-mark" aria-hidden />
          </button>
          {provider && (
            <select
              id="model"
              aria-label={tr('Локальная модель')}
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
          )}
          <button aria-haspopup="dialog" id="connection" onClick={() => setPanel('connect')}>
            {tr('Настройки')}
          </button>
          <div className="spacer" />
          {chat.id && (
            <button
              id="openMap"
              disabled={busy}
              title={
                busy
                  ? tr('Карта будет доступна после ответа')
                  : tr('Карта беседы · Дерево 3D —') + ' ' + shortcut('T')
              }
              onClick={() => setPanel('map')}
            >
              {tr('Карта')}
            </button>
          )}
          <button id="notes" aria-expanded={notes} onClick={() => notebook(!notes)}>
            {tr('Заметки ·') + ' '}
            {chat.notes.length + temporary.length}
          </button>
          <ReadingControls openTree={chat.id && !busy ? () => setPanel('tree') : undefined} />
        </header>
        <Feed key={revision} ref={navigation} chat={chat} pending={pending} actions={actions} />
        <Composer
          power={
            provider === 'airllm' ? { mode: power, change: threads.setPower, engine: 'airllm' } : undefined
          }
          replyLength={replyLength}
          setReplyLength={threads.setReplyLength}
          value={draft}
          change={threads.type}
          send={() => void threads.send({ model, allowMultiple: false })}
          addToQueue={() => void threads.send({ model, allowMultiple: false }, 'queue')}
          stop={threads.stop}
          notice={
            notice ||
            (provider
              ? persistent
                ? tr('История сохраняется в этом браузере.')
                : tr('История исчезнет при перезагрузке вкладки.')
              : tr('Для продолжения подключите модель в «Настройки → Сервер».'))
          }
          busy={busy}
          queued={activity.indexOf(chat.branch) > 0}
          enqueue={!busy && working}
          focus={focus}
        >
          <ProjectBadge projects={projects} project={chat.project} />
          <BranchBar api={threads.api} prune={actions.prune} chat={chat} activity={activity} open={open} />
          <QuestionQueue threads={threads} />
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
        <SettingsDialog
          appearance={appearance}
          close={close}
          working={working}
          site
          startWithModels={!provider}
        >
          <p>
            {tr(
              'При смене сервера следующий вопрос отправит ему до 12 предыдущих пар сообщений. Для отдельного диалога начните новую беседу.',
            )}
          </p>
          <Connect initial={provider} connected={connected} />
          {provider && (
            <button
              disabled={busy}
              onClick={() => {
                client.disconnect()
                setProvider(undefined)
                setOffline(persistent)
                setModels([])
                select('')
                close()
              }}
            >
              {tr('Отключить сервер')}
            </button>
          )}
          <p>
            {persistent
              ? tr(
                  'Отключение забывает ключ. История останется в этом браузере. Удалить отдельную беседу можно через её меню.',
                )
              : tr('Отключение забывает ключ. Чтобы очистить историю, перезагрузите вкладку.')}
          </p>
        </SettingsDialog>
      )}
      {(panel === 'map' || panel === 'tree') && (
        <Suspense fallback={null}>
          <ConversationMap
            key={chat.id}
            initialTree={panel === 'tree'}
            {...{ threads, chat, model, actions, open, navigation, close }}
            allowMultiple={false}
          />
        </Suspense>
      )}
      {typeof panel === 'object' && <Graph initial={panel} close={close} ask={threads.prefill} />}
      {edit && <Editor key={edit.title} edit={edit} close={() => editor(undefined)} />}
    </Visuals.Provider>
  )
}
const root = document.getElementById('root')!
if (window.top !== window.self) root.textContent = tr('Откройте Kepos в отдельной вкладке.')
else createRoot(root).render(<Site />)
