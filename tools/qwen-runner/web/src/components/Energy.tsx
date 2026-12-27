import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { profiles, powerMode, type PowerMode, type Energy } from '../state/energy'
import type { Answer } from '../state/answer'
import './energy.css'

export type PowerControl = {
  mode: PowerMode
  change: (mode: PowerMode) => void
  engine: 'llama' | 'ollama' | 'airllm'
}

export function PowerSelector({ mode, change, engine }: PowerControl) {
  const cpu = engine !== 'llama'
  const hint =
    engine === 'ollama'
      ? 'Потоки относятся к CPU. Нагрузка на GPU зависит от модели.'
      : cpu
        ? 'Лимиты CPU и длины ответа.'
        : 'Потоки задаются при запуске llama.cpp. Здесь меняется лимит ответа.'
  return (
    <label className="power-picker" data-active={mode !== 'standard'} title={hint}>
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M9 1 3 9h4l-1 6 7-9H9z" fill="none" stroke="currentColor" strokeLinejoin="round" />
      </svg>
      <span>{profiles[mode].name} ▾</span>
      <select
        aria-label="Режим энергопотребления"
        value={mode}
        onChange={(event) => change(powerMode(event.target.value))}
      >
        {Object.entries(profiles).map(([id, p]) => (
          <option value={id} key={id}>
            {p.name}
            {cpu && p.threads
              ? p.threads === 'all'
                ? ' · все потоки CPU'
                : ' · до ' + p.threads + ' потоков CPU'
              : ''}
            {p.tokens ? ' · до ' + p.tokens + ' ток.' : ''}
          </option>
        ))}
      </select>
    </label>
  )
}

function fixed(value: number, digits = 1) {
  return value.toLocaleString('ru-RU', { maximumFractionDigits: digits })
}

const plurals = new Intl.PluralRules('ru')
function count(value: number, one: string, few: string, many: string) {
  const form = plurals.select(value)
  return fixed(value, 0) + ' ' + (form === 'one' ? one : form === 'few' ? few : many)
}

const gauges = {
  Генерация: 'M1 8h3l2-5 4 10 2-5h3',
  Энергия: 'M9 1 3 9h4l-1 6 7-9H9z',
  Процессор:
    'M3.5 3.5h9v9h-9zM6 1v2.5M10 1v2.5M6 12.5V15M10 12.5V15M1 6h2.5M1 10h2.5M12.5 6H15M12.5 10H15M6.5 6.5h3v3h-3z',
}
function Gauge({ name }: { name: keyof typeof gauges }) {
  return (
    <dt title={name}>
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
        role="img"
        aria-label={name}
      >
        <path d={gauges[name]} />
      </svg>
    </dt>
  )
}

export function Usage({ data, live = false }: { data?: Energy; live?: boolean }) {
  const [open, setOpen] = useState(false)
  const meter = useRef<HTMLDivElement>(null)
  // Reveal the details once on request. Subsequent samples never move the reader.
  useLayoutEffect(() => {
    if (open) meter.current?.scrollIntoView({ block: 'nearest' })
  }, [open])
  if (!data) return null
  const { cpuPct, wh, seconds, tokens, watts, batteryPct, tempC, samples, threads } = data
  const consumption =
    wh == null
      ? 'Нет данных о расходе'
      : wh < 0.00001
        ? '< 0,01 мВт·ч'
        : '≈' + (wh < 1 ? fixed(wh * 1000, 2) + ' мВт·ч' : fixed(wh, 3) + ' Вт·ч')
  const speed = tokens && seconds > 0 ? fixed(tokens / seconds, 2) + ' ток/с' : undefined
  const time =
    seconds < 60
      ? (seconds > 0 && seconds < 0.1 ? '< 0,1' : fixed(seconds)) + ' с'
      : Math.floor(seconds / 60) + ' мин ' + Math.floor(seconds % 60) + ' с'
  const scope = data.source === 'package' ? 'Только CPU' : 'Весь компьютер'
  return (
    <div className="answer-energy" ref={meter}>
      <button
        type="button"
        className="minor"
        aria-expanded={open}
        title="Время ответа и расход энергии"
        aria-label={'Время ответа и расход энергии · ' + time}
        onClick={() => setOpen(!open)}
      >
        {live ? (
          <i />
        ) : (
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            aria-hidden
          >
            <circle cx="8" cy="8" r="6.4" />
            <path d="M8 4.5V8l2.5 1.5" />
          </svg>
        )}
        {time}
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden
        >
          <path d={open ? 'M2 8l4-4 4 4' : 'M2 4l4 4 4-4'} />
        </svg>
      </button>
      {open && (
        <div className="energy-readout">
          <dl>
            <div>
              <Gauge name="Генерация" />
              <dd>
                {speed && <b>{speed}</b>}
                {tokens != null && <span>{count(tokens, 'токен', 'токена', 'токенов')}</span>}
                <span title="Режим энергопотребления">{profiles[powerMode(data.mode)].name}</span>
              </dd>
            </div>
            <div>
              <Gauge name="Энергия" />
              <dd>
                {wh == null ? <span>{consumption}</span> : <b>{consumption}</b>}
                {watts != null && <span>ср. {fixed(watts, 2)} Вт</span>}
                {batteryPct != null && <span>≈{fixed(batteryPct, 4)} % заряда</span>}
              </dd>
            </div>
            {(cpuPct != null || tempC != null || threads != null) && (
              <div>
                <Gauge name="Процессор" />
                <dd>
                  {cpuPct != null && (
                    <b className="cpu-load" title="Общая загрузка CPU">
                      CPU{' '}
                      <span aria-hidden="true">
                        <span style={{ width: Math.max(0, Math.min(100, cpuPct)) + '%' }} />
                      </span>
                      {fixed(cpuPct)} %
                    </b>
                  )}
                  {tempC != null && <span>пик {fixed(tempC)} °C</span>}
                  {threads != null && <span>{count(threads, 'поток', 'потока', 'потоков')}</span>}
                </dd>
              </div>
            )}
          </dl>
          <details
            onToggle={(event) => {
              if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: 'nearest' })
            }}
          >
            <summary title="Как рассчитаны показатели">
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                aria-hidden
              >
                <path d="M4 2l4 4-4 4" />
              </svg>
              {wh == null ? 'О замерах' : scope + ' · ' + count(samples, 'замер', 'замера', 'замеров')}
              {wh != null && !live && seconds < 3 && ' · короткий ответ'}
            </summary>
            <p>
              {wh == null
                ? 'Нет надёжных показаний мощности. Попробуйте отключить зарядку.'
                : data.source === 'package'
                  ? 'Счётчик Intel RAPL измеряет энергию процессорного пакета без экрана и SSD.'
                  : (data.source === 'battery'
                      ? 'Оценка по скорости разряда батареи'
                      : 'Оценка по датчику мощности системы') +
                    ' за время ответа. Включает экран и фоновые процессы.'}
              {batteryPct != null && ' Процент рассчитан от полной ёмкости батареи.'}
              {wh != null && seconds < 3 && ' Для коротких ответов погрешность выше.'}
              {speed && ' Скорость учитывает время обработки запроса.'}
            </p>
          </details>
        </div>
      )}
    </div>
  )
}

export function LiveUsage({ stream }: { stream: Answer }) {
  const data = useSyncExternalStore(stream.subscribe, stream.energy)
  return <Usage data={data} live />
}
