import { useRef, useState } from 'react'
import { avatars, type Gesture } from '../../api/field'
import type { Appearance, Companion } from '../../api/companion'
import { tr } from '../../i18n'
import { FieldStage, type Frame } from './FieldStage'
import { Lighting, looks, styles, Portrait, useLab, type Send } from './Lab'

export function Wardrobe({ person, send, busy }: { person: Companion; send: Send; busy: boolean }) {
  const { id, revision } = person
  const [avatar, wear] = useState(person.avatar)
  const [style, speak] = useState(person.style)
  const [about, describe] = useState(person.about)
  const [cue, act] = useState({ gesture: 'idle' as Gesture, n: 0 })
  const [notice, notify] = useState('')
  const { files, attach } = useLab()
  const upload = useRef<HTMLInputElement>(null)
  const file = files.get(id)
  const dirty = avatar !== person.avatar || style !== person.style || about.trim() !== person.about
  const frame: Frame = {
    preview: true,
    selected: id,
    focus: 0,
    actors: [{ id, name: person.config.name, avatar, x: 0, z: 0, yaw: 0, gesture: cue.gesture, cue: cue.n }],
  }
  const gestures = { wave: 'Помахать', nod: 'Кивнуть', happy: 'Радость', surprised: 'Удивление' } as const
  return (
    <div className="lab lab-wardrobe">
      <div className="lab-preview">
        <div className="lab-model">
          <FieldStage frame={frame} select={() => {}} move={() => {}} />
          <Lighting />
        </div>
        {document.documentElement.dataset.field === 'true' && (
          <>
            <div className="sg-actions">
              {Object.entries(gestures).map(([v, label]) => (
                <button key={v} onClick={() => act({ gesture: v as Gesture, n: cue.n + 1 })}>
                  {tr(label)}
                </button>
              ))}
            </div>
            <input
              ref={upload}
              type="file"
              accept=".vrm"
              hidden
              aria-label={tr('Файл VRM')}
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (!f) return
                if (!/\.vrm$/i.test(f.name) || f.size <= 0 || f.size > 16 * 1024 * 1024) {
                  notify(tr('Нужен файл VRM до 16 МБ.'))
                  return
                }
                notify('')
                attach(id, f)
              }}
            />
            <div className="sg-actions">
              <button onClick={() => upload.current?.click()}>{tr('Примерить VRM')}</button>
              {file && <button onClick={() => attach(id)}>{file.name} ×</button>}
            </div>
            <p>
              {tr('Свой VRM останется в этой студии до её закрытия. В файл и Space попадёт базовый облик.')}
            </p>
          </>
        )}
      </div>
      <fieldset disabled={busy}>
        <header>
          <small>
            {tr('Внешность')} / {person.config.name}
          </small>
          <h3>{tr(looks[avatar])}</h3>
        </header>
        <div className="lab-looks">
          {avatars.map((item) => (
            <button
              key={item}
              aria-pressed={avatar === item}
              onClick={() => {
                notify('')
                wear(item)
                if (file) attach(id)
              }}
            >
              <Portrait avatar={item} />
              {tr(looks[item])}
            </button>
          ))}
        </div>
        <label>
          {tr('Манера речи')}
          <select value={style} onChange={(e) => speak(e.target.value as Appearance['style'])}>
            {Object.entries(styles).map(([v, l]) => (
              <option key={v} value={v}>
                {tr(l)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {tr('Публичное описание')}
          <textarea
            rows={3}
            value={about}
            onChange={(e) => describe(e.target.value.replace(/[\r\n]/g, ' '))}
            maxLength={120}
          />
        </label>
        <button
          className="sg-primary"
          disabled={!dirty}
          onClick={async () => {
            if (await send({ op: 'appearance', id, revision, avatar, style, about: about.trim() }))
              notify(tr('Облик сохранён'))
          }}
        >
          {tr('Сохранить облик')}
        </button>
        {notice && <p role="status">{notice}</p>}
      </fieldset>
    </div>
  )
}
