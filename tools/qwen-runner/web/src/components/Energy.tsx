import { useState, useSyncExternalStore } from 'react'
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
  if (!data) return null
  const { cpuPct, wh, seconds, tokens, watts, batteryPct, tempC, samples, threads } = data
  const consumption =
    wh == null
      ? 'Нет данных о расходе'
      : wh < 0.00001
        ? '< 0,01 мВт·ч'
        : '≈ ' + (wh < 1 ? fixed(wh * 1000, 2) + ' мВт·ч' : fixed(wh, 3) + ' Вт·ч')
  const speed = tokens && seconds > 0 ? fixed(tokens / seconds, 2) + ' ток/с' : undefined
  const summary = [
    consumption + (data.source === 'package' ? ' · CPU' : ''),
    fixed(seconds) + ' с',
    speed,
    live && watts != null && fixed(watts) + ' Вт',
    live && cpuPct != null && 'CPU ' + fixed(cpuPct) + ' %',
    live && tempC != null && fixed(tempC) + ' °C',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="answer-energy">
      <button
        type="button"
        className="minor"
        aria-expanded={open}
        aria-label={'Энергия ответа · ' + summary}
        onClick={() => setOpen(!open)}
      >
        {live && <i />}
        {summary} {open ? '▴' : '▾'}
      </button>
      {open && (
        <div>
          <div>
            {profiles[powerMode(data.mode)].name}
            {threads ? ' · потоки CPU ' + threads : ''}
            {tokens ? ' · ' + tokens + ' ток.' : ''}
            {watts != null && ' · средняя мощность ' + fixed(watts, 2) + ' Вт'}
            {cpuPct != null && ' · загрузка CPU ' + fixed(cpuPct) + ' %'}
            {tempC != null && ' · пик CPU ' + fixed(tempC) + ' °C'}
            {batteryPct != null && ' · ≈ ' + fixed(batteryPct, 4) + ' % заряда'}
          </div>
          {wh == null
            ? 'Нет надёжных показаний мощности. Попробуйте отключить зарядку.'
            : data.source === 'package'
              ? 'Счётчик Intel RAPL · энергия процессорного пакета. Экран и SSD сюда не входят.'
              : (data.source === 'battery' ? 'По скорости разряда батареи' : 'По датчику мощности системы') +
                ' · замеров ' +
                samples +
                '. Оценка для всего компьютера за время ответа, включая экран и фоновые процессы.'}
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
