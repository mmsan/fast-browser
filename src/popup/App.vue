<script setup>
import {computed, onMounted, onUnmounted, reactive, ref} from 'vue'
import AdditionalSettings from '../additional-settings.js'
import {publicConsentRequired} from '../public-consent.js'

const t = chrome.i18n.getMessage
const appTitle = t(publicConsentRequired ? 'publicStoreTitle' : 'appTitle')

const settings = reactive({port: 9072, enabled: true, shareUrl: true, pageContent: true, automation: true, sites: {}})
const origin = ref('')
const pageTypes = ref('')
const additionalSettings = ref(null)
const connected = ref(false)
const consentRequired = ref(false)
const consent = ref('pending')
const needsConsent = computed(() => consentRequired.value && consent.value !== 'accepted')
const decisionStatus = computed(() => consent.value === 'withdrawn' ? t('consentWithdrawn') :
  consent.value === 'declined' ? t('consentDeclined') : '')
const policyUrl = () => 'https://fastgoto.com/' + (t('uiLanguage').startsWith('zh') ? 'zh-CN' : 'en') + '/fast-bridge/privacy/'
const saving = ref(false)
const loaded = ref(false)
const error = ref('')
const saved = ref(false)
let statusTimer
let loadGeneration = 0
const status = computed(() => !loaded.value ? t('checking') : connected.value ? t('connected') :
  settings.enabled ? t('connecting') : t('paused'))

/** Refresh connection state without overwriting unsaved advanced settings. */
async function load(includeSettings = false) {
  const version = ++loadGeneration
  try {
    const response = await chrome.runtime.sendMessage({type: 'bridgeGetSettings'})
    if(version !== loadGeneration) return
    if(!response?.ok) throw new Error()
    connected.value = response.data.connected
    const acceptedBefore = consent.value === 'accepted'
    consentRequired.value = response.data.consentRequired === true
    consent.value = response.data.consent || 'accepted'
    if(includeSettings || acceptedBefore !== (consent.value === 'accepted')) {
      Object.assign(settings, response.data.settings)
      origin.value = response.data.origin
      const site = settings.sites[origin.value] || {}
      pageTypes.value = (site.pageTypes || []).join(', ')
    }
    loaded.value = true
  } catch {
    if(version === loadGeneration) error.value = t('loadError')
  }
}

/** Save optional advanced controls while keeping normal connection automatic. */
async function save() {
  saving.value = true
  saved.value = false
  error.value = ''
  try {
    const extra = await additionalSettings.value?.save()
    if(origin.value) settings.sites[origin.value] = {
      ...extra, pageTypes: pageTypes.value.split(/[,\s]+/).filter(Boolean),
    }
    const response = await chrome.runtime.sendMessage({type: 'bridgeSaveSettings', settings: JSON.parse(JSON.stringify(settings))})
    if(!response?.ok) throw new Error()
    connected.value = response.data.connected
    saved.value = true
    return true
  } catch {
    error.value = t('saveError')
    return false
  } finally {
    saving.value = false
  }
}

/** Pause or resume without requiring a code or a second Save action. */
async function toggleConnection() {
  saving.value = true
  error.value = ''
  try {
    const current = await chrome.runtime.sendMessage({type: 'bridgeGetSettings'})
    if(!current?.ok) throw new Error()
    const next = {...current.data.settings, enabled: !current.data.settings.enabled}
    const response = await chrome.runtime.sendMessage({type: 'bridgeSaveSettings', settings: next})
    if(!response?.ok) throw new Error()
    settings.enabled = next.enabled
    connected.value = response.data.connected
  } catch {
    error.value = t('connectionError')
  } finally {
    saving.value = false
  }
}

async function chooseConsent(decision) {
  loadGeneration++
  saving.value = true
  saved.value = false
  error.value = ''
  try {
    const response = await chrome.runtime.sendMessage({type: 'bridgeSetPublicConsent', decision})
    if (!response?.ok) throw new Error()
    await load(true)
  } catch {
    error.value = t('consentError')
  } finally {
    saving.value = false
  }
}

onMounted(async () => {
  document.documentElement.lang = t('uiLanguage')
  document.title = appTitle
  await load(true)
  statusTimer = setInterval(() => { if (!saving.value) void load() }, 2000)
})
onUnmounted(() => clearInterval(statusTimer))
</script>

<template>
  <main>
    <h1>{{ appTitle }}</h1>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!loaded" class="status" role="status">{{ t('checking') }}</p>
    <section v-else-if="needsConsent" aria-labelledby="consent-title">
      <h2 id="consent-title">{{ t('consentTitle') }}</h2>
      <p class="consent-description">{{ t('consentIntro') }}</p>
      <div class="consent-actions">
        <button class="consent-primary" type="button" :disabled="saving" @click="chooseConsent('accepted')">{{ t('consentAccept') }}</button>
        <button v-if="consent === 'pending'" type="button" :disabled="saving" @click="chooseConsent('declined')">{{ t('consentDecline') }}</button>
        <a :href="policyUrl()" target="_blank" rel="noopener noreferrer">{{ t('consentPrivacyPolicy') }}</a>
      </div>
      <p v-if="decisionStatus" class="hint" role="status">{{ decisionStatus }}</p>
    </section>
    <template v-else>
      <p class="status" role="status">{{ status }}</p>
      <p v-if="loaded && !connected && settings.enabled" class="hint">{{ t('startFast') }}</p>
      <button type="button" :disabled="saving || !loaded" @click="toggleConnection">{{ settings.enabled ? t('pause') : t('resume') }}</button>

      <details>
        <summary>{{ t('advanced') }}</summary>
        <form @submit.prevent="save">
          <label>{{ t('port') }}
            <input v-model.number="settings.port" type="number" inputmode="numeric" min="1" max="65535" step="1" required>
          </label>
          <p class="hint">{{ t('portHint') }}</p>
          <label class="check"><input v-model="settings.shareUrl" type="checkbox">{{ t('shareUrl') }}</label>
          <label class="check"><input v-model="settings.pageContent" type="checkbox">{{ t('pageContent') }}</label>
          <label class="check"><input v-model="settings.automation" type="checkbox">{{ t('automation') }}</label>
          <details>
            <summary>{{ t('sitePermissions') }}</summary>
            <fieldset :disabled="!origin">
              <legend>{{ origin ? t('currentSite', origin) : t('openWebsite') }}</legend>
              <p v-if="origin.startsWith('file:')" class="hint">{{ t('fileAccessHint') }}</p>
              <label>{{ t('pageMessages') }}
                <input v-model="pageTypes" autocomplete="off" :placeholder="t('pageMessagesPlaceholder')">
              </label>
              <component :is="AdditionalSettings" v-if="AdditionalSettings" ref="additionalSettings" :origin="origin" :site="settings.sites[origin]" />
            </fieldset>
          </details>
          <button type="submit" :disabled="saving">{{ saving ? t('saving') : t('save') }}</button>
          <span v-if="saved" role="status">{{ t('saved') }}</span>
        </form>
        <div v-if="consentRequired" class="privacy-setting">
          <a :href="policyUrl()" target="_blank" rel="noopener noreferrer">{{ t('privacyPolicy') }}</a>
          <button type="button" :disabled="saving" @click="chooseConsent('withdrawn')">{{ t('consentWithdraw') }}</button>
        </div>
      </details>
    </template>
  </main>
</template>

<style scoped>
main {box-sizing: border-box; text-align: left}
h1 {font-size: 1.4rem; margin: 0 0 1rem}
.status {font-size: 1.05rem; font-weight: 600}
label {display: block; margin: 0.8rem 0}
input:not([type=checkbox]) {box-sizing: border-box; width: 100%; padding: 0.6rem; margin-top: 0.3rem; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: inherit; font: inherit}
.check {display: flex; align-items: center; gap: 0.5rem}
.check input {flex: 0 0 auto; width: 1rem; height: 1rem; margin: 0}
.hint {font-size: 0.85rem; opacity: 0.8; line-height: 1.5}
details {margin-top: 1rem}
summary {cursor: pointer}
fieldset {margin: 1rem 0; padding: 0.8rem; border: 1px solid var(--border); border-radius: 12px; overflow-wrap: anywhere}
h2 {font-size: 1.05rem; margin: 0 0 0.45rem}
.consent-description {margin: 0 0 0.8rem; line-height: 1.55}
.consent-primary {background: #a95621; border-color: #a95621; color: #fff; font-weight: 600}
.consent-primary:hover:not(:disabled) {background: #b15a24; border-color: #b15a24}
.consent-primary:focus-visible {outline-color: #e17a2d}
@media (prefers-color-scheme: light) {
  .consent-primary {background: #a9571e; border-color: #a9571e; color: #fff}
  .consent-primary:hover:not(:disabled) {background: #934b19; border-color: #934b19}
  .consent-primary:focus-visible {outline-color: #a9571e}
}
.consent-actions a {font-size: 0.85rem}
a {color: inherit; text-underline-offset: 0.2em}
.consent-actions, .privacy-setting {display: flex; flex-wrap: wrap; align-items: center; gap: 0.55rem}
.privacy-setting {margin-top: 1rem}
button:disabled {opacity: 0.6}
form > button {margin-top: 1rem; margin-right: 0.6rem}
</style>
