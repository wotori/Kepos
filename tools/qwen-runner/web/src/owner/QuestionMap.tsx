import { tr, useLanguage } from '../i18n'
import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { FeedSection } from './feedSections'
import type { Turn, Note } from '../api/owner'

export const QuestionMap = memo(function QuestionMap({
  turns,
  sections,
  insights,
  jumpInsight,
  active,
  jump,
}: {
  insights: Map<string, Note[]>
  jumpInsight: (note: Note) => void
  sections?: Map<string, FeedSection>
  turns: Turn[]
  active: number
  jump: (index: number) => void
}) {
  useLanguage()
  const [preview, show] = useState<{ text: string; rect: DOMRect; highlight?: string }>()
  const cursor = useRef<{ notes: Note[]; next: number }>(undefined)
  const nav = useRef<HTMLElement>(null)
  const card = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const map = nav.current!
    const button = map.children[active] as HTMLElement | undefined
    if (button && map.scrollHeight > map.clientHeight)
      map.scrollTop = button.offsetTop - map.offsetTop - map.clientHeight / 2
  }, [active, turns.length])
  useLayoutEffect(() => {
    if (!preview) return
    const node = card.current!,
      rect = preview.rect
    node.style.right = innerWidth - rect.left + 8 + 'px'
    node.style.top =
      Math.max(8, Math.min(innerHeight - node.offsetHeight - 8, rect.top - node.offsetHeight / 2)) + 'px'
  }, [preview])
  return (
    <>
      <nav ref={nav} id="map" aria-label={tr('Карта вопросов')}>
        {turns.map(({ question, id, branch }, i) => {
          const section = sections?.get(branch)
          const boundary = section?.fork && section.start === i
          const label = (section ? section.title + ' · ' : '') + (i + 1) + '  ·  ' + question
          const stars = insights.get(id)
          function next() {
            return cursor.current && cursor.current.notes === stars ? cursor.current.next : 0
          }
          const reveal = (event: React.SyntheticEvent) => {
            const index = next()
            const item = stars?.[index]
            const position =
              stars && stars.length > 1 ? ' ' + (index + 1) + ' ' + tr('из') + ' ' + stars.length : ''
            const highlight = item
              ? tr('★ Инсайт') +
                position +
                ' · ' +
                item.quote.slice(0, 150) +
                (item.quote.length > 150 ? '…' : '')
              : undefined
            show({ rect: event.currentTarget.getBoundingClientRect(), text: label, highlight })
          }
          return (
            <button
              key={id}
              data-tone={section?.level ? section.level % 5 : undefined}
              data-fork={boundary || undefined}
              data-insight={stars?.length}
              aria-label={
                tr('Вопрос') +
                ' ' +
                (i + 1) +
                ' · ' +
                question.slice(0, 160) +
                (section ? ' · ' + section.title : '') +
                (stars ? ' ' + tr('· Перейти к инсайту ·') + ' ' + stars.length : '')
              }
              className={active === i ? 'active' : ''}
              onFocus={reveal}
              onPointerEnter={reveal}
              onBlur={() => show(undefined)}
              onPointerLeave={() => show(undefined)}
              onClick={() => {
                show(undefined)
                if (!stars) return jump(i)
                const index = next()
                cursor.current = { notes: stars, next: (index + 1) % stars.length }
                jumpInsight(stars[index])
              }}
            >
              {stars && <span className="insight-point" aria-hidden />}
            </button>
          )
        })}
      </nav>
      {preview && (
        <div id="preview" ref={card}>
          {preview.highlight && <strong>{preview.highlight}</strong>}
          {preview.text}
        </div>
      )}
    </>
  )
})
