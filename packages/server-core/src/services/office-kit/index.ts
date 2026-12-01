/**
 * Host singleton & public entry point for `OfficeKitService`, dual-host adapters,
 * deterministic tri-suite `validateOoxmlHealth`, and frozen `types.ts` contracts.
 */

import type { OfficeKitService } from './types.ts'

let sharedOfficeKitService: OfficeKitService | null = null

/**
 * Register the host-wide shared `OfficeKitService` instance (e.g. from Electron main
 * process or standalone Bun server startup). Pass `null` to clear during teardown.
 */
export function setOfficeKitService(service: OfficeKitService | null): void {
  sharedOfficeKitService = service
}

/**
 * Retrieve the currently registered host-wide `OfficeKitService`, or `null` if not initialized.
 */
export function getOfficeKitService(): OfficeKitService | null {
  return sharedOfficeKitService
}

export {
  createOfficeKitService,
  isBunRuntime,
  type CreateOfficeKitServiceOptions,
} from './service.ts'

export {
  validateOoxmlHealth,
  type OoxmlHealthReportWithMetrics,
  type XlsxHealthMetrics,
} from './ooxml-health.ts'

export {
  createEnginePackageResolver,
  preferUnpackedAsarPath,
  resolveEnginePackage,
  resolveLibreOfficeKitEntry,
  resolvePlatformEnginePackageName,
  type EngineResolverOptions,
} from './engine-resolver.ts'

export {
  InProcessLibreOfficeAdapter,
  mapLibreOfficeError,
  type AdapterConvertRequest,
  type AdapterConvertResult,
  type AdapterOptions,
  type AdapterRecalculateRequest,
  type AdapterRecalculateResult,
  type AdapterRenderImagesRequest,
  type AdapterRenderImagesResult,
  type AdapterRenderPdfRequest,
  type AdapterRenderPdfResult,
  type AdapterRenderedImageMeta,
  type LibreOfficeAdapter,
} from './adapter-inprocess.ts'

export { NodeBridgeLibreOfficeAdapter } from './adapter-node-bridge.ts'

export * from './types.ts'
