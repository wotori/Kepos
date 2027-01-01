import { ekzaTransport } from '../api/access'
import { tr } from '../i18n'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RequestError, describe } from '../api/transport'
import type { CoreCapabilities, Memory, Model, OwnerApi } from '../api/owner'

function modelOption(model: Model, loading: string, resident: Set<string>) {
  if (!model.load) return resident.has(model.id) ? model.name + ' · ' + tr('в памяти') : model.name
  if (loading === model.name) return model.name + ' ' + tr('· загрузка…')
  return model.name + ' ' + tr('· загрузить в память')
}

// A service or process row is not a selectable model. Only use IDs shared
// by the current host's memory snapshot and its ready catalog.
export function residentIds(memory?: Memory) {
  return new Set(memory?.rows.map((row) => row.modelId ?? row.id))
}

export type ModelGuard = (message: string, pick?: (id: string) => void) => void

// Save only explicit main-chat choices, never private chat selections.
// A blank value means a switch failed or was interrupted. Reloading must
// neither auto-start a model nor send to the first model in the catalog.
const tabChoice = 'kepos.selectedModel'

type Destination = {
  select: (id: string) => void
  notice: (message: string) => void
  guard?: ModelGuard
}
type Switch = { entry: Model; destination?: Destination }

export function useModels(
  api: OwnerApi,
  notice: (text: string) => void,
  memoryOpen: boolean,
  onGuest: (active: boolean) => void,
  onGuard: (message: string) => void,
) {
  const [entries, setEntries] = useState<Model[]>([])
  // The server preset is a settings action, even when it shares weights with
  // an Ollama tag. Only the verified llama.cpp model belongs in a picker.
  const launcher = entries.find((m) => m.load === 'launcher')
  const models = useMemo(() => entries.filter((m) => m.load !== 'launcher'), [entries])
  const [capabilities, setCapabilities] = useState<{
    studio: boolean
    protocol: boolean
    agent: boolean
    projectReview: boolean
    tasks: boolean
    artStream: boolean
    computer?: string
    core?: CoreCapabilities
    attachments?: { pdf: boolean }
  }>()
  // The Ekza picker loads a new session on the same origin. Wait for its
  // catalog before reading the saved choice, even on a page reload.
  const scope = useRef(tabChoice)
  const [initial] = useState(() => (ekzaTransport() ? null : sessionStorage.getItem(tabChoice)))
  const [selection, setSelection] = useState(initial ?? '')
  const [loading, setLoading] = useState('')
  const [waiting, wait] = useState<Switch>()
  const explicit = useRef(initial !== null)
  const launching = useRef(false)
  // Never send a file id or quietly fall back to a different engine.
  const model = models.find((m) => !m.load && m.id === selection)?.id ?? ''
  const select = useCallback((id: string) => {
    explicit.current = true
    sessionStorage.setItem(scope.current, id.startsWith('gguf:') || id === 'launcher' ? '' : id)
    setSelection(id)
  }, [])
  const restore = useCallback(
    (id: string) => {
      if (explicit.current) return
      const saved = models.find((m) => !m.load && m.id === id)
      setSelection(saved?.id ?? '')
      if (!saved) notice(tr('Предыдущая модель недоступна. Выберите другую.'))
    },
    [models, notice],
  )
  const [allowMultiple, permit] = useState(false)
  const [memory, setMemory] = useState<Memory>()
  const resident = useMemo(() => residentIds(memory), [memory])
  const [scanError, report] = useState('')
  const listing = useRef(0)
  const scanning = useRef(0)
  const scan = useCallback(async () => {
    const version = ++scanning.current
    try {
      const data = await api.call('/memory')
      if (version === scanning.current) {
        setMemory(data)
        report('')
        return data
      }
    } catch (error) {
      if (version === scanning.current) {
        report(describe(error))
        setMemory(undefined)
      }
    }
  }, [api])
  const refresh = useCallback(async () => {
    const version = ++listing.current
    try {
      const catalog = await api.call('/catalog')
      if (version !== listing.current) return
      const ekza = ekzaTransport()
      const computer = ekza && (catalog.computer || ekza.computer)
      const key = ekza ? tabChoice + '.ekza.' + (ekza.resumeKey || computer || 'legacy') : tabChoice
      const changed = scope.current !== key
      const saved = changed ? sessionStorage.getItem(key) : null
      if (changed) {
        scope.current = key
        explicit.current = saved !== null
      }
      setCapabilities({
        computer,
        core: catalog.core,
        attachments: catalog.attachments?.version === 1 ? catalog.attachments : undefined,
        studio: catalog.studio === true,
        protocol: catalog.turnProtocol === 1,
        artStream: catalog.artStream === true,
        tasks: catalog.ownerTasks === 1,
        agent: catalog.turnProtocol === 1 && catalog.agentAvailable === true,
        projectReview: catalog.projectReview === 1,
      })
      setEntries(catalog.models)
      setSelection((prior) => {
        const current = changed ? saved : prior
        if (current && catalog.models.some((m) => m.id === current)) return current
        if (explicit.current || current) return ''
        return catalog.models.find((m) => !m.load)?.id ?? ''
      })
      onGuest(catalog.guest)
      return catalog.models
    } catch (error) {
      if (version === listing.current) notice(describe(error))
    }
  }, [api, notice, onGuest])
  useEffect(() => {
    void refresh()
    return () => {
      listing.current++
    }
  }, [refresh])
  useEffect(() => {
    void scan()
    const id = setInterval(
      () => {
        if (!document.hidden) void scan()
      },
      memoryOpen ? 5000 : 30000,
    )
    return () => clearInterval(id)
  }, [memoryOpen, scan])
  async function choose(id: string, destination?: Destination) {
    const entry = entries.find((m) => m.id === id)
    if (!entry || launching.current) return
    const target = destination ?? { select, notice, guard: onGuard }
    target.select(entry.load === 'launcher' ? '' : entry.id)
    target.notice('')
    wait(undefined)
    if (!entry.load) return
    launching.current = true
    setLoading(entry.name)
    try {
      const { model: ready } =
        entry.load === 'launcher'
          ? await api.call('/start', { allowMultiple })
          : await api.call('/load', { id: entry.load, allowMultiple })
      if (!ready?.id.startsWith('llama:') || (entry.load !== 'launcher' && ready.file !== entry.load))
        throw Error(tr('Сервер не подтвердил выбранную модель. Обновите список.'))
      // A catalog requested before startup must not overwrite this receipt.
      listing.current++
      setEntries((list) => [ready, ...list.filter((m) => m.id !== entry.id && !m.id.startsWith('llama:'))])
      target.select(ready.id)
      target.notice(tr('Готова ·') + ' ' + ready.name)
      void scan()
    } catch (error) {
      target.select('')
      if (error instanceof RequestError && error.status === 412 && target.guard) {
        wait({ entry, destination })
        target.guard(
          tr('Для запуска') +
            ' ' +
            entry.name +
            ' ' +
            tr('выгрузите текущую модель. Затем загрузка продолжится автоматически.'),
        )
      } else target.notice(describe(error))
    } finally {
      launching.current = false
      setLoading('')
    }
  }
  return {
    capabilities,
    launcher,
    models,
    model,
    selection,
    select,
    restore,
    loading,
    choose,
    waiting,
    cancel: () => wait(undefined),
    resume: () => waiting && choose(waiting.entry.id, waiting.destination),
    allowMultiple,
    permit,
    memory,
    resident,
    option: (m: Model) => modelOption(m, loading, resident),
    scan,
    scanError,
    refresh,
  }
}
export type Models = ReturnType<typeof useModels>
