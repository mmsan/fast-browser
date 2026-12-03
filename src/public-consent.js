// Only the public extension build enables this disclosure revision. Shared builds
// retain their previous behavior unless they intentionally opt in.
export const publicConsentRequired = typeof __FAST_BROWSER_PUBLIC_CONSENT__ !== 'undefined' && __FAST_BROWSER_PUBLIC_CONSENT__
export const publicConsentKey = 'publicBridgeConsent'
export const publicConsentRevision = 1

/** Treat missing, unknown and outdated decisions as pending. */
export function readPublicConsent(record) {
  return record?.revision === publicConsentRevision &&
    ['accepted', 'declined', 'withdrawn'].includes(record.decision) ? record.decision : 'pending'
}
