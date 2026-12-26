import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { Turn } from '../api/owner'

export const QuestionMap = memo(function QuestionMap({
  turns,
  active,
  jump,
}: {
  turns: Turn[]
  active: number
  jump: (index: number) => void
}) {
  const [preview, show] = useState<{ text: string; rect: DOMRect }>()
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
      <nav ref={nav} id="map" aria-label="Карта вопросов">
        {turns.map(({ question, id }, i) => {
          const reveal = (event: React.SyntheticEvent) =>
            show({ rect: event.currentTarget.getBoundingClientRect(), text: i + 1 + '  ·  ' + question })
          return (
            <button
              key={id}
              aria-label={'Вопрос ' + (i + 1) + ' · ' + question.slice(0, 160)}
              className={active === i ? 'active' : ''}
              onFocus={reveal}
              onPointerEnter={reveal}
              onBlur={() => show(undefined)}
              onPointerLeave={() => show(undefined)}
              onClick={() => {
                show(undefined)
                jump(i)
              }}
            />
          )
        })}
      </nav>
      {preview && (
        <div id="preview" ref={card}>
          {preview.text}
        </div>
      )}
    </>
  )
})
