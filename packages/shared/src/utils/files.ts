import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync, unlinkSync, mkdtempSync, renameSync, closeSync, openSync, fstatSync, readSync } from 'fs';
import { extname, basename, resolve, join, relative, sep } from 'path';
import { execSync } from 'child_process';
import { tmpdir } from 'os';
import { resolveImageSendPolicy, resolveImageSendSize } from './image-send-size.ts';
import { convertHeicToJpeg, heicCacheKey, isHeicImage, type HeicConvertFn } from './heic.ts';

export interface FileFingerprint { hash: string; size: number }

/** Hash a stable regular file without loading its complete contents into memory. */
export function fileFingerprint(path: string): FileFingerprint | undefined {
  let fd: number | undefined;
  try {
    if (!statSync(path).isFile()) throw new Error('File is not a regular file');
    fd = openSync(path, 'r');
    const before = fstatSync(fd), hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0, length: number;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) { hash.update(buffer.subarray(0, length)); size += length; }
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || size !== after.size) throw new Error('File changed during verification');
    return { hash: hash.digest('hex'), size };
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Strip UTF-8 BOM (Byte Order Mark) from a string.
 * BOM (\uFEFF) can appear when files are written by certain editors or tools
 * and causes JSON.parse() to fail with "Unexpected token" errors.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/**
 * Parse a JSON string, stripping any leading UTF-8 BOM.
 * Use this instead of raw JSON.parse() for any content that may originate from a file.
 */
export function safeJsonParse(text: string): unknown {
  return JSON.parse(stripBom(text));
}

/**
 * Read and parse a JSON file, handling UTF-8 BOM transparently.
 * Replaces the common JSON.parse(readFileSync(path, 'utf-8')) pattern.
 */
export function readJsonFileSync<T = unknown>(filePath: string): T {
  return JSON.parse(stripBom(readFileSync(filePath, 'utf-8'))) as T;
}

/**
 * Atomically write a file by writing to a temp file then renaming.
 * This prevents partial writes from corrupting the file on crash/interrupt.
 * Uses write-to-temp-then-rename pattern which is atomic on POSIX systems.
 */
export function atomicWriteFileSync(filePath: string, data: string): void {
  const tmpPath = filePath + '.tmp';
  try {
    // Always write UTF-8 so Chinese (and other non-ASCII) content survives
    // on Windows code pages and when the path itself contains non-ASCII.
    writeFileSync(tmpPath, data, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    // Clean up temp file if rename failed
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

export interface FileAttachment {
  type: 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown';
  path: string;
  name: string;
  mimeType: string;
  base64?: string;
  text?: string;
  size: number;
  /** Path where file is stored in session attachments folder (set by Electron app) */
  storedPath?: string;
  /** Full-resolution sibling, set only when storedPath was downscaled for the model. */
  originalPath?: string;
  originalWidth?: number;
  originalHeight?: number;
  /** Pixel size of the copy actually sent to the model, when it differs from the original. */
  sentWidth?: number;
  sentHeight?: number;
  /** Legacy converted Markdown path. Modern Office files no longer generate or expose this sidecar. */
  markdownPath?: string;
}

// Supported image types for Claude API
const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  '.ico': 'image/x-icon',
  '.icns': 'image/x-icns',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
};

// Text file extensions
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.js', '.ts', '.tsx', '.jsx',
  '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.css', '.scss', '.html', '.xml', '.yaml', '.yml', '.toml',
  '.sh', '.bash', '.zsh', '.fish', '.sql', '.graphql',
  '.env', '.gitignore', '.dockerfile', '.makefile',
  '.csv', '.log', '.conf', '.ini', '.cfg',
]);

// Office file extensions (stored as binary; agents use the bundled office skill)
const OFFICE_EXTENSIONS: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
};

// Audio file extensions (forwarded as base64; backends decide how to handle)
const AUDIO_EXTENSIONS: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.webm': 'audio/webm',
};

const MAX_FILE_SIZE = 200 * 1024 * 1024; // 200MB limit
const MAX_TEXT_SIZE = 100 * 1024; // 100KB for text files

// Claude API image limits - images exceeding these will fail silently
// See: https://docs.anthropic.com/en/docs/build-with-claude/vision
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB - Claude API hard limit
const MAX_IMAGE_DIMENSION = 8000; // Historical per-side note; the send resolver shrinks past this.

/**
 * Result of validating an image for Claude API compatibility
 */
export interface ImageValidationResult {
  valid: boolean;
  /** Hard error - image cannot be sent */
  error?: string;
  /** Error code for programmatic handling */
  errorCode?: 'dimension_exceeded' | 'size_exceeded';
  /** Warning - image will work but may have issues */
  warning?: string;
  /** Image needs resizing for optimal performance */
  needsResize?: boolean;
  /** Suggested new dimensions if resize needed */
  suggestedSize?: { width: number; height: number };
}

/**
 * Validate an image for Claude API compatibility
 * Returns validation result with errors, warnings, and resize suggestions
 *
 * @param size - File size in bytes
 * @param width - Image width in pixels (optional, for dimension checking)
 * @param height - Image height in pixels (optional, for dimension checking)
 */
export function validateImageForClaudeAPI(
  size: number,
  width?: number,
  height?: number
): ImageValidationResult {
  // Check file size first (hard limit - cannot resize to fix)
  if (size > MAX_IMAGE_SIZE) {
    const sizeMB = (size / 1024 / 1024).toFixed(1);
    return {
      valid: false,
      errorCode: 'size_exceeded',
      error: `Image too large (${sizeMB}MB). Claude API limit is 5MB. Please resize or compress the image.`,
    };
  }

  // Oversized geometry is shrunk by the shared pixel budget. It is not a hard failure.
  if (width !== undefined && height !== undefined && width > 0 && height > 0) {
    const target = resolveImageSendSize(width, height, resolveImageSendPolicy());
    if (target.width !== width || target.height !== height) {
      return {
        valid: true,
        needsResize: true,
        warning: `Large image (${width}×${height}). Will be resized to ${target.width}×${target.height}.`,
        suggestedSize: target,
      };
    }
  }

  return { valid: true };
}

// Export constants for use in other modules
export const IMAGE_LIMITS = {
  MAX_SIZE: MAX_IMAGE_SIZE,
  /** Max raw file size before base64 encoding (base64 inflates by 4/3, so 5MB base64 ≈ 3.75MB raw) */
  MAX_RAW_SIZE: Math.floor(MAX_IMAGE_SIZE * 3 / 4),
  MAX_DIMENSION: MAX_IMAGE_DIMENSION,
  /** JPEG quality for photo-like images */
  JPEG_QUALITY_HIGH: 90,
  /** JPEG quality for fallback compression when size still exceeds limits */
  JPEG_QUALITY_FALLBACK: 75,
} as const;

/**
 * Extract file paths from input text
 * Handles:
 * - Absolute paths (/path/to/file)
 * - Home-relative paths (~/path/to/file)
 * - Quoted paths ("path with spaces")
 * - Shell-escaped paths (/path/to/file\ with\ spaces)
 * - Paths with spaces ending in .extension
 */
export function extractFilePaths(input: string): string[] {
  const paths: string[] = [];

  // Match quoted paths first (handles spaces naturally)
  const quotedRegex = /["']([^"']+)["']/g;
  let match;
  while ((match = quotedRegex.exec(input)) !== null) {
    const path = match[1];
    if (path && looksLikeFilePath(path)) {
      paths.push(path);
    }
  }

  // Match shell-escaped paths (backslash before spaces): /path/to/file\ name.ext
  const escapedRegex = /(?:^|\s)((?:\/|~\/)[^\s"']*(?:\\ [^\s"']*)+)/g;
  while ((match = escapedRegex.exec(input)) !== null) {
    let path = match[1];
    if (path) {
      // Unescape the path
      path = path.replace(/\\ /g, ' ');
      if (!paths.includes(path)) {
        paths.push(path);
      }
    }
  }

  // Try to match paths with spaces by looking for any file extension
  // This handles: /Users/test/Screenshot 2024-01-01.png
  const lines = input.split('\n');
  for (const line of lines) {
    // Look for paths that start with / or ~/ and end with any .extension
    const pathMatch = line.match(/^((?:\/|~\/)[^\n]+?)(\.[a-zA-Z0-9]{1,10})(\s|$)/);
    if (pathMatch && pathMatch[1] && pathMatch[2]) {
      const fullPath = pathMatch[1] + pathMatch[2];
      if (!paths.includes(fullPath)) {
        paths.push(fullPath);
      }
    }
  }

  // Match simple unquoted paths (no spaces, starting with / or ~)
  const unquotedRegex = /(?:^|\s)((?:\/|~\/)[^\s"']+)/g;
  while ((match = unquotedRegex.exec(input)) !== null) {
    const path = match[1];
    if (path && !paths.includes(path)) {
      paths.push(path);
    }
  }

  return paths;
}

/**
 * Check if a string looks like a file path
 */
function looksLikeFilePath(str: string): boolean {
  // Must start with / or ~/
  if (!str.startsWith('/') && !str.startsWith('~/')) {
    return false;
  }
  // Must have some content after the prefix
  if (str.length < 2) {
    return false;
  }
  // Should have a file extension or be a directory
  return true;
}

/**
 * Resolve a path (handle ~ expansion)
 */
export function resolvePath(filePath: string): string {
  if (filePath.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return resolve(home, filePath.slice(2));
  }
  return resolve(filePath);
}

/**
 * Determine the type of a file based on extension
 * Falls back to 'text' for unknown extensions (will try to read as text)
 */
export function getFileType(filePath: string): 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown' {
  const ext = extname(filePath).toLowerCase();

  if (ext in IMAGE_EXTENSIONS) {
    return 'image';
  }
  if (ext === '.pdf') {
    return 'pdf';
  }
  if (ext in OFFICE_EXTENSIONS) {
    return 'office';
  }
  if (ext in AUDIO_EXTENSIONS) {
    return 'audio';
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return 'text';
  }

  // For unknown extensions, default to 'text' - we'll try to read it as text
  // Binary files will show garbled content but at least they'll attach
  return 'text';
}

/**
 * Get MIME type for a file
 */
export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();

  const imageMime = IMAGE_EXTENSIONS[ext];
  if (imageMime) {
    return imageMime;
  }
  if (ext === '.pdf') {
    return 'application/pdf';
  }
  const officeMime = OFFICE_EXTENSIONS[ext];
  if (officeMime) {
    return officeMime;
  }
  const audioMime = AUDIO_EXTENSIONS[ext];
  if (audioMime) {
    return audioMime;
  }

  // Default to text for known text extensions
  if (TEXT_EXTENSIONS.has(ext)) {
    return 'text/plain';
  }

  return 'application/octet-stream';
}

/** Persisted attachment fields needed to rebuild a model-input FileAttachment. */
export interface StoredAttachmentSource {
  type: FileAttachment['type']
  name: string
  mimeType: string
  size: number
  storedPath: string
  markdownPath?: string
  resizedBase64?: string
  originalPath?: string
  originalWidth?: number
  originalHeight?: number
  sentWidth?: number
  sentHeight?: number
}

/**
 * Rebuild FileAttachments from persisted session metadata so regenerate/retry
 * can still send image bytes after lastSentAttachments is gone (app restart).
 */
export function fileAttachmentsFromStored(
  stored: StoredAttachmentSource[] | undefined,
): FileAttachment[] | undefined {
  if (!stored?.length) return undefined
  return stored.map((attachment) => ({
    type: attachment.type,
    path: attachment.storedPath,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    base64: attachment.resizedBase64,
    storedPath: attachment.storedPath,
    markdownPath: attachment.markdownPath,
    ...(attachment.originalPath ? {
      originalPath: attachment.originalPath,
      originalWidth: attachment.originalWidth,
      originalHeight: attachment.originalHeight,
    } : {}),
    ...(attachment.sentWidth && attachment.sentHeight ? {
      sentWidth: attachment.sentWidth,
      sentHeight: attachment.sentHeight,
    } : {}),
  }))
}

/**
 * Prefer the in-memory send payload when it still matches this prompt;
 * otherwise rebuild from persisted attachment paths.
 */
export function resolveRegenerateAttachments(
  lastSentMessage: string | undefined,
  lastSentAttachments: FileAttachment[] | undefined,
  content: string,
  storedAttachments: StoredAttachmentSource[] | undefined,
): FileAttachment[] | undefined {
  if (lastSentMessage === content && lastSentAttachments?.length) {
    return lastSentAttachments
  }
  return fileAttachmentsFromStored(storedAttachments)
}

/**
 * Prefer live attachments, but restore `storedPath` from session metadata
 * when regenerate/retry kept an in-memory object that only has the original path.
 */
export function withStoredImagePaths(
  attachments: FileAttachment[] | undefined,
  stored: StoredAttachmentSource[] | undefined,
): FileAttachment[] | undefined {
  if (!attachments?.length) return fileAttachmentsFromStored(stored)
  if (!stored?.length) return attachments
  return attachments.map((attachment, index) => {
    const isImage = attachment.type === 'image' || attachment.mimeType?.startsWith('image/') === true
    const byIndex = stored[index]
    const match = byIndex?.type === 'image' && (byIndex.storedPath || byIndex.originalPath)
      ? byIndex
      : stored.find(item => item.type === 'image' && item.name === attachment.name && !!(item.storedPath || item.originalPath))
    const withOriginal = (base: FileAttachment): FileAttachment => {
      if (!isImage || base.originalPath || !match?.originalPath) return base
      return {
        ...base,
        originalPath: match.originalPath,
        originalWidth: match.originalWidth,
        originalHeight: match.originalHeight,
        ...(match.sentWidth && match.sentHeight ? {
          sentWidth: match.sentWidth,
          sentHeight: match.sentHeight,
        } : {}),
      }
    }
    if (!isImage || attachment.base64 || attachment.storedPath) return withOriginal(attachment)
    if (!match?.storedPath) return attachment
    return withOriginal({
      ...attachment,
      storedPath: match.storedPath,
      path: attachment.path || match.storedPath,
    })
  })
}

/**
 * Fill missing image/PDF base64 from disk so vision-capable models receive
 * pixels instead of a path-only placeholder. Oversized or unreadable files
 * stay path-only; callers must treat remaining path-only images as a send failure.
 */
export function hydrateAttachmentBytes(attachments: FileAttachment[] | undefined): FileAttachment[] | undefined {
  if (!attachments?.length) return attachments
  return attachments.map((attachment) => {
    const needsBytes = !attachment.base64 && (
      attachment.type === 'image'
      || attachment.mimeType?.startsWith('image/') === true
      || attachment.type === 'pdf'
    )
    if (!needsBytes) return attachment
    const sourcePath = attachment.storedPath || attachment.path
    if (!sourcePath) return attachment
    try {
      const loaded = readFileAttachment(sourcePath)
      if (!loaded?.base64) return attachment
      return {
        ...attachment,
        base64: loaded.base64,
        mimeType: attachment.mimeType || loaded.mimeType,
        size: loaded.size || attachment.size,
      }
    } catch {
      return attachment
    }
  })
}

/**
 * Hydrate bytes, then transcode leftover HEIC/HEIF so the model receives JPEG.
 * Attach-time conversion is preferred; this covers regenerate / path-only retries.
 */
export async function hydrateAndTranscodeAttachments(
  attachments: FileAttachment[] | undefined,
  convert?: HeicConvertFn,
): Promise<FileAttachment[] | undefined> {
  const hydrated = hydrateAttachmentBytes(attachments)
  if (!hydrated?.length) return hydrated
  return Promise.all(hydrated.map(async (attachment) => {
    if (!attachment.base64 || !isHeicImage({
      mimeType: attachment.mimeType,
      name: attachment.name,
      bytes: Buffer.from(attachment.base64, 'base64'),
    })) {
      return attachment
    }
    try {
      const bytes = Buffer.from(attachment.base64, 'base64')
      const jpeg = await convertHeicToJpeg(bytes, convert, attachment.path ? heicCacheKey(attachment.path, bytes) : undefined)
      return {
        ...attachment,
        base64: jpeg.toString('base64'),
        mimeType: 'image/jpeg',
        size: jpeg.length,
      }
    } catch {
      return attachment
    }
  }))
}

export function imageAttachmentsMissingBytes(
  attachments: FileAttachment[] | undefined,
): FileAttachment[] {
  return (attachments ?? []).filter(attachment =>
    (attachment.type === 'image' || attachment.mimeType?.startsWith('image/') === true)
    && !attachment.base64,
  )
}

export interface ReadFileAttachmentOptions {
  /**
   * Whether to populate `base64` for binary non-image files (`pdf`, `office`, `audio`).
   * Defaults to `true` for backwards compatibility; desktop draft hydration sets `false`
   * so large path-backed attachments (up to 200MB) stay lightweight until stored.
   */
  includeBinaryBase64?: boolean;
  /**
   * Whether to populate `text` for text files.
   * Defaults to `true` for backwards compatibility; desktop draft hydration sets `false`
   * so large text files stay path-backed instead of storing a 100KB truncated preview.
   */
  includeTextContent?: boolean;
}

export function readFileAttachment(
  filePath: string,
  options?: ReadFileAttachmentOptions,
): FileAttachment | null {
  try {
    const resolved = resolvePath(filePath);

    if (!existsSync(resolved)) {
      return null;
    }

    const stats = statSync(resolved);

    if (!stats.isFile()) {
      return null;
    }

    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(`File too large: ${basename(resolved)} (${Math.round(stats.size / 1024 / 1024)}MB > 200MB limit)`);
    }

    const includeBinaryBase64 = options?.includeBinaryBase64 !== false;
    const includeTextContent = options?.includeTextContent !== false;
    const type = getFileType(resolved);
    const mimeType = getMimeType(resolved);
    const name = basename(resolved);

    const attachment: FileAttachment = {
      type,
      path: resolved,
      name,
      mimeType,
      size: stats.size,
    };

    if (type === 'image') {
      // Read as base64 for images
      const buffer = readFileSync(resolved);
      attachment.base64 = buffer.toString('base64');
    } else if (type === 'text') {
      if (includeTextContent) {
        // Read as text for text files (with size limit)
        if (stats.size > MAX_TEXT_SIZE) {
          // Read only first part of large text files
          const buffer = readFileSync(resolved);
          attachment.text = buffer.toString('utf-8').slice(0, MAX_TEXT_SIZE) +
            `\n\n[File truncated - showing first ${MAX_TEXT_SIZE / 1024}KB of ${Math.round(stats.size / 1024)}KB]`;
        } else {
          attachment.text = readFileSync(resolved, 'utf-8');
        }
      }
    } else if (type === 'pdf') {
      if (includeBinaryBase64) {
        // Read PDF as base64
        const buffer = readFileSync(resolved);
        attachment.base64 = buffer.toString('base64');
      }
    } else if (type === 'office') {
      if (includeBinaryBase64) {
        // Read Office files as base64
        const buffer = readFileSync(resolved);
        attachment.base64 = buffer.toString('base64');
      }
    } else if (type === 'audio') {
      if (includeBinaryBase64) {
        // Read audio as base64 — backends that recognize 'audio' decide how to
        // forward it (transcription, native audio input, etc). Backends that
        // don't recognize 'audio' fall through to their existing 'unknown'
        // branches so the attachment is at least visible.
        const buffer = readFileSync(resolved);
        attachment.base64 = buffer.toString('base64');
      }
    }

    return attachment;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('File too large')) {
      throw error;
    }
    return null;
  }
}

/**
 * Process input text and extract any file attachments
 * Returns the cleaned text and any file attachments
 */
export function processInputWithFiles(input: string): {
  text: string;
  attachments: FileAttachment[];
  errors: string[];
} {
  const paths = extractFilePaths(input);
  const attachments: FileAttachment[] = [];
  const errors: string[] = [];

  // Process each path
  for (const path of paths) {
    try {
      const attachment = readFileAttachment(path);
      if (attachment) {
        attachments.push(attachment);
      } else {
        // File doesn't exist - might just be text that looks like a path
      }
    } catch (error) {
      if (error instanceof Error) {
        errors.push(error.message);
      }
    }
  }

  // Remove successfully attached file paths from the text
  let cleanedText = input;
  for (const attachment of attachments) {
    // Remove the path from the text (both quoted and unquoted forms)
    cleanedText = cleanedText.replace(`"${attachment.path}"`, '');
    cleanedText = cleanedText.replace(`'${attachment.path}'`, '');
    cleanedText = cleanedText.replace(attachment.path, '');

    // Also try with original path (before resolution)
    const originalPath = paths.find(p => resolvePath(p) === attachment.path);
    if (originalPath && originalPath !== attachment.path) {
      cleanedText = cleanedText.replace(`"${originalPath}"`, '');
      cleanedText = cleanedText.replace(`'${originalPath}'`, '');
      cleanedText = cleanedText.replace(originalPath, '');
    }
  }

  // Clean up extra whitespace
  cleanedText = cleanedText.replace(/\s+/g, ' ').trim();

  return { text: cleanedText, attachments, errors };
}

/**
 * Read from clipboard (cross-platform)
 * Checks for: 1) File URLs (copied files), 2) Images
 * Returns FileAttachment[] - could be multiple files
 */
export function readClipboard(): FileAttachment[] {
  if (process.platform === 'darwin') {
    return readClipboardMacOS();
  } else if (process.platform === 'win32') {
    return readClipboardWindows();
  } else if (process.platform === 'linux') {
    return readClipboardLinux();
  }
  return [];
}

/**
 * Read from clipboard on macOS
 * Checks for: 1) File URLs (copied files in Finder), 2) Images
 */
function readClipboardMacOS(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // First, check for file URLs in clipboard (when files are copied in Finder)
  try {
    const scriptFile = join(tmpdir(), `craft-clipboard-files-${Date.now()}.js`);
    const jxaScript = `
ObjC.import('AppKit');
ObjC.import('Foundation');

var pb = $.NSPasteboard.generalPasteboard;

// Check for file URLs
var fileURLs = pb.propertyListForType($.NSFilenamesPboardType);
if (fileURLs && !fileURLs.isNil()) {
  var paths = ObjC.deepUnwrap(fileURLs);
  if (Array.isArray(paths) && paths.length > 0) {
    JSON.stringify({ type: 'files', paths: paths });
  } else {
    "no_files";
  }
} else {
  "no_files";
}
`;
    writeFileSync(scriptFile, jxaScript);

    const result = execSync(`osascript -l JavaScript "${scriptFile}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    try { unlinkSync(scriptFile); } catch {}

    if (result !== 'no_files' && result.startsWith('{')) {
      const parsed = JSON.parse(result);
      if (parsed.type === 'files' && Array.isArray(parsed.paths)) {
        for (const filePath of parsed.paths) {
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      }
    }
  } catch {
    // File URL reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Otherwise, check for image data in clipboard
  const imageAttachment = readClipboardImageDataMacOS();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read from clipboard on Windows
 * Uses PowerShell to access clipboard for files and images
 */
function readClipboardWindows(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // Check for file paths in clipboard (copied files in Explorer)
  try {
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
      if ($files.Count -gt 0) {
        $files | ConvertTo-Json -Compress
      } else {
        "no_files"
      }
    `;
    const result = execSync(`powershell -NoProfile -Command "${psScript.replace(/\n/g, ' ')}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    if (result !== 'no_files' && result.length > 0) {
      try {
        // PowerShell returns single item as string, array as JSON array
        const paths = result.startsWith('[') ? JSON.parse(result) : [result.replace(/^"|"$/g, '')];
        for (const filePath of paths) {
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      } catch {
        // JSON parse failed
      }
    }
  } catch {
    // File reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Check for image data in clipboard
  const imageAttachment = readClipboardImageDataWindows();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read image data from Windows clipboard using PowerShell
 */
function readClipboardImageDataWindows(): FileAttachment | null {
  const tempFile = join(tmpdir(), `craft-clipboard-${Date.now()}.png`);

  try {
    // PowerShell script to save clipboard image to file
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($img -ne $null) {
        $img.Save("${tempFile.replace(/\\/g, '\\\\')}", [System.Drawing.Imaging.ImageFormat]::Png)
        "success"
      } else {
        "no_image"
      }
    `;
    const result = execSync(`powershell -NoProfile -Command "${psScript.replace(/\n/g, ' ')}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    if (result === 'success' && existsSync(tempFile)) {
      return readImageFile(tempFile);
    }
  } catch {
    // PowerShell clipboard image extraction failed
  }

  return null;
}

/**
 * Read from clipboard on Linux
 * Uses xclip or xsel for clipboard access
 */
function readClipboardLinux(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // Check for file URIs in clipboard (GNOME/KDE file managers use this format)
  try {
    // Try xclip first (most common)
    let result: string | null = null;
    try {
      result = execSync('xclip -selection clipboard -t text/uri-list -o 2>/dev/null', {
        encoding: 'utf-8',
        stdio: 'pipe',
        timeout: 5000,
      }).trim();
    } catch {
      // xclip not available, try xsel
      try {
        result = execSync('xsel --clipboard --output 2>/dev/null', {
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: 5000,
        }).trim();
      } catch {
        // xsel also not available
      }
    }

    if (result && result.startsWith('file://')) {
      // Parse file:// URIs
      const lines = result.split('\n');
      for (const line of lines) {
        if (line.startsWith('file://')) {
          // Decode URI and convert to path
          const filePath = decodeURIComponent(line.replace('file://', ''));
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      }
    }
  } catch {
    // File reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Check for image data in clipboard
  const imageAttachment = readClipboardImageDataLinux();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read image data from Linux clipboard using xclip
 */
function readClipboardImageDataLinux(): FileAttachment | null {
  const tempFile = join(tmpdir(), `craft-clipboard-${Date.now()}.png`);

  // Try xclip for image/png content
  try {
    execSync(`xclip -selection clipboard -t image/png -o > "${tempFile}" 2>/dev/null`, {
      shell: '/bin/bash',
      stdio: 'pipe',
      timeout: 5000,
    });

    if (existsSync(tempFile)) {
      const stats = statSync(tempFile);
      if (stats.size > 0) {
        return readImageFile(tempFile);
      }
      // Empty file, cleanup
      try { unlinkSync(tempFile); } catch {}
    }
  } catch {
    // xclip image extraction failed
  }

  // Try wl-paste for Wayland
  try {
    execSync(`wl-paste --type image/png > "${tempFile}" 2>/dev/null`, {
      shell: '/bin/bash',
      stdio: 'pipe',
      timeout: 5000,
    });

    if (existsSync(tempFile)) {
      const stats = statSync(tempFile);
      if (stats.size > 0) {
        return readImageFile(tempFile);
      }
      // Empty file, cleanup
      try { unlinkSync(tempFile); } catch {}
    }
  } catch {
    // wl-paste failed
  }

  return null;
}

/**
 * Read image data directly from macOS clipboard (for screenshots, copied images)
 */
function readClipboardImageDataMacOS(): FileAttachment | null {
  const tempFile = join(tmpdir(), `craft-clipboard-${Date.now()}.png`);

  // Method 1: Try pngpaste first (most reliable if installed via: brew install pngpaste)
  try {
    execSync(`pngpaste "${tempFile}" 2>/dev/null`, { stdio: 'pipe' });
    if (existsSync(tempFile)) {
      const result = readImageFile(tempFile);
      if (result) return result;
    }
  } catch {
    // pngpaste not available or failed
  }

  // Method 2: Use osascript with JXA (JavaScript for Automation)
  try {
    const scriptFile = join(tmpdir(), `craft-clipboard-script-${Date.now()}.js`);
    const jxaScript = `
ObjC.import('AppKit');
ObjC.import('Foundation');

var pb = $.NSPasteboard.generalPasteboard;

// Try PNG first
var imgData = pb.dataForType($.NSPasteboardTypePNG);

// If no PNG, try TIFF
if (!imgData || imgData.isNil()) {
  imgData = pb.dataForType($.NSPasteboardTypeTIFF);
}

if (imgData && !imgData.isNil()) {
  var path = $.NSString.stringWithString("${tempFile}");
  var success = imgData.writeToFileAtomically(path, true);
  success ? "success" : "write_failed";
} else {
  "no_image";
}
`;
    writeFileSync(scriptFile, jxaScript);

    const result = execSync(`osascript -l JavaScript "${scriptFile}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    try { unlinkSync(scriptFile); } catch {}

    if (result === 'success' && existsSync(tempFile)) {
      const imageResult = readImageFile(tempFile);
      if (imageResult) return imageResult;
    }
  } catch {
    // JXA method failed
  }

  return null;
}

/**
 * Helper to read image file and create attachment
 */
function readImageFile(tempFile: string): FileAttachment | null {
  try {
    const stats = statSync(tempFile);
    const buffer = readFileSync(tempFile);
    const base64 = buffer.toString('base64');

    // Clean up temp file
    try {
      unlinkSync(tempFile);
    } catch {
      // Ignore cleanup errors
    }

    return {
      type: 'image',
      path: 'clipboard',
      name: `pasted-image.png`, // Renderer assigns sequential name
      mimeType: 'image/png',
      base64,
      size: stats.size,
    };
  } catch {
    return null;
  }
}

/**
 * Reject missing cwd, a filesystem root (`/`, `C:\`), or a trailing-slash-only
 * path. Relativizing against the root rewrites `/Users/x` into `./Users/x`.
 */
function normalizeRelativizeBase(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const trimmed = cwd.replace(/[\/\\]+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Format a single absolute path to relative if it's within cwd
 * @param absolutePath - The absolute path to format
 * @param cwd - The session's working directory. Without one the path is returned unchanged.
 * @returns Relative path prefixed with ./ or original path if outside cwd
 */
export function formatSinglePathToRelative(absolutePath: string, cwd?: string): string {
  const basePath = normalizeRelativizeBase(cwd);
  if (!basePath) return absolutePath;

  // Require a segment boundary so `/Users/gy/x` is not treated as inside `/Users/gyula`.
  const isInside = absolutePath === basePath
    || absolutePath.startsWith(basePath + '/')
    || absolutePath.startsWith(basePath + sep);
  if (!isInside) return absolutePath;

  const relativePath = relative(basePath, absolutePath);
  if (relativePath && !relativePath.startsWith('..') && !relativePath.startsWith('./')) {
    return './' + relativePath;
  }
  return relativePath || absolutePath;
}

/**
 * Format absolute file paths in text to relative paths from cwd
 * Converts paths like /Users/john/project/src/file.ts to ./src/file.ts
 *
 * @param text - Text containing file paths
 * @param cwd - The session's working directory. Without one the text is returned unchanged.
 * @returns Text with absolute paths converted to relative paths
 */
export function formatPathsToRelative(text: string, cwd?: string): string {
  const basePath = normalizeRelativizeBase(cwd);
  if (!basePath) return text;

  // Regex to match absolute file paths
  // Matches paths starting with / followed by path segments
  // Handles paths with common file extensions and directory paths
  const absolutePathRegex = /(\/(?:Users|home|var|tmp|opt|etc)[^\s\n:,\]\})"'`]*)/g;

  return text.replace(absolutePathRegex, (match) => {
    return formatSinglePathToRelative(match, basePath);
  });
}

/**
 * Format file paths in tool input objects to relative paths
 * Handles common tool input patterns like { file_path: "..." } or { path: "..." }
 *
 * @param input - Tool input object
 * @param cwd - The session's working directory. Without one values are copied unchanged.
 * @returns New object with paths formatted to relative
 */
export function formatToolInputPaths(
  input: Record<string, unknown> | undefined,
  cwd?: string
): Record<string, unknown> | undefined {
  if (!input) return input;

  const result: Record<string, unknown> = {};
  const pathKeys = ['file_path', 'path', 'directory', 'folder', 'source', 'destination', 'target'];

  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && pathKeys.includes(key) && value.startsWith('/')) {
      result[key] = formatSinglePathToRelative(value, cwd);
    } else if (typeof value === 'string') {
      // Also format paths embedded in string values
      result[key] = formatPathsToRelative(value, cwd);
    } else {
      result[key] = value;
    }
  }

  return result;
}
