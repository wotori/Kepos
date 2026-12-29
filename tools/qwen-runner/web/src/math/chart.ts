import { tr } from '../i18n'
import { curve } from './curve'
function drawInteraction(
  c: CanvasRenderingContext2D,
  angle: number,
  g: number,
  { gold, mint, grey, ink, grid, axis }: Record<string, string>,
) {
  const a = (angle * Math.PI) / 180,
    x = 197,
    y = 276,
    len = 145
  const dx = len * Math.cos(a),
    dy = -len * Math.sin(a)
  function path(points: number[][], color: string, width = 2, fill = false) {
    c.beginPath()
    for (const [u, v] of points) c.lineTo(u, v)
    if (fill) {
      c.fillStyle = color
      c.fill()
    } else {
      c.strokeStyle = color
      c.lineWidth = width
      c.stroke()
    }
  }
  function text(label: string | number, x: number, y: number, color = grey, size = 16) {
    c.fillStyle = color
    c.font = size + 'px system-ui'
    c.fillText(String(label), x, y)
  }
  function arrow(u: number, v: number, color: string) {
    const t = Math.atan2(v, u)
    path(
      [
        [x, y],
        [x + u, y + v],
      ],
      color,
      4,
    )
    for (const side of [-0.45, 0.45])
      path(
        [
          [x + u, y + v],
          [x + u - 15 * Math.cos(t + side), y + v - 15 * Math.sin(t + side)],
        ],
        color,
        4,
      )
  }
  text(tr('01   Внутреннее пространство'), 26, 38)
  text(tr('02   Нелинейный вклад'), 540, 38)
  path(
    [
      [509, 22],
      [509, 378],
    ],
    grid,
    1,
  )
  c.beginPath()
  c.arc(x, y, len, Math.PI, 2 * Math.PI)
  c.strokeStyle = axis
  c.stroke()
  path(
    [
      [x, y],
      [x + len, y],
      [x + len + dx, y + dy],
      [x + dx, y + dy],
    ],
    '#62e8c633',
    1,
    true,
  )
  path(
    [
      [x + len, y],
      [x + len + dx, y + dy],
      [x + dx, y + dy],
    ],
    '#387a72',
    2,
  )
  c.beginPath()
  c.arc(x, y, 38, -a, 0)
  c.strokeStyle = ink
  c.stroke()
  arrow(len, 0, mint)
  arrow(dx, dy, gold)
  text('A₁', x + len - 10, y + 32, mint, 20)
  text('A₂', x + dx - 9, y + dy - 17, gold, 20)
  text('θ = ' + angle + '°', x - 34, 337, ink, 21)
  const X = (t: number) => 551 + (245 * t) / Math.PI,
    Y = (n: number) => 310 - n * 107
  for (const val of [0, 1, 2]) {
    path(
      [
        [551, Y(val)],
        [798, Y(val)],
      ],
      grid,
      1,
    )
    text(val, 528, Y(val) + 5)
  }
  for (const n of [0, 90, 180]) text(n + '°', X((n * Math.PI) / 180) - 9, 337)
  path(
    Array.from({ length: 181 }, (_, i) => [X((i * Math.PI) / 180), Y(g * Math.sin((i * Math.PI) / 180))]),
    mint,
    3,
  )
  const v = g * Math.sin(a)
  path(
    [
      [X(a), 310],
      [X(a), Y(v)],
    ],
    gold,
  )
  c.beginPath()
  c.arc(X(a), Y(v), 6, 0, 2 * Math.PI)
  c.fillStyle = gold
  c.fill()
  text('g sin θ = ' + Number(v.toFixed(3)), 550, 74, gold, 19)
}

export type Chart = {
  mode: 'slope' | 'integral' | 'field' | 'yang'
  expression: string
  point: number
  low: number
  high: number
  flow: number
  angle: number
  coupling: number
}
export function drawChart(
  canvas: HTMLCanvasElement,
  { mode, expression, point: at, low: left, high: right, flow: k, angle, coupling: g }: Chart,
) {
  let label = '',
    info = ''
  const num = (n: number) => (Number.isFinite(n) ? String(+n.toFixed(3)) : '—')
  const ctx = canvas.getContext('2d')!
  const style = getComputedStyle(canvas),
    light = style.colorScheme === 'light'
  const color = (key: string) => style.getPropertyValue('--' + key).trim()
  const palette = {
    mint: color('curve'),
    gold: color('tangent'),
    grey: color('dim'),
    ink: color('ink'),
    grid: light ? '#dce1e7' : '#30414a',
    axis: light ? '#87939d' : '#607884',
  }
  const { mint, gold, grey, grid, axis } = palette
  const w = 840,
    h = 400,
    x0 = w / 2,
    y0 = h / 2,
    sx = 80
  function line(x: number, y: number, u: number, v: number, color: string, width = 1) {
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(u, v)
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.stroke()
  }
  const yang = mode === 'yang',
    field = mode === 'field',
    integral = mode === 'integral'
  ctx.clearRect(0, 0, w, h)
  label = ''
  if (yang) {
    drawInteraction(ctx, angle, g, palette)
    label =
      'θ = ' + angle + '°    g = ' + g + '    |g A₁ × A₂| = ' + num(g * Math.sin((angle * Math.PI) / 180))
    info = tr(
      'Для SU(2) возьмём два единичных вектора потенциала во внутреннем пространстве. Площадь параллелограмма равна sin θ. Умножьте её на g, чтобы получить величину нелинейного члена. Это иллюстрация одного слагаемого, а не решение уравнений поля.',
    )
    return { label, info }
  }
  let fn = (_x: number) => 0
  if (!field) {
    try {
      fn = curve(expression)
    } catch (e) {
      return { label, info: e instanceof Error ? e.message : tr('Проверьте функцию.') }
    }
  }
  const values = field ? [] : Array.from({ length: w + 1 }, (_, i) => fn((i - x0) / sx))
  const sorted = values
    .map(Math.abs)
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
  const range = field ? 2.5 : Math.max(1.4, (sorted[Math.floor(0.97 * sorted.length)] || 1) * 1.2)
  const sy = y0 / range
  const X = (x: number) => x0 + x * sx,
    Y = (y: number) => y0 - y * sy
  ctx.font = '14px ui-monospace, monospace'
  ctx.fillStyle = grey
  for (let i = -5; i <= 5; i++) {
    line(X(i), 0, X(i), h, i ? grid : axis)
    if (i) ctx.fillText(String(i), X(i) + 4, y0 + 18)
  }
  const tick = 10 ** Math.floor(Math.log10(range))
  const gap = range / tick < 2 ? tick / 2 : range / tick > 6 ? tick * 2 : tick
  if (gap > 0 && Number.isFinite(range))
    for (let i = -Math.min(10, Math.floor(range / gap)); i <= Math.min(10, Math.floor(range / gap)); i++) {
      const v = i * gap
      line(0, Y(v), w, Y(v), i ? grid : axis)
      if (i) ctx.fillText(num(v), x0 + 7, Y(v) - 5)
    }
  if (field) {
    for (let j = -5; j <= 5; j++)
      for (let i = -11; i <= 11; i++) {
        const x = i * 0.44,
          y = j * 0.44
        const u = -y + k * x,
          v = x + k * y
        const a = X(x),
          b = Y(y),
          t = Math.atan2(-v, u)
        if (!i && !j) continue
        const L = 11 + Math.min(13, Math.hypot(u, v) * 2.2)
        const ex = a + (Math.cos(t) * L) / 2,
          ey = b + (Math.sin(t) * L) / 2
        const color =
          'hsl(' + (166 + Math.min(55, Math.hypot(u, v) * 10)) + ' 76% ' + (light ? '31%' : '67%') + ')'
        line(a * 2 - ex, b * 2 - ey, ex, ey, color, 2)
        for (const d of [-0.55, 0.55])
          line(ex, ey, ex - 6 * Math.cos(t + d), ey - 6 * Math.sin(t + d), color, 2)
      }
    label = 'k = ' + num(k) + '    ·    div F = ' + num(2 * k)
    info =
      tr('Поле F(x,y) = (−y + kx, x + ky).') +
      ' ' +
      (k === 0
        ? tr('Чистое вращение.')
        : k < 0
          ? tr('Поток закручивается к центру.')
          : tr('Поток расходится от центра.')) +
      ' ' +
      tr('Меняйте k, чтобы увидеть вклад радиального движения.')
    return { label, info }
  }
  if (integral) {
    const a = Math.min(left, right),
      b = Math.max(left, right)
    let sum = 0,
      ok = true
    for (let i = 0; i <= 800; i++) {
      const x = a + ((b - a) * i) / 800,
        v = fn(x)
      if (!Number.isFinite(v) || Math.abs(v) > 100 * range) {
        ok = false
        continue
      }
      sum += (i === 0 || i === 800 ? 1 : i % 2 ? 4 : 2) * v
      line(X(x), y0, X(x), Y(v), v >= 0 ? '#2eaa952a' : '#ffa65433', 1.4)
    }
    for (const x of [a, b]) line(X(x), 0, X(x), h, gold, 1.4)
    label =
      'a = ' +
      num(left) +
      '     b = ' +
      num(right) +
      '     ∫ ≈ ' +
      (ok ? num((sum * (right - left)) / 2400) : '—')
    info = ok
      ? tr(
          'При a < b зелёная область добавляет площадь, оранжевая вычитает. Численная оценка для непрерывной функции.',
        )
      : tr('Проверьте область определения и разрывы на отрезке.')
  }
  for (let i = 1; i <= w; i++) {
    const a = Y(values[i - 1]),
      b = Y(values[i])
    if (Number.isFinite(a + b) && Math.abs(b - a) < h) line(i - 1, a, i, b, mint, 3)
  }
  if (!integral) {
    const y = fn(at),
      dx = 1e-5,
      l = (y - fn(at - dx)) / dx,
      r = (fn(at + dx) - y) / dx
    const slope = Math.abs(l - r) < 0.001 * (1 + Math.abs(l + r)) ? (l + r) / 2 : NaN
    if (Number.isFinite(y)) {
      if (Number.isFinite(slope))
        line(0, Y(y + slope * (-x0 / sx - at)), w, Y(y + slope * (x0 / sx - at)), gold, 2)
      line(X(at), y0, X(at), Y(y), grey, 1)
      ctx.beginPath()
      ctx.arc(X(at), Y(y), 6, 0, Math.PI * 2)
      ctx.fillStyle = gold
      ctx.fill()
    }
    label = 'x = ' + num(at) + '    f(x) = ' + num(y) + '    f′(x) ≈ ' + num(slope)
    info = tr(
      'Перетяните точку по графику. Наклон золотой касательной даёт производную в этой точке. Значения вычислены приближённо.',
    )
  }
  return { label, info }
}
