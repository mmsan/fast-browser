import {createBrowserConfig} from './tools/build-config.js'
import baseManifest from './manifest.config.js'

// The store build opts in to the public disclosure and package icon. Consumers
// of the shared manifest and build helper keep their former defaults.
export default createBrowserConfig({
  publicConsent: true,
  extensionManifest: {...baseManifest, icons: {...baseManifest.icons, 128: 'logo-128.png'}},
})
