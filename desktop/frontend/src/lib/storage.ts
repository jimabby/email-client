/**
 * localStorage with quota handling.
 *
 * Drafts carry base64 attachments, so a single save can exceed the ~5 MB
 * origin quota. A raw setItem throws QuotaExceededError, and because these
 * writes happen inside zustand setters an uncaught throw takes the UI down
 * mid-edit. Every write goes through here instead: on quota failure the caller
 * gets told, and can shed the largest items and retry.
 */

export type WriteResult = { ok: true } | { ok: false; reason: 'quota' | 'unavailable'; error: unknown }

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(window.__HERMES_STORAGE_SCOPE__ ? key + ":" + window.__HERMES_STORAGE_SCOPE__ : key)
    if (raw === null) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function isQuotaError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  // Different engines report this differently; name is the reliable signal.
  return err.name === 'QuotaExceededError'
    || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || /quota/i.test(err.message)
}

export function writeJson(key: string, value: unknown): WriteResult {
  try {
    localStorage.setItem(window.__HERMES_STORAGE_SCOPE__ ? key + ":" + window.__HERMES_STORAGE_SCOPE__ : key, JSON.stringify(value))
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: isQuotaError(err) ? 'quota' : 'unavailable', error: err }
  }
}

/** Save a list without evicting any user content. */
export function writeListWithinQuota<T>(key: string, items: T[]): { stored: T[]; dropped: number } {
  const result = writeJson(key, items)
  if (!result.ok) throw new Error('Storage is full or unavailable; existing content has been kept.')
  return { stored: items, dropped: 0 }
}

/** Approximate bytes a value will occupy once serialised. */
export function approximateSize(value: unknown): number {
  try {
    return JSON.stringify(value).length
  } catch {
    return 0
  }
}
