// Older personal hosts have no Whisper endpoint. Offer a phone-local draft
// only while the regular composer is mounted and has no built-in recorder.
(() => {
  if (location.origin !== 'https://kepos.ekza.io' || window.keposPhoneDraft) return
  let session
  window.addEventListener('pagehide', () => { session = undefined })
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'voice-mic phone-mic'
  function localize() {
    button.setAttribute('aria-label', document.documentElement.lang === 'zh-CN'
      ? '在手机上语音提问' : 'Продиктовать вопрос на телефоне')
  }
  localize()
  new MutationObserver(localize).observe(document.documentElement, { attributeFilter: ['lang'] })
  button.innerHTML = '<svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v4M9 22h6"/></svg>'
  button.onclick = event => {
    if (!event.isTrusted) return
    const input = document.querySelector('#box textarea#input')
    if (!input || input.disabled) return
    session = { input, draft: input.value, url: location.href }
    location.href = 'kepos:dictate'
  }
  // Fill the original draft only. Never press Send or forward text across pages.
  window.keposPhoneDraft = text => {
    const saved = session
    session = undefined
    if (!text || !saved || !saved.input.isConnected || saved.url !== location.href || !button.isConnected) return false
    const { input, draft } = saved
    if (input.disabled || draft !== input.value || document.hidden) return false
    const value = draft ? draft.trimEnd() + ' ' + text : text
    if (input.maxLength > 0 && value.length > input.maxLength) return false
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
  function update() {
    const box = document.querySelector('#box')
    const input = box?.querySelector('textarea#input')
    if (!input || box.querySelector('.voice-mic:not(.phone-mic), .voice-active')) {
      button.remove()
      return
    }
    if (button.disabled !== input.disabled) button.disabled = input.disabled
    const bar = box.querySelector('#bar') || box
    if (button.parentNode !== bar) bar.insertBefore(button, bar.querySelector(':scope > #send'))
  }
  new MutationObserver(update).observe(document.body, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'],
  })
  update()
})()
