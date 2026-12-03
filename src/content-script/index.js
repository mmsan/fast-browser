import {publicConsentRequired} from '../public-consent.js'

if (publicConsentRequired) {
  let port, deactivate, retry, allowed = false, epoch = 0, stopped = false
  /** Apply the latest consent decision to this document's content listeners. */
  function setPermission(value) {
    allowed = value
    const revision = ++epoch
    if (!allowed) {
      deactivate?.()
      deactivate = undefined
    } else if (!deactivate) {
      void import('./init.js').then(({activateContent}) => {
        if (allowed && !stopped && revision === epoch) deactivate = activateContent()
      }).catch(() => {})
    }
  }
  /** Subscribe to live consent decisions and fail closed on disconnect. */
  function connect() {
    if (stopped) return
    try {
      const current = chrome.runtime.connect({name: 'fast-browser-public-consent'})
      port = current
      current.onMessage.addListener(message => {
        if (port === current && message?.kind === 'publicConsent') setPermission(message.allowed === true)
      })
      current.onDisconnect.addListener(() => {
        if (port !== current) return
        void chrome.runtime.lastError
        port = undefined
        setPermission(false)
        retry = setTimeout(connect, 1000)
      })
    } catch {
      retry = setTimeout(connect, 1000)
    }
  }
  connect()
  window.addEventListener('pagehide', () => {
    stopped = true
    clearTimeout(retry)
    setPermission(false)
    port?.disconnect()
    port = undefined
  })
  window.addEventListener('pageshow', () => {
    if (!stopped) return
    stopped = false
    connect()
  })
} else {
  void import('./init.js')
}
