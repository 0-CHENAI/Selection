import { existsSync as nodeExistsSync } from 'node:fs'
import { join } from 'node:path'

export const REQUIRED_VCREDIST_DLLS = ['vcruntime140.dll', 'msvcp140.dll'] as const

export interface VCRedistCheckResult {
  installed: boolean
  /** Human-readable message suitable for logging or dialogs */
  message: string
  /** Download URL for the correct VC++ Redistributable installer (set when installed=false) */
  downloadUrl?: string
  /** Missing DLL names under System32 when installed=false */
  missingDlls?: string[]
}

export interface VCRedistCheckOptions {
  platform?: NodeJS.Platform
  arch?: string
  systemRoot?: string
  existsSync?: (path: string) => boolean
}

/** Get the correct download URL based on CPU architecture */
function getVCRedistDownloadUrl(arch: string): string {
  return arch === 'arm64'
    ? 'https://aka.ms/vs/17/release/vc_redist.arm64.exe'
    : 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
}

/**
 * Check whether the Microsoft Visual C++ v14 Redistributable matching this process
 * architecture is installed on Windows.
 *
 * Required by native Windows libraries such as `@deepseek-ai/libreoffice-kit-win32-x64`
 * and `onnxruntime`. On 64-bit Windows, native 64-bit DLLs live strictly under
 * `%SystemRoot%\System32` (`SysWOW64` holds 32-bit x86 binaries and MUST NOT be treated
 * as a valid 64-bit VC++ runtime).
 *
 * On non-Windows platforms, always returns `{ installed: true }`.
 */
export function checkVCRedistInstalled(options: VCRedistCheckOptions = {}): VCRedistCheckResult {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { installed: true, message: 'Not applicable on this platform' }
  }

  const arch = options.arch ?? process.arch
  const sysRoot = options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows'
  const exists = options.existsSync ?? nodeExistsSync
  const system32Dir = join(sysRoot, 'System32')

  const missingDlls: string[] = []
  for (const dllName of REQUIRED_VCREDIST_DLLS) {
    if (!exists(join(system32Dir, dllName))) {
      missingDlls.push(dllName)
    }
  }

  if (missingDlls.length === 0) {
    return {
      installed: true,
      message: `Found ${REQUIRED_VCREDIST_DLLS.join(' and ')} in ${system32Dir}`,
    }
  }

  const downloadUrl = getVCRedistDownloadUrl(arch)
  return {
    installed: false,
    downloadUrl,
    missingDlls,
    message:
      `Microsoft Visual C++ Redistributable (${arch}) is not installed ` +
      `(missing ${missingDlls.join(', ')} in ${system32Dir}). ` +
      'Document rendering and conversion tools (PDF, PPTX, DOCX, XLSX) will not work correctly. ' +
      `Please install it from: ${downloadUrl}`,
  }
}
