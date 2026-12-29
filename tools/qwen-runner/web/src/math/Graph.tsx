import { tr, uiText } from '../i18n'
import { createElement as math, useState, useLayoutEffect, useRef, type PointerEvent } from 'react'
import { Modal } from '../components/Modal'
import { drawChart, type Chart } from './chart'

export type GraphRequest = Pick<Chart, 'mode' | 'expression'>
type Props = { initial: GraphRequest; close: () => void; ask: (question: string) => void }
const presets = { 'sin(x)': 'sin x', 'x^2': 'x²', 'exp(-x^2)': 'e⁻ˣ²', 'cos(x)*x': 'x cos x' }
const modes = {
  slope: 'Касательная',
  integral: 'Интеграл',
  field: 'Векторное поле',
  yang: 'Янг — Миллс · SU(2)',
}

export function Graph({ initial, close, ask }: Props) {
  const [state, set] = useState<Chart>({
    ...initial,
    point: 0.65,
    low: 0,
    high: 3.14,
    flow: 0,
    angle: 60,
    coupling: 1,
  })
  const [{ label, info }, describe] = useState({ label: '', info: '' })
  const canvas = useRef<HTMLCanvasElement>(null)
  const { mode, expression } = state
  const update = (patch: Partial<Chart>) => set((value) => ({ ...value, ...patch }))
  useLayoutEffect(() => describe(drawChart(canvas.current!, state)), [state])
  const range = (
    id: Exclude<keyof Chart, 'mode' | 'expression'>,
    name: string,
    min = -5,
    max = 5,
    step = 0.01,
  ) => (
    <label>
      {name}{' '}
      <input
        type="range"
        {...{ id, min, max, step }}
        value={state[id]}
        onChange={(e) => update({ [id]: e.target.valueAsNumber })}
      />
    </label>
  )
  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (mode !== 'slope') return
    const box = event.currentTarget.getBoundingClientRect()
    const x = (((event.clientX - box.left) * 840) / box.width - 420) / 80
    update({ point: Math.max(-5, Math.min(5, Number(x.toFixed(2)))) })
  }
  function discuss() {
    const topic =
      mode === 'yang'
        ? tr('Нелинейное слагаемое Янга — Миллса для SU(2), единичные векторы')
        : mode === 'field'
          ? 'F(x,y)=(-y+kx,x+ky)'
          : 'f(x) = ' + expression
    ask(tr('Объясни эту визуализацию простыми словами.') + ' ' + topic + '. ' + label)
    close()
  }
  const tools = (
    <select
      id="mode"
      aria-label={tr('Визуализация')}
      value={mode}
      onChange={(event) => update({ mode: event.target.value as Chart['mode'] })}
    >
      {Object.entries(modes).map(([id, title]) => (
        <option value={id} key={id}>
          {uiText(title)}
        </option>
      ))}
    </select>
  )
  return (
    <Modal id="math" title={tr('Математика')} close={close} tools={tools}>
      <div id="functionRow" className="row" hidden={mode === 'field' || mode === 'yang'}>
        <label>
          f(x) ={' '}
          <input
            id="expression"
            type="text"
            maxLength={200}
            value={expression}
            onChange={(e) => update({ expression: e.target.value })}
          />
        </label>
        {Object.entries(presets).map(([fn, name]) => (
          <button key={fn} data-fn={fn} onClick={() => update({ expression: fn })}>
            {name}
          </button>
        ))}
      </div>
      <div id="yangFormula" className="formula" hidden={mode !== 'yang'}>
        <InteractionFormula />
      </div>
      <canvas
        ref={canvas}
        width={840}
        height={400}
        id="chart"
        aria-label={tr('График')}
        style={{ cursor: mode === 'slope' ? 'crosshair' : 'default' }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          move(e)
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e)
        }}
      />
      <div id="readout">{label}</div>
      <div className="row" id="pointRow" hidden={mode !== 'slope'}>
        {range('point', tr('Точка x'))}
      </div>
      <div className="row" id="areaRow" hidden={mode !== 'integral'}>
        {range('low', 'a')}
        {range('high', 'b')}
      </div>
      <div className="row" id="fieldRow" hidden={mode !== 'field'}>
        {range('flow', tr('Параметр k'), -2, 2, 0.05)}
      </div>
      <div className="row" id="yangRow" hidden={mode !== 'yang'}>
        {range('angle', tr('Угол θ'), 0, 180, 1)}
        {range('coupling', tr('Связь g'), 0, 2, 0.05)}
      </div>
      <p id="guide">{info}</p>
      <button id="askGraph" onClick={discuss}>
        {tr('Обсудить с моделью')}
      </button>
    </Modal>
  )
}

// Static MathML. Keeping the indices paired also preserves the formula
// when the optional local TeX renderer is absent.
function InteractionFormula() {
  const component = (letter: string, index: number, axis: string) =>
    math('msubsup', {}, math('mi', {}, letter), math('mn', {}, index), math('mi', {}, axis))
  const derivative = (i: number) => math('msub', {}, math('mo', {}, '∂'), math('mn', {}, i))
  return math(
    'math',
    { display: 'block' },
    component('F', 12, 'a'),
    math('mo', {}, '='),
    derivative(1),
    component('A', 2, 'a'),
    math('mo', {}, '−'),
    derivative(2),
    component('A', 1, 'a'),
    math('mo', {}, '+'),
    math(
      'mrow',
      { className: 'interaction' },
      math('mi', {}, 'g'),
      math(
        'msup',
        {},
        math('mi', {}, 'ε'),
        math('mrow', {}, ...['a', 'b', 'c'].map((axis) => math('mi', { key: axis }, axis))),
      ),
      component('A', 1, 'b'),
      component('A', 2, 'c'),
    ),
  )
}
