import {publicConsentRequired, publicConsentKey, publicConsentRevision, readPublicConsent} from './public-consent.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', {fatal: true})
const limit = 2 * 1024 * 1024
let applicationFeatures = {}

/** Register bundled application extensions before bridge settings finish loading. */
export function registerBridgeFeatures(features) {
  applicationFeatures = features
}

const defaults = {port: 9072, enabled: true, shareUrl: true, pageContent: true, automation: true, sites: {}}
const reservedPageTypes = new Set(['constructor', 'prototype', 'onFocus', 'currentUrl', 'daemons', 'getChromeHwnd', 'clickOk', 'hasOk', 'focusOk', 'valueOk', 'getValueOk'])

/** Decode the fixed-size pairing material without accepting partial hexadecimal input. */
function fromHex(value) {
  if(typeof value !== 'string' || value.length !== 64 || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid pairing material')
  return Uint8Array.from(value.match(/../g), byte => parseInt(byte, 16))
}

/** Encode protocol bytes without exposing them in URLs or diagnostics. */
function toHex(value) {
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Bind authentication and traffic keys to the direction and both fresh challenges. */
async function signature(key, parts) {
  return crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(parts)))
}

/** Build an AES-GCM nonce and authenticated metadata for one ordered frame. */
function frameParameters(direction, sequence) {
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setBigUint64(4, BigInt(sequence))
  return {name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify(['fast-local-bridge-v2', direction, sequence]))}
}

/** Scope web grants to one origin and local-file grants to one exact document. */
function pageScope(value) {
  const url = new URL(value)
  if(['http:', 'https:'].includes(url.protocol)) return url.origin
  if(url.protocol === 'file:') {
    url.hash = ''
    url.search = ''
    return url.href
  }
  return ''
}

/** Accept only a local TCP port; the address, scheme and WebSocket path remain fixed. */
function validatePort(port) {
  if(!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WebSocket port must be an integer from 1 to 65535')
  return port
}

/** Validate a saved policy; website grants never come from content-script messages. */
function normalizeSettings(value) {
  const settings = {...defaults, sites: {}}
  settings.port = validatePort(value?.port === undefined ? defaults.port : value.port)
  for(const name of ['enabled', 'shareUrl', 'pageContent', 'automation']) settings[name] = value?.[name] === true
  const sites = Object.entries(value?.sites || {})
  if(sites.length > 200) throw new Error('Too many website grants')
  for(const [origin, grant] of sites) {
    if(!pageScope(origin) || pageScope(origin) !== origin) throw new Error('Invalid website origin')
    const pageTypes = grant.pageTypes || []
    if(!Array.isArray(pageTypes) || pageTypes.length > 30 || !pageTypes.every(type => /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(type) && !reservedPageTypes.has(type))) {
      throw new Error('Invalid website message types')
    }
    settings.sites[origin] = {...applicationFeatures.normalizeSite?.(grant), pageTypes: [...new Set(pageTypes)]}
  }
  return settings
}

/** Authenticate a Host-issued bootstrap before sending page data, then encrypt ordered traffic. */
export function createEncryptedConnection({bootstrap, onMessage, onReady, onClose}) {
  let {key} = bootstrap
  const {client, peerPid, ticket, expires, clientNonce, port} = bootstrap
  if(bootstrap.version !== 2 || bootstrap.ok !== true || client !== `browser:${chrome.runtime.id}` ||
    !Number.isSafeInteger(peerPid) || peerPid <= 0 || !Number.isSafeInteger(expires) ||
    expires <= Date.now() || expires > Date.now() + 30000) throw new Error('Invalid local bootstrap')
  fromHex(ticket)
  fromHex(clientNonce)
  const material = fromHex(key)
  key = ''
  const hmacKey = crypto.subtle.importKey('raw', material, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify'])
    .finally(() => material.fill(0))
  const socket = new WebSocket(`ws://127.0.0.1:${validatePort(port)}/ws1`)
  const maxFrame = Math.ceil((limit + 16) / 3) * 4 + 128
  const deadline = Date.now() + 5000
  let phase = 0, transmitKey, receiveKey
  let sent = 0, received = 0, pendingSends = 0, pendingReceives = 0, sendBytes = 0, receiveBytes = 0
  let outgoing = Promise.resolve(), incoming = Promise.resolve()
  const timer = setTimeout(() => socket.close(1008, 'Local bridge authentication failed'), 5000)
  const connection = {
    get readyState() {
      return phase === 3 && socket.readyState === WebSocket.OPEN ? 1 : 0
    },
    /** Queue a bounded encrypted message without retaining disconnected page data. */
    send(raw) {
      if(connection.readyState !== 1 || pendingSends >= 100) return false
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      const bytes = encoder.encode(text)
      if(bytes.length > limit) throw new Error('Bridge message too large')
      if(sendBytes + bytes.length > limit * 2) return false
      pendingSends++
      sendBytes += bytes.length
      let delivered = false
      outgoing = outgoing.then(async () => {
        if(connection.readyState !== 1) return
        const sequence = ++sent
        if(!Number.isSafeInteger(sequence) || socket.bufferedAmount > maxFrame * 2) throw new Error('Bridge session expired')
        const encrypted = new Uint8Array(await crypto.subtle.encrypt(frameParameters('clientToServer', sequence), transmitKey, bytes))
        if(connection.readyState !== 1) return
        let binary = ''
        for(let offset = 0; offset < encrypted.length; offset += 16384) binary += String.fromCharCode(...encrypted.subarray(offset, offset + 16384))
        socket.send(JSON.stringify({type: 'bridgeFrame', sequence, ciphertext: btoa(binary)}))
        delivered = true
      }).catch(() => socket.close(1008, 'Bridge authentication failed')).finally(() => {
        pendingSends--
        sendBytes -= bytes.length
      })
      return outgoing.then(() => delivered)
    },
    /** Revoke the connection before consent or admission changes. */
    close() {
      phase = -1
      transmitKey = receiveKey = undefined
      socket.close()
    },
  }
  socket.onopen = () => {
    if(phase < 0 || Date.now() >= expires || Date.now() >= deadline) return socket.close(1008, 'Local bootstrap expired')
    socket.send(JSON.stringify({type: 'bridgeHello', protocol: 2, client, peerPid, ticket, expires, clientNonce}))
  }
  socket.onmessage = event => {
    const size = typeof event.data === 'string' ? encoder.encode(event.data).length : maxFrame + 1
    if(size > (phase === 0 ? 16 * 1024 : maxFrame) || ++pendingReceives > 32 || (receiveBytes += size) > maxFrame * 2) {
      socket.close(1008, 'Bridge receive limit exceeded')
      return
    }
    incoming = incoming.then(async () => {
      if(phase < 0 || phase !== 3 && Date.now() >= deadline) throw new Error('Local bridge expired')
      const message = JSON.parse(event.data)
      if(!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid bridge frame')
      if(phase === 0) {
        if(Date.now() >= expires || message.type !== 'bridgeChallenge' || message.protocol !== 2) throw new Error('Invalid challenge')
        const serverNonce = toHex(fromHex(message.serverNonce))
        const parts = [client, peerPid, ticket, expires, clientNonce, serverNonce]
        if(!await crypto.subtle.verify('HMAC', await hmacKey, fromHex(message.proof), encoder.encode(JSON.stringify(['server', ...parts])))) {
          throw new Error('Untrusted local service')
        }
        transmitKey = await crypto.subtle.importKey('raw', await signature(await hmacKey, ['clientToServer', ...parts]), 'AES-GCM', false, ['encrypt'])
        receiveKey = await crypto.subtle.importKey('raw', await signature(await hmacKey, ['serverToClient', ...parts]), 'AES-GCM', false, ['decrypt'])
        const proof = toHex(await signature(await hmacKey, ['client', ...parts]))
        if(phase < 0 || Date.now() >= deadline || Date.now() >= expires) throw new Error('Local bridge expired')
        phase = 1
        socket.send(JSON.stringify({type: 'bridgeProof', proof}))
        return
      }
      if(message.type !== 'bridgeFrame' || !Number.isSafeInteger(message.sequence) || message.sequence !== received + 1 ||
        typeof message.ciphertext !== 'string' || message.ciphertext.length > Math.ceil((limit + 16) / 3) * 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(message.ciphertext)) throw new Error('Invalid frame sequence')
      const binary = atob(message.ciphertext)
      if(btoa(binary) !== message.ciphertext) throw new Error('Invalid frame encoding')
      const ciphertext = Uint8Array.from(binary, char => char.charCodeAt(0))
      if(ciphertext.length < 16 || ciphertext.length > limit + 16) throw new Error('Invalid frame size')
      const plaintext = await crypto.subtle.decrypt(frameParameters('serverToClient', message.sequence), receiveKey, ciphertext)
      const data = JSON.parse(decoder.decode(plaintext))
      if(!data || typeof data !== 'object' || Array.isArray(data) || phase < 0) throw new Error('Invalid application message')
      received = message.sequence
      if(phase === 1) {
        if(data.type !== 'bridgeReady') throw new Error('Invalid ready message')
        phase = 3
        clearTimeout(timer)
        onReady()
      } else if(phase === 3) {
        if(['bridgeHello', 'bridgeChallenge', 'bridgeProof', 'bridgeReady', 'bridgeFrame'].includes(data.type)) throw new Error('Invalid application message')
        Promise.resolve(onMessage(data)).catch(() => {})
      }
    }).catch(() => socket.close(1008, 'Bridge authentication failed')).finally(() => {
      pendingReceives--
      receiveBytes -= size
    })
  }
  socket.onclose = () => {
    phase = -1
    transmitKey = receiveKey = undefined
    clearTimeout(timer)
    onClose()
  }
  socket.onerror = () => socket.close()
  return connection
}

/** Bound native bootstrap and release the helper even when it never replies. */
function requestBootstrap(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Local connection cancelled'))
    const port = chrome.runtime.connectNative('com.fastgoto.browser')
    const timer = setTimeout(() => finish(reject, new Error('Local connection timed out')), 5000)
    /** Settle once and disconnect the native helper. */
    function finish(callback, value) {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      port.onMessage.removeListener(onMessage)
      port.onDisconnect.removeListener(onDisconnect)
      try { port.disconnect() } catch {}
      callback(value)
    }
    /** Accept the first native reply for existing validation. */
    function onMessage(response) {
      finish(resolve, response)
    }
    /** Reject when the native helper exits before replying. */
    function onDisconnect() {
      finish(reject, new Error(chrome.runtime.lastError?.message || 'Local connection unavailable'))
    }
    function onAbort() { finish(reject, new Error('Local connection cancelled')) }
    signal.addEventListener('abort', onAbort, {once: true})
    port.onMessage.addListener(onMessage)
    port.onDisconnect.addListener(onDisconnect)
    try { port.postMessage({version: 2, type: 'connect'}) } catch(error) { finish(reject, error) }
  })
}

/** Own automatic native bootstrap, local consent and document-scoped routing. */
export function installBrowserBridge({onMessage, onReady, onPolicyChanged, onConsentChanged = () => {}}) {
  let settings = {...defaults, sites: {}}
  let consent = publicConsentRequired ? 'pending' : 'accepted'
  let updateQueue = Promise.resolve()
  let bootstrapping
  const consentPorts = new Set()
  const allowed = () => consent === 'accepted'
  function safePost(port, packet) {
    try { port.postMessage(packet) } catch {}
  }
  function updateConsent(decision) {
    if (consent === decision) return
    consent = decision
    if (!allowed()) {
      for (const page of pages.values()) {
        try { page.port.disconnect() } catch {}
      }
      pages.clear()
    }
    for (const port of consentPorts) safePost(port, {kind: 'publicConsent', allowed: allowed()})
    onConsentChanged(allowed())
  }
  let nativeAvailable = false, connection, retryTimer, generation = 0
  const pages = new Map()
  const ready = (async () => {
    while(true) {
      try {
        await chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})
        const stored = await chrome.storage.local.get(['bridgeSettings', 'bridgePaused', ...(publicConsentRequired ? [publicConsentKey] : [])])
        await chrome.storage.local.remove(['bridgeKey', 'bridgeKeyMode'])
        const loaded = stored.bridgeSettings ? normalizeSettings(stored.bridgeSettings) : {...defaults, sites: {}}
        if(stored.bridgePaused === true) loaded.enabled = false
        if(!stored.bridgeSettings) await chrome.storage.local.set({bridgeSettings: loaded})
        settings = loaded
        if (publicConsentRequired) updateConsent(readPublicConsent(stored[publicConsentKey]))
        reconnect()
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, 5000))
      }
    }
  })()

  /** Return only the current page's grant, never the pairing key or another site's data. */
  function policy(page) {
    return {generation, enabled: allowed() && settings.enabled && nativeAvailable, pageContent: settings.pageContent,
      automation: settings.automation, ...(settings.sites[page.origin] || {})}
  }

  /** Bootstrap through Chrome's exact native-host allowlist before authenticating the socket. */
  async function reconnect() {
    const version = ++generation
    clearTimeout(retryTimer)
    bootstrapping?.abort()
    bootstrapping = undefined
    connection?.close()
    connection = null
    nativeAvailable = false
    onPolicyChanged()
    for(const page of pages.values()) safePost(page.port, {kind: 'policy', policy: policy(page)})
    if(!allowed() || !settings.enabled) return
    let bootstrap
    try {
      bootstrapping = new AbortController()
      const response = await requestBootstrap(bootstrapping.signal)
      if(version !== generation) return
      const fields = ['version', 'ok', 'client', 'clientNonce', 'peerPid', 'ticket', 'key', 'expires', 'port']
      if(!response || Object.keys(response).length !== fields.length || !fields.every(field => Object.hasOwn(response, field)) ||
        response.ok !== true || response.version !== 2 || response.client !== `browser:${chrome.runtime.id}` ||
        !Number.isSafeInteger(response.peerPid) || response.peerPid <= 0 || !Number.isSafeInteger(response.expires) ||
        response.expires <= Date.now() || response.expires > Date.now() + 30000) throw new Error('Local connection unavailable')
      for(const value of [response.key, response.ticket, response.clientNonce]) fromHex(value)
      validatePort(response.port)
      bootstrap = response
      nativeAvailable = true
    } catch {
      if(version === generation) retryTimer = setTimeout(reconnect, 5000)
      return
    }
    let session
    try {
      session = createEncryptedConnection({bootstrap,
        onMessage(data) {
          if(version === generation) return onMessage(data, session)
        },
        onReady() {
          if(version !== generation) return
          onReady(session)
          for(const page of pages.values()) safePost(page.port, {kind: 'policy', policy: policy(page)})
          for(const page of pages.values()) safePost(page.port, {kind: 'connected'})
          void bridge.announceActiveTab().catch(() => false)
        },
        onClose() {
          if(version !== generation) return
          nativeAvailable = false
          for(const page of pages.values()) safePost(page.port, {kind: 'policy', policy: policy(page)})
          retryTimer = setTimeout(reconnect, 1500)
        },
      })
      bootstrap.key = ''
      connection = session
    } catch {
      nativeAvailable = false
      retryTimer = setTimeout(reconnect, 1500)
    } finally {
      bootstrap = undefined
    }
  }

  const bridge = {
    ready,
    get readyState() { return connection?.readyState || 0 },
    get settings() { return settings },
    get consentAllowed() { return allowed() },
    get consentGeneration() { return generation },
    /** Send only during a mutually authenticated session. */
    send(message) {
      return allowed() && (connection?.send(message) || false)
    },
    /** Publish the focused Chrome tab's current document, optionally requiring a specific tab. */
    async announceActiveTab(tabId) {
      if (!allowed() || !nativeAvailable || bridge.readyState !== 1) return 'bridge_disconnected'
      const version = generation
      const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true})
      const window = await chrome.windows.getLastFocused()
      if(version !== generation || !nativeAvailable || bridge.readyState !== 1) return 'bridge_disconnected'
      if(!window.focused || !tab || tab.windowId !== window.id) return 'chrome_not_focused'
      if(tabId !== undefined && tab.id !== tabId) return 'different_tab_active'
      if(!tab.url) return 'target_url_unavailable'
      const scope = pageScope(tab.url)
      const entry = Array.from(pages).reverse().find(([, page]) => page.tabId === tab.id && page.origin === scope)
      if(!entry) return 'target_content_script_disconnected'
      const [channel, page] = entry
      page.timeFocus = Date.now()
      const delivered = await bridge.send({type: 'browserPage', channel, data: {type: 'onFocus', timeFocus: page.timeFocus}})
      return delivered ? 'announced' : 'announcement_failed'
    },
    /** Apply a local command to the exact live page channel selected by the runtime. */
    async deliver(message, source) {
      const page = pages.get(message.channel)
      if(!allowed() || !page || source !== connection || source.readyState !== 1 || !settings.enabled || !settings.automation) return
      const version = generation
      const data = message.data
      if(!data || typeof data !== 'object' || typeof data.type !== 'string') return
      if(['getValue', 'getMathJax'].includes(data.type) && !settings.pageContent) return
      const handler = Object.hasOwn(applicationFeatures.handlers || {}, data.type) ? applicationFeatures.handlers[data.type] : null
      if(handler) {
        if(!settings.pageContent) return
        /** Reject results and effects after the page, policy or connection changes. */
        function isCurrent() {
          return version === generation && source === connection && source.readyState === 1 &&
            pages.get(message.channel) === page && settings.enabled && settings.pageContent && settings.automation
        }
        try {
          const value = await handler(data, {page: {...page, port: undefined}, grant: settings.sites[page.origin], isCurrent})
          if(data.tid && isCurrent()) source.send({type: 'browserPage', channel: message.channel, data: {tid: data.tid, value, __from: 'fastExtension'}})
        } catch(error) {
          if(isCurrent()) source.send({type: 'browserPage', channel: message.channel, data: {type: 'error', msg: error.message, tid: data.tid, __from: 'fastExtension'}})
        }
        return
      }
      page.port.postMessage({kind: 'command', message: {...data, _bridgeGeneration: generation}})
    },
  }

  chrome.runtime.onConnect.addListener(port => {
    if (publicConsentRequired && port.name === 'fast-browser-public-consent' && port.sender?.id === chrome.runtime.id) {
      // The dormant channel carries only a boolean; do not inspect sender tab data.
      consentPorts.add(port)
      port.onDisconnect.addListener(() => consentPorts.delete(port))
      void ready.then(() => {
        if (consentPorts.has(port)) safePost(port, {kind: 'publicConsent', allowed: allowed()})
      })
      return
    }
    if (!allowed()) return
    if(port.name !== 'fast-browser-content' || port.sender?.id !== chrome.runtime.id || !port.sender.tab || port.sender.frameId !== 0) return
    let url
    try { url = new URL(port.sender.url) } catch { return }
    const scope = pageScope(url.href)
    if(!scope) return
    if(pages.size >= 1000) return
    const channel = crypto.randomUUID()
    const page = {port, origin: scope, tabId: port.sender.tab.id, documentId: port.sender.documentId, title: port.sender.tab.title || '', timeFocus: 0}
    pages.set(channel, page)
    ready.then(() => {
      if(pages.get(channel) !== page) return
      port.postMessage({kind: 'policy', policy: policy(page)})
      return bridge.announceActiveTab(page.tabId)
    }).catch(() => {})
    /** Validate each document packet before passing it to the trusted service. */
    async function receive(packet) {
      const version = generation
      const message = packet?.message
      if(!allowed() || !settings.enabled || !nativeAvailable || !message || typeof message !== 'object' || Array.isArray(message)) return
      if(JSON.stringify(message).length > limit) return
      if(packet.kind === 'pageEvent') {
        if(!settings.pageContent || !settings.sites[page.origin]?.pageTypes?.includes(message.type)) return
        const data = {...message, timeFocus: 0, __from: 'fastExtension'}
        delete data.tid
        if(!settings.shareUrl) { delete data.url; delete data.title }
        return await bridge.send({type: 'browserPage', channel, data})
      }
      if(packet.kind !== 'message') return
      if(message._bridgeGeneration !== undefined && message._bridgeGeneration !== generation) return
      if(!settings.pageContent && !['onLoad', 'onFocus', 'daemons', 'chromeRefresh', 'clickOk', 'hasOk', 'focusOk', 'inputOk', 'error'].includes(message.type)) return
      if(message.type === 'currentUrl') return
      if(message.type === 'onFocus') {
        const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true})
        const window = await chrome.windows.getLastFocused()
        if(version !== generation || pages.get(channel) !== page || !nativeAvailable || bridge.readyState !== 1) return
        if(!window.focused || tab?.id !== page.tabId) return
        page.timeFocus = Date.now()
      }
      page.title = typeof message.title === 'string' ? message.title.slice(0, 4096) : page.title
      const data = {...message, timeFocus: page.timeFocus, title: settings.shareUrl ? page.title : '', __from: 'fastExtension'}
      delete data._bridgeGeneration
      if(!settings.shareUrl) delete data.url
      return await bridge.send({type: 'browserPage', channel, data})
    }
    port.onMessage.addListener(packet => {
      void receive(packet).then(delivered => {
        if(packet?.id) port.postMessage({kind: 'receipt', id: packet.id, delivered: delivered === true, retryable: bridge.readyState !== 1 && settings.enabled})
      }).catch(() => {})
    })
    port.onDisconnect.addListener(() => {
      if (!pages.delete(channel)) return
      bridge.send({type: 'browserPageClosed', channel})
    })
  })

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if(!['bridgeGetSettings', 'bridgeSaveSettings', 'bridgeSetPublicConsent', 'bridgeOffscreenAccess'].includes(message?.type)) return
    const ownPage = path => sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL(path)
    if (message.type === 'bridgeOffscreenAccess') {
      if (!ownPage('src/offscreen.html')) return
      void ready.then(() => respond({allowed: allowed(), generation}))
      return true
    }
    if (!ownPage('src/popup/index.html') && !ownPage('src/sidepanel/index.html')) {
      respond({ok: false, error: 'Only the extension settings page can change pairing or consent'})
      return
    }
    const run = async () => {
      await ready
      if (message.type === 'bridgeSetPublicConsent') {
        const decision = message.decision
        if (!publicConsentRequired || !['accepted', 'declined', 'withdrawn'].includes(decision)) throw new Error('Invalid consent decision')
        if (decision !== 'accepted') {
          updateConsent(decision)
          void reconnect()
        }
        await chrome.storage.local.set({[publicConsentKey]: {revision: publicConsentRevision, decision}})
        if (decision === 'accepted') {
          updateConsent(decision)
          void reconnect()
        }
      } else if(message.type === 'bridgeSaveSettings') {
        if (!allowed()) throw new Error('Consent required')
        const nextSettings = normalizeSettings(message.settings)
        await chrome.storage.local.set({bridgeSettings: nextSettings, bridgePaused: !nextSettings.enabled})
        settings = nextSettings
        void reconnect()
      }
      let origin = ''
      const snapshot = generation
      if (allowed()) {
        try {
          const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true})
          if (allowed() && generation === snapshot) origin = pageScope(tab?.url)
        } catch {}
      }
      respond({ok: true, data: {paired: nativeAvailable, connected: bridge.readyState === 1, settings, origin, consentRequired: publicConsentRequired, consent}})
    }
    // Serialize only changes; idle status reads cannot delay withdrawal.
    const result = message.type === 'bridgeGetSettings' ? run() : updateQueue.then(run)
    if (message.type !== 'bridgeGetSettings') updateQueue = result.catch(() => {})
    void result.catch(() => respond({ok: false, error: 'Could not save settings. Check the website grants.'}))
    return true
  })
  return bridge
}
