import { tr } from '../i18n'
import { LibraryFilter, type Library } from './LibraryFilter'
import { PruneButton } from './PruneButton'
import type { Actions } from './Editor'
import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { OwnerApi, Project, Summary, Target } from '../api/owner'
import { Modal } from '../components/Modal'
import { arrangement, seed, crownRenderer } from './gardenLayout'
import { useGardenWind, type WindClock } from './useGardenWind'
import { GardenOrbit, insightLabel, orbitPainter } from './GardenOrbit'
import { GardenPreview } from './GardenPreview'
import { useShortcut } from './shortcuts'
import GardenScene from './GardenScene'
import { calendar, dayLabel, type Plant } from './gardenSpace'
import type { orbit } from './treeCamera'
import './garden.css'
import { DirectionOverview, DirectionEditor, directionTitle } from './GardenDirections'

const GardenWalk = lazy(() => import('./walk/GardenWalk'))

type Props = {
  refresh: () => Promise<void>
  prune: Actions['prune']
  api: OwnerApi
  projects: Project[]
  chats: Summary[]
  library: Library
  current: Target
  busy: boolean
  close: () => void
  visit: (target: Target, turn?: string) => void
}

const Crown = memo(function Crown({
  chat,
  reflected,
  wind,
}: {
  chat: Summary
  reflected: boolean
  wind?: WindClock
}) {
  const svg = useRef<SVGSVGElement>(null)
  const draw = useMemo(() => crownRenderer(chat, reflected), [chat, reflected])
  useLayoutEffect(() => {
    if (!draw || !svg.current) return
    const [stem, twig, junction, bud, dot] = svg.current.querySelectorAll('path')
    const halo = svg.current.querySelector<SVGGElement>('.insight-orbit')
    const shine =
      halo && orbitPainter(halo, seed(chat.id + 'wind'), draw.height, 3.8, ([x, y, z]) => [x, z * 0.3 - y])
    const paint = (seconds?: number) => {
      shine?.(seconds)
      const paths = draw(seconds)
      stem.setAttribute('d', paths.stems)
      twig.setAttribute('d', paths.twigs)
      junction.setAttribute('d', paths.junctions)
      bud.setAttribute('d', paths.buds)
      dot.setAttribute('d', paths.dots)
    }
    paint(wind?.time)
    return wind?.watch(svg.current, paint)
  }, [draw, wind, chat.id])
  if (!draw) return <small>{tr('Нет данных о ветках')}</small>
  return (
    <svg ref={svg} viewBox="-100 -162 200 178" preserveAspectRatio="xMidYMax meet" aria-hidden="true">
      <g fill="none" stroke="currentColor">
        <ellipse cx="0" cy="0" rx="27" ry="6" opacity=".36" strokeDasharray="1 4" />
        <ellipse cx="0" cy="0" rx="17" ry="3.5" opacity=".28" />
        <path strokeWidth="1.5" opacity=".92" />
        <path strokeWidth="1.1" opacity=".7" />
        <path strokeWidth="1" />
        <path strokeWidth="1.3" />
      </g>
      <path fill="currentColor" />
      {!!chat.insights && <GardenOrbit />}
    </svg>
  )
})

// Keep native buttons for keyboard navigation but draw only nearby rows.
function Grove({
  children,
  index,
  height,
  width,
}: {
  children: (visible: boolean) => React.ReactNode
  index: number
  height: number
  width: number
}) {
  const row = useRef<HTMLDivElement>(null)
  const [visible, show] = useState(false)
  useLayoutEffect(() => {
    const observer = new IntersectionObserver(([entry]) => show(entry.isIntersecting), {
      rootMargin: '300px',
    })
    observer.observe(row.current!)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={row} className="garden-row" style={{ height }}>
      <svg
        className="garden-contour"
        viewBox="0 0 1000 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ transform: index % 2 ? 'scaleX(-1)' : undefined }}
      >
        {Array.from({ length: 6 }, (_, i) => (
          <path
            key={i}
            d={`M0 ${50 + i * 3} Q160 ${8 + i * 7} 350 ${41 + i * 4} T690 ${42 + i * 6} T1000 ${45 + i * 5}`}
            opacity={0.28 - i * 0.04}
          />
        ))}
      </svg>
      <div
        className="garden-grove"
        style={{ transform: 'translateX(' + (index % 2 ? 1 : -1) * width * 0.095 + 'px)' }}
      >
        {children(visible)}
      </div>
    </div>
  )
}

export default function Garden({
  api,
  refresh,
  prune,
  projects,
  chats,
  library,
  current,
  busy,
  close,
  visit,
}: Props) {
  const [walking, walk] = useState(false)
  const { wind, enabled, toggle } = useGardenWind(walking)
  const viewport = useRef<HTMLDivElement>(null)
  const [size, resize] = useState({ width: 0, height: 0, aspect: 1 })
  const [preview, showPreview] = useState('')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  function hidePreview() {
    window.clearTimeout(timer.current)
    showPreview('')
  }
  useShortcut('Escape', preview ? hidePreview : undefined, 'garden')
  const [overview, setOverview] = useState(() => window.innerWidth >= 1000)
  const [editing, edit] = useState<Summary>()
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1000px)')
    const adjust = () => setOverview(desktop.matches)
    desktop.addEventListener('change', adjust)
    return () => desktop.removeEventListener('change', adjust)
  }, [])
  const [query, search] = useState('')
  const [picked, pick] = useState(current)
  const [zoom, scale] = useState<number | 'fit'>(0)
  const pattern = query.toLowerCase().trim()
  const [space, setSpace] = useState(false)
  const [reflected, reflect] = useState(false)
  const [day, setDay] = useState('')
  const [project, setProject] = useState('')
  const hasTopics = chats.some((chat) => chat.topicSizes?.length)
  const camera = useRef<ReturnType<typeof orbit> | null>(null)
  const scoped = useMemo(
    () =>
      chats.flatMap((chat) => {
        if (project && (chat.project ?? 'none') !== project) return []
        if (chat.label.toLowerCase().includes(pattern)) return [{ chat, branch: 'root' }]
        const match = chat.branches.find((b) => b.title.toLowerCase().includes(pattern))
        return match ? [{ chat, branch: match.id }] : []
      }),
    [chats, pattern, project],
  )
  const matches = useMemo(() => {
    const accepted = new Set(library.visible)
    return scoped.filter(({ chat }) => accepted.has(chat))
  }, [scoped, library.visible])
  const days = useMemo(() => calendar(matches), [matches])
  const filter = space && days.has(day) ? day : ''
  const scope = useMemo(
    () => new Set(scoped.filter(({ chat }) => !filter || dayLabel(chat) === filter).map(({ chat }) => chat)),
    [scoped, filter],
  )
  const visibleDays = useMemo(() => (filter ? new Map([[filter, days.get(filter)!]]) : days), [filter, days])
  const results = filter ? days.get(filter)! : matches
  const selected = results.find(({ chat }) => chat.id === picked.id) ?? results[0]
  const active = selected?.chat
  const branch =
    active?.id === picked.id &&
    (picked.branch === 'root' || active.branches.some((b) => b.id === picked.branch))
      ? picked.branch
      : selected?.branch
  const { columns, rows, spacing, rise } = arrangement(results.length, size.width, size.height, zoom)
  const fit = zoom === 'fit'
  const level = fit ? 0 : zoom
  function chooseTree({ chat, branch: target }: Plant) {
    pick({ id: chat.id, branch: chat.id === active.id ? branch : target })
    window.clearTimeout(timer.current)
    // Don't move the tree out from under a double click when the panel first opens.
    if (preview) showPreview(chat.id)
    else timer.current = window.setTimeout(() => showPreview(chat.id), 250)
  }
  function openTree({ chat, branch: target }: Plant) {
    if (!busy || current.id === chat.id)
      visit({ id: chat.id, branch: active.id === chat.id ? branch : target })
  }
  const blocked = busy && active?.id !== current.id
  useLayoutEffect(() => {
    const node = viewport.current!
    const observer = new ResizeObserver(([entry]) =>
      resize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
        // The orbit camera handles viewport resizing. Keep the same 3D scene
        // (and camera pose) when a preview takes part of the available space.
        aspect:
          (node.parentElement!.clientWidth - node.offsetLeft) / Math.max(1, node.parentElement!.clientHeight),
      }),
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!space) viewport.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }, [columns, rise, pattern, active?.id, space])

  return createPortal(
    <Modal
      id="garden"
      title={tr('Сад')}
      close={close}
      tools={
        <>
          <span className="garden-count">
            {pattern || filter || project || library.selected.length ? results.length + ' / ' : ''}
            {chats.length}
            <span>
              {' '}
              {tr('· вопросов') + ' '}
              {results.reduce((n, { chat }) => n + chat.questions, 0)}
              {' ' + tr('· ответвлений')} {results.reduce((n, { chat }) => n + chat.branches.length, 0)}
            </span>
          </span>
          <input
            type="search"
            placeholder={tr('Найти беседу или ветку')}
            aria-label={tr('Поиск в саду')}
            value={query}
            onChange={(e) => {
              hidePreview()
              search(e.target.value)
              setDay('')
              pick({ id: '', branch: 'root' })
            }}
          />
        </>
      }
    >
      {chats.length > 0 && (
        <div className="garden-structure">
          <button
            className="toggle-directions"
            aria-pressed={overview}
            onClick={() => setOverview(!overview)}
          >
            {tr('Направления')}
          </button>
          <button
            className="garden-wind"
            aria-pressed={enabled}
            aria-label={tr('Ветер')}
            title={enabled ? tr('Выключить ветер') : tr('Включить ветер')}
            onClick={toggle}
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M3 8h9a3 3 0 1 0-3-3M2 12h17a2.5 2.5 0 1 0-2.5-2.5M5 16h9a3 3 0 1 1-3 3" />
            </svg>
            <span>{tr('Ветер')}</span>
          </button>
          <LibraryFilter
            filter={library}
            garden
            onChange={() => {
              hidePreview()
              setDay('')
            }}
          />
          {!!projects.length && (
            <select
              className="garden-project"
              aria-label={tr('Проект в саду')}
              value={project}
              onChange={(e) => {
                hidePreview()
                setDay('')
                setProject(e.target.value)
              }}
            >
              <option value="">{tr('Все проекты')}</option>
              <option value="none">{tr('Без проекта')}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          {hasTopics && (
            <>
              <div className="garden-mode" role="group" aria-label={tr('Структура деревьев')}>
                <button aria-pressed={!reflected} onClick={() => reflect(false)}>
                  {tr('Оригинал')}
                </button>
                <button aria-pressed={reflected} onClick={() => reflect(true)}>
                  {tr('После рефлексии')}
                </button>
              </div>
              <span>
                {reflected
                  ? tr('Для бесед без рефлексии показан оригинал')
                  : tr('Деревья по реальным ответвлениям')}
              </span>
            </>
          )}
        </div>
      )}
      <div className="garden-tools">
        <div className="garden-mode" role="group" aria-label={tr('Вид сада')}>
          <button aria-pressed={!space} onClick={() => setSpace(false)}>
            2D
          </button>
          <button aria-pressed={space} onClick={() => setSpace(true)}>
            {tr('3D · по дням')}
          </button>
          <button
            type="button"
            className="garden-walk-start"
            disabled={!active}
            aria-label={tr('Прогулка')}
            title={tr('Прогулка по саду на весь экран')}
            onClick={() => walk(true)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              stroke="currentColor"
              fill="none"
              strokeWidth="1.3"
              aria-hidden="true"
            >
              <path d="M1 6V1h5m4 0h5v5m0 4v5h-5m-4 0H1v-5" />
            </svg>
            {tr('Прогулка')}
          </button>
        </div>
        {space ? (
          <>
            <select
              aria-label={tr('День беседы')}
              value={filter}
              onChange={(e) => {
                hidePreview()
                setDay(e.target.value)
              }}
            >
              <option value="">
                {tr('Все дни ·') + ' '}
                {days.size}
              </option>
              {[...days].map(([date, plants]) => (
                <option key={date} value={date}>
                  {date} · {plants.length}
                </option>
              ))}
            </select>
            <span className="garden-help">
              {tr('Вращайте мышью · Shift для сдвига · колесо для масштаба')}
            </span>
            <button aria-label={tr('Отдалить сад')} onClick={() => camera.current?.zoomBy(1 / 1.3)}>
              −
            </button>
            <button
              aria-label={tr('Сбросить вид сада')}
              title={tr('Сбросить вид')}
              onClick={() => camera.current?.reset()}
            >
              ↺
            </button>
            <button aria-label={tr('Приблизить сад')} onClick={() => camera.current?.zoomBy(1.3)}>
              ＋
            </button>
          </>
        ) : (
          <>
            <span className="garden-legend">
              {tr('Клик — просмотр')}
              <span>{' ' + tr('· двойной клик — открыть беседу')}</span>
            </span>
            <button className="garden-fit" aria-pressed={fit} onClick={() => scale(fit ? 0 : 'fit')}>
              {tr('Весь сад')}
            </button>
            <button
              aria-label={tr('Уменьшить деревья')}
              disabled={fit || level <= -2}
              onClick={() => scale(level - 1)}
            >
              −
            </button>
            <button aria-label={tr('Исходный масштаб')} onClick={() => scale(0)}>
              {fit ? '1:1' : Math.round(100 * 1.4 ** level) + '%'}
            </button>
            <button
              aria-label={tr('Увеличить деревья')}
              disabled={level >= 2}
              onClick={() => scale(fit ? 0 : level + 1)}
            >
              ＋
            </button>
          </>
        )}
      </div>
      <div className="garden-workspace">
        {overview && chats.length > 0 && (
          <DirectionOverview
            library={library}
            scope={scope}
            changed={() => {
              hidePreview()
              if (window.innerWidth < 1000) setOverview(false)
            }}
          />
        )}
        <div
          className="garden-view"
          role="group"
          aria-label={tr('Деревья бесед')}
          tabIndex={-1}
          data-focus
          data-compact={spacing < 105 || rise < 105 || undefined}
          ref={viewport}
        >
          {!active && (
            <p>
              {chats.length
                ? tr('Нет совпадений.')
                : tr('После первого ответа здесь вырастет дерево беседы.')}
            </p>
          )}
          {space && active && size.width > 0 && (
            <GardenScene
              wind={wind}
              reflected={reflected}
              days={visibleDays}
              aspect={size.aspect}
              camera={camera}
              active={active.id}
              select={chooseTree}
              open={openTree}
            />
          )}
          {!space &&
            size.width > 0 &&
            Array.from({ length: rows }, (_, i) => (
              <Grove key={i} index={i} height={rise} width={columns === 1 ? 0 : spacing}>
                {(visible) =>
                  results.slice(i * columns, (i + 1) * columns).map((plant) => {
                    const { chat } = plant
                    const chosen = active.id === chat.id
                    const sway = seed(chat.id + 'soil') - 0.5
                    return (
                      <button
                        key={chat.id}
                        className="garden-tree"
                        aria-pressed={chosen}
                        data-insight={!!chat.insights || undefined}
                        aria-label={chat.label + insightLabel(chat.insights)}
                        title={
                          chat.label +
                          ' ' +
                          tr('· вопросов') +
                          ' ' +
                          chat.questions +
                          ' ' +
                          tr('· веток') +
                          ' ' +
                          chat.branches.length +
                          insightLabel(chat.insights)
                        }
                        style={{ width: spacing, transform: 'translateY(' + sway * rise * 0.13 + 'px)' }}
                        onClick={() => chooseTree(plant)}
                        onDoubleClick={() => openTree(plant)}
                      >
                        {visible && (
                          <Crown
                            wind={Math.min(spacing, rise) > 56 ? wind : undefined}
                            chat={chat}
                            reflected={reflected}
                          />
                        )}
                        <span>{chat.label}</span>
                      </button>
                    )
                  })
                }
              </Grove>
            ))}
        </div>
        {active && preview === active.id && (
          <GardenPreview
            key={active.id + '/' + branch}
            api={api}
            id={active.id}
            title={active.label}
            branch={branch}
            close={hidePreview}
          />
        )}
      </div>
      {active && (
        <div className="garden-details">
          <div>
            <strong title={active.label}>
              {!!active.insights && (
                <span className="garden-star" role="img" aria-label={tr('Инсайтов') + ' ' + active.insights}>
                  ★ {active.insights}
                </span>
              )}
              {active.label}
            </strong>
            <p>
              {space && !blocked && (
                <span
                  title={
                    active.estimatedDate
                      ? tr('Приблизительно по дате изменения старого файла')
                      : tr('День начала беседы или импорта')
                  }
                >
                  {active.estimatedDate ? '≈ ' : ''}
                  {dayLabel(active)} ·{' '}
                </span>
              )}
              {reflected &&
                !blocked &&
                (active.topicSizes
                  ? tr('Тем') + ' ' + active.topicSizes.length + ' · '
                  : tr('Оригинал ·') + ' ')}
              {blocked
                ? tr('Дождитесь завершения ответа в открытой беседе.')
                : tr('Вопросов') +
                  ' ' +
                  active.questions +
                  ' ' +
                  tr('· Ответвлений') +
                  ' ' +
                  active.branches.length}
            </p>
            <button
              className="tree-directions"
              disabled={busy}
              aria-label={tr('Изменить направления')}
              title={directionTitle(active)}
              onClick={() => edit(active)}
            >
              <span>{directionTitle(active)}</span>
              {tr('Изменить')}
            </button>
          </div>
          {!!active.branches.length && (
            <select
              aria-label={tr('Ветка беседы')}
              value={branch}
              onChange={(e) => pick({ id: active.id, branch: e.target.value })}
            >
              <option value="root">
                {(active.insights ?? 0) > active.branches.reduce((sum, b) => sum + (b.insights ?? 0), 0) &&
                  '★ '}
                {tr('Основная линия')}
              </option>
              {active.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.insights ? '★ ' : ''}
                  {b.title} · {b.questions}
                </option>
              ))}
            </select>
          )}
          <PruneButton id={active.id} branch={branch} prune={prune} disabled={busy} after={pick} />
          <button className="primary" disabled={blocked} onClick={() => visit({ id: active.id, branch })}>
            {branch === 'root' ? tr('Открыть беседу') : tr('Открыть ветку')} ↗
          </button>
        </div>
      )}
      {walking && active && (
        <Suspense fallback={null}>
          <GardenWalk
            api={api}
            initial={{ id: active.id, branch }}
            plants={results}
            reflected={reflected}
            busy={busy}
            current={current}
            visit={visit}
            breeze={enabled}
            close={() => walk(false)}
          />
        </Suspense>
      )}
      {editing && (
        <DirectionEditor
          chat={editing}
          chats={chats}
          api={api}
          refresh={refresh}
          close={() => edit(undefined)}
        />
      )}
    </Modal>,
    document.body,
  )
}
