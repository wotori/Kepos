import { LanguagePicker } from '../i18n/LanguagePicker'
import { tr, uiText } from '../i18n'
import { useState, type ReactNode } from 'react'
import { themes, type Theme } from '../api/owner'
import { Modal } from '../components/Modal'
import { defaults, minimum, type useTypography } from './useTypography'
import './appearance.css'

type Appearance = ReturnType<typeof useTypography>
const labels = { oled: 'OLED', green: 'Классика', graphite: 'Графит', light: 'Светлая', matrix: 'Матрица' }

function AppearancePanel({ theme, choose, style, hex, saturation, change, temporary }: Appearance) {
  const original = defaults[theme]
  const changed =
    style.brightness !== original.brightness ||
    style.weight !== original.weight ||
    style.color !== original.color ||
    style.saturation !== undefined
  return (
    <div className="appearance">
      <LanguagePicker />
      <div id="swatches" role="group" aria-label={tr('Тема')}>
        {(Object.keys(themes) as Theme[]).map((key) => (
          <button
            key={key}
            type="button"
            data-theme={key}
            aria-label={uiText(themes[key])}
            aria-pressed={theme === key}
            onClick={() => choose(key)}
          >
            <span aria-hidden="true">{tr('Аа')}</span>
            {uiText(labels[key])}
          </button>
        ))}
      </div>
      <div className="text-preview" aria-label={tr('Пример оформления')}>
        <div>{tr('Почему небо голубое?')}</div>
        {tr('Солнечный свет рассеивается в атмосфере. Голубой свет рассеивается сильнее красного.')}
      </div>
      <div className="text-options">
        <label className="color-option">
          {tr('Цвет текста')}
          <code>{hex.toUpperCase()}</code>
          <input
            type="color"
            aria-label={tr('Цвет текста')}
            value={hex}
            onChange={(e) => change({ color: e.currentTarget.value, saturation: undefined })}
          />
        </label>
        <label>
          {tr('Насыщенность цвета')}
          <output>{saturation}%</output>
          <input
            type="range"
            aria-label={tr('Насыщенность цвета')}
            min={0}
            max={100}
            value={saturation}
            onChange={(e) => change({ saturation: e.currentTarget.valueAsNumber })}
          />
        </label>
        <label>
          {tr('Толщина шрифта')}
          <output>{style.weight}</output>
          <input
            type="range"
            aria-label={tr('Толщина шрифта')}
            min={300}
            max={700}
            step={50}
            value={style.weight}
            onChange={(e) => change({ weight: e.currentTarget.valueAsNumber })}
          />
        </label>
        {theme !== 'light' && (
          <div className="brightness-option">
            <label htmlFor="textLevel">{tr('Яркость текста')}</label>
            <output htmlFor="textLevel">{style.brightness}%</output>
            <button
              type="button"
              aria-label={tr('Сбросить яркость текста')}
              onClick={() => change({ brightness: original.brightness })}
              disabled={style.brightness === original.brightness}
            >
              ↺
            </button>
            <input
              type="range"
              id="textLevel"
              min={minimum[theme]}
              max={100}
              value={style.brightness}
              aria-valuetext={style.brightness + '%'}
              onChange={(e) => change({ brightness: e.currentTarget.valueAsNumber })}
            />
          </div>
        )}
      </div>
      <div className="appearance-actions">
        <span>
          {temporary
            ? tr('Изменения действуют до перезагрузки вкладки.')
            : tr('Параметры текста сохраняются в браузере для каждой темы.')}
        </span>
        <button
          type="button"
          disabled={!changed}
          onClick={() => change({ ...original, saturation: undefined })}
        >
          {tr('Сбросить тему')}
        </button>
      </div>
    </div>
  )
}

type Props = {
  appearance: Appearance
  close: () => void
  working: boolean
  children: ReactNode
  site?: boolean
  startWithModels?: boolean
  agent?: ReactNode
}

export function SettingsDialog({
  appearance,
  close,
  working,
  children,
  site,
  startWithModels,
  agent,
}: Props) {
  const [section, select] = useState<'appearance' | 'models' | 'agent'>(
    startWithModels && !working ? 'models' : 'appearance',
  )
  const [visited, visit] = useState(section === 'models')
  return (
    <Modal id={site ? 'serverSettings' : 'preferences'} title={tr('Настройки')} close={close}>
      <div className="settings-sections" role="group" aria-label={tr('Раздел настроек')}>
        <button type="button" aria-pressed={section === 'appearance'} onClick={() => select('appearance')}>
          {tr('Оформление')}
        </button>
        <button
          type="button"
          aria-pressed={section === 'models'}
          disabled={working}
          title={working ? tr('Дождитесь завершения ответа') : undefined}
          onClick={() => {
            visit(true)
            select('models')
          }}
        >
          {site ? tr('Сервер') : tr('Модели')}
        </button>
        {agent && (
          <button
            className="agent-tab"
            type="button"
            aria-pressed={section === 'agent'}
            onClick={() => select('agent')}
          >
            {tr('Агент')}
          </button>
        )}
      </div>
      {section === 'appearance' && <AppearancePanel {...appearance} />}
      {section === 'agent' && agent}
      {visited && (
        <div className="model-settings" hidden={section !== 'models'}>
          {children}
        </div>
      )}
    </Modal>
  )
}
