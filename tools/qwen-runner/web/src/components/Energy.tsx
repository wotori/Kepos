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
        : '≈ ' + (wh < 1 ? fixed(wh * 1000, 2) + ' мВт·ч' : fixed(wh, 3) + ' Вт·ч')
  const speed = tokens && seconds > 0 ? fixed(tokens / seconds, 2) + ' ток/с' : undefined
  const time =
    seconds < 60
      ? (seconds > 0 && seconds < 0.1 ? '< 0,1' : fixed(seconds)) + ' с'
      : Math.floor(seconds / 60) + ' мин ' + Math.floor(seconds % 60) + ' с'
  const metrics = [
    ['Режим', profiles[powerMode(data.mode)].name],
    ['Токены', tokens],
    ['Скорость', speed],
    [data.source === 'package' ? 'Энергия CPU' : 'Энергия', consumption],
    ['Доля заряда', batteryPct != null && '≈ ' + fixed(batteryPct, 4) + ' %'],
    ['Средняя мощность', watts != null && fixed(watts, 2) + ' Вт'],
    ['Загрузка CPU', cpuPct != null && fixed(cpuPct) + ' %'],
    ['Пик температуры', tempC != null && fixed(tempC) + ' °C'],
    ['Потоки CPU', threads],
  ]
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
        <div>
          <dl>
            {metrics.map(
              ([label, value]) =>
                value != null &&
                value !== false && (
                  <div key={String(label)}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ),
            )}
          </dl>
          {wh == null
            ? 'Нет надёжных показаний мощности. Попробуйте отключить зарядку.'
            : data.source === 'package'
              ? 'Счётчик Intel RAPL · энергия процессорного пакета. Экран и SSD сюда не входят.'
              : (data.source === 'battery' ? 'По скорости разряда батареи' : 'По датчику мощности системы') +
                ' · замеров ' +
                samples +
                '. Оценка для всего компьютера за время ответа, включая экран и фоновые процессы.'}
          {batteryPct != null && ' Процент рассчитан от полной ёмкости батареи.'}
          {wh != null && seconds < 3 && ' Для коротких ответов погрешность выше.'}
          {speed && ' Скорость учитывает время обработки запроса.'}
        </div>
      )}
    </div>
  )
}

export function LiveUsage({ stream }: { stream: Answer }) {
  const data = useSyncExternalStore(stream.subscribe, stream.energy)
  return <Usage data={data} live />
}
