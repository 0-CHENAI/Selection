/**
 * Offline PDF.js asset URL resolution and local resource loader.
 *
 * Ensures PDF.js worker, CJK CMaps, standard fonts, ICC profiles, and WASM
 * decoders load 100% locally in Vite dev (`http://`), WebUI (`http(s)://`),
 * and packaged Electron (`file://`, `asar: false`) with zero external CDN calls.
 */

import pdfjsWorkerFallbackUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

export interface PdfjsAssetUrls {
  readonly baseUrl: string
  readonly workerUrl: string
  readonly fallbackWorkerUrl: string
  readonly cMapUrl: string
  readonly standardFontDataUrl: string
  readonly wasmUrl: string
  readonly iccUrl: string
}

/**
 * Resolve offline PDF.js asset directory URLs relative to the document base URI.
 */
export function resolvePdfjsAssetUrls(baseUri?: string): PdfjsAssetUrls {
  const resolvedBaseUri =
    baseUri ??
    (typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://localhost/')

  const baseUrl = new URL('./pdfjs/', resolvedBaseUri).href
  return {
    baseUrl,
    workerUrl: `${baseUrl}pdf.worker.min.mjs`,
    fallbackWorkerUrl: pdfjsWorkerFallbackUrl,
    cMapUrl: `${baseUrl}cmaps/`,
    standardFontDataUrl: `${baseUrl}standard_fonts/`,
    wasmUrl: `${baseUrl}wasm/`,
    iccUrl: `${baseUrl}iccs/`,
  }
}

/**
 * Load a local text resource over `fetch` (http/https) or `XMLHttpRequest`
 * (`file:` in packaged Electron where `fetch('file://...')` can be restricted).
 */
export async function loadLocalTextResource(url: string): Promise<string> {
  const isHttp = /^https?:/i.test(url)
  if (isHttp && typeof fetch === 'function') {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} loading ${url}`)
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('text/html')) {
      throw new Error(`Unexpected HTML response for ${url}`)
    }
    return response.text()
  }

  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url, true)
    xhr.responseType = 'text'
    xhr.onreadystatechange = () => {
      if (xhr.readyState !== XMLHttpRequest.DONE) return
      if ((xhr.status === 200 || xhr.status === 0) && typeof xhr.responseText === 'string' && xhr.responseText.length > 0) {
        if (/^\s*<!doctype html/i.test(xhr.responseText)) {
          reject(new Error(`Unexpected HTML response for ${url}`))
          return
        }
        resolve(xhr.responseText)
        return
      }
      reject(new Error(`Failed to load ${url} (status ${xhr.status})`))
    }
    xhr.onerror = () => reject(new Error(`Network error loading ${url}`))
    xhr.send(null)
  })
}

let cachedWorkerSourcePromise: Promise<string> | null = null

/**
 * Load and cache the same-version `pdf.worker.min.mjs` source text locally so
 * `runtime.ts` can boot an isolated `blob:` module Worker under both `http://`
 * and `file://` origins.
 */
export function loadPdfWorkerSource(urls: PdfjsAssetUrls = resolvePdfjsAssetUrls()): Promise<string> {
  if (cachedWorkerSourcePromise) return cachedWorkerSourcePromise

  const attempt = (async () => {
    const candidates = [urls.workerUrl, urls.fallbackWorkerUrl].filter(
      (candidate, index, arr): candidate is string => Boolean(candidate) && arr.indexOf(candidate) === index,
    )
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        const absoluteUrl = new URL(candidate, urls.baseUrl).href
        const text = await loadLocalTextResource(absoluteUrl)
        if (text.trim().length > 0) {
          return text
        }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(
      `Failed to load local PDF.js worker script: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    )
  })()

  cachedWorkerSourcePromise = attempt.catch((error) => {
    cachedWorkerSourcePromise = null
    throw error
  })
  return cachedWorkerSourcePromise
}

/** Reset cached worker source (for unit tests). */
export function resetPdfWorkerSourceCache(): void {
  cachedWorkerSourcePromise = null
}
