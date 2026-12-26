import { useCallback, useEffect, useRef, useState } from 'react'
import { RequestError, describe } from '../api/transport'
import type { Memory, Model, OwnerApi } from '../api/owner'

export function useModels(
  api: OwnerApi,
  notice: (text: string) => void,
  memoryOpen: boolean,
  onGuest: (active: boolean) => void,
  onGuard: (message: string) => void,
) {
  const [models, setModels] = useState<Model[]>([])
  const [model, select] = useState('')
  const [canLaunch, enable] = useState(false)
  const [loading, setLoading] = useState(false)
  const [allowMultiple, permit] = useState(false)
  const [memory, setMemory] = useState<Memory>()
  const [scanError, report] = useState('')
  const listing = useRef(0)
  const scanning = useRef(0)
  const timer = useRef<number>(undefined)
  const scan = useCallback(async () => {
    const version = ++scanning.current
    try {
      const data = await api.call('/memory')
      if (version === scanning.current) {
        setMemory(data)
        report('')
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
      setModels(catalog.models)
      select((prior) => (catalog.models.some((m) => m.id === prior) ? prior : (catalog.models[0]?.id ?? '')))
      onGuest(catalog.guest)
      enable(catalog.canLaunch && !catalog.models.some((m) => m.id === 'llama'))
      return catalog.models
    } catch (error) {
      if (version === listing.current) notice(describe(error))
    }
  }, [api, notice, onGuest])
  useEffect(() => {
    void refresh()
    return () => clearTimeout(timer.current)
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
  async function load(id?: string) {
    setLoading(true)
    try {
      if (id) await api.call('/load', { id, allowMultiple })
      else await api.call('/start', { allowMultiple })
      notice('Запускаю llama.cpp. Подождите загрузки модели…')
      let count = 0
      const poll = async () => {
        if ((await refresh())?.some((m) => m.id === 'llama')) {
          select('llama')
          notice('Модель готова.')
          setLoading(false)
          void scan()
        } else if (++count < 40) timer.current = window.setTimeout(poll, 3000)
        else {
          notice('Проверьте окно запуска и обновите список.')
          setLoading(false)
        }
      }
      timer.current = window.setTimeout(poll, 3000)
      return true
    } catch (error) {
      setLoading(false)
      if (error instanceof RequestError && error.status === 412) {
        onGuard(error.message)
        return false
      }
      throw error
    }
  }
  return {
    models,
    model,
    select,
    canLaunch,
    loading,
    load,
    allowMultiple,
    permit,
    memory,
    scan,
    scanError,
    refresh,
  }
}
export type Models = ReturnType<typeof useModels>
