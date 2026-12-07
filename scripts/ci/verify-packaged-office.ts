#!/usr/bin/env bun
/**
 * Layer 1 CI & local smoke verification for packaged (or --dev) Selection Office runtime.
 *
 * Verifies:
 *   1. Single-platform @deepseek-ai/libreoffice-kit@0.2.4 native engine layout (no WASM,
 *      no foreign platform engines, no foreign frame-forwarding prebuilds, Windows-only koffi).
 *   2. MPL-2.0 compliance artifacts (prebuilds.json, licenses/LibreOffice-MPL-2.0.txt,
 *      sources/core-source.json, and Selection NOTICE.txt).
 *   3. Real target-runtime execution (packaged Electron binary with ELECTRON_RUN_AS_NODE=1,
 *      or dev Electron / Node >= 22.19):
 *      - PPTX -> PDF & PNG (asserting non-all-white rendered pixels)
 *      - DOCX -> PDF & PNG (asserting non-all-white rendered pixels)
 *      - XLSX -> cross-sheet formula recalculation (<= 1e-6 accuracy), PDF, CSV & PNG
 *      - Legacy OLE2 binary conversions: .doc -> .docx, .xls -> .xlsx, .ppt -> .pptx
 *
 * Usage:
 *   bun run scripts/ci/verify-packaged-office.ts --dev
 *   bun run scripts/ci/verify-packaged-office.ts --app apps/electron/release/win-unpacked
 *   bun run scripts/ci/verify-packaged-office.ts --app apps/electron/release/mac-arm64/Selection.app --target darwin-arm64
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const EXPECTED_VERSION = '0.2.4';
const FORMULA_TOLERANCE = 1e-6;

interface TargetSpec {
  readonly target: string;
  readonly enginePackage: string;
  readonly engineDirName: string;
  readonly prebuildsPlatform: string;
  readonly frameForwardingPrebuild: string | null;
  readonly expectKoffi: boolean;
  readonly koffiPackage?: string;
  readonly koffiTriplet?: string;
}

const TARGET_SPECS: Record<string, TargetSpec> = {
  'win32-x64': {
    target: 'win32-x64',
    enginePackage: '@deepseek-ai/libreoffice-kit-win32-x64',
    engineDirName: 'libreoffice-kit-win32-x64',
    prebuildsPlatform: 'win32-x64',
    frameForwardingPrebuild: 'win32-x64',
    expectKoffi: true,
    koffiPackage: '@koromix/koffi-win32-x64',
    koffiTriplet: 'win32_x64',
  },
  'darwin-arm64': {
    target: 'darwin-arm64',
    enginePackage: '@deepseek-ai/libreoffice-kit-darwin-arm64',
    engineDirName: 'libreoffice-kit-darwin-arm64',
    prebuildsPlatform: 'darwin-arm64',
    frameForwardingPrebuild: 'darwin-arm64',
    expectKoffi: false,
  },
  'darwin-x64': {
    target: 'darwin-x64',
    enginePackage: '@deepseek-ai/libreoffice-kit-darwin-x64',
    engineDirName: 'libreoffice-kit-darwin-x64',
    prebuildsPlatform: 'darwin-x64',
    frameForwardingPrebuild: 'darwin-x64',
    expectKoffi: false,
  },
  'linux-x64': {
    target: 'linux-x64',
    enginePackage: '@deepseek-ai/libreoffice-kit-linux-x64-glibc',
    engineDirName: 'libreoffice-kit-linux-x64-glibc',
    prebuildsPlatform: 'linux-x64-glibc',
    frameForwardingPrebuild: null,
    expectKoffi: false,
  },
};

interface CheckOutcome {
  name: string;
  passed: boolean;
  details: string;
}

interface ResolvedLayout {
  mode: 'dev' | 'packaged';
  appRoot: string;
  nodeModulesRoot: string;
  noticePaths: string[];
  runtimeExecutable: string;
  runtimeUseElectronAsNode: boolean;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

function resolveTarget(explicit?: string): TargetSpec {
  const key = explicit || `${process.platform}-${process.arch}`;
  const spec = TARGET_SPECS[key];
  if (!spec) {
    throw new Error(
      `Unsupported target '${key}'. Expected one of: ${Object.keys(TARGET_SPECS).join(', ')}`,
    );
  }
  return spec;
}

function findPackagedElectronBinary(appInput: string, target: string): string | null {
  const candidates: string[] = [];
  if (target.startsWith('win32-')) {
    candidates.push(join(appInput, 'Selection.exe'));
    candidates.push(join(appInput, '..', '..', 'Selection.exe'));
  } else if (target.startsWith('darwin-')) {
    if (appInput.endsWith('.app')) {
      candidates.push(join(appInput, 'Contents', 'MacOS', 'Selection'));
    } else {
      candidates.push(join(appInput, 'Selection.app', 'Contents', 'MacOS', 'Selection'));
      candidates.push(join(appInput, '..', '..', 'MacOS', 'Selection'));
    }
  } else {
    candidates.push(join(appInput, 'selection'));
    candidates.push(join(appInput, 'Selection'));
    candidates.push(join(appInput, '..', '..', 'selection'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return resolve(candidate);
    }
  }
  return null;
}

function resolveLayout(options: { dev: boolean; appPath?: string; target: string }): ResolvedLayout {
  if (options.dev) {
    const devElectron = join(
      REPO_ROOT,
      'node_modules',
      'electron',
      'dist',
      process.platform === 'win32'
        ? 'electron.exe'
        : process.platform === 'darwin'
          ? 'Electron.app/Contents/MacOS/Electron'
          : 'electron',
    );
    const useElectron = existsSync(devElectron);
    return {
      mode: 'dev',
      appRoot: REPO_ROOT,
      nodeModulesRoot: join(REPO_ROOT, 'node_modules'),
      noticePaths: [
        join(REPO_ROOT, 'apps', 'electron', 'resources', 'licenses', 'NOTICE.txt'),
        join(REPO_ROOT, 'NOTICE'),
      ],
      runtimeExecutable: useElectron ? devElectron : 'node',
      runtimeUseElectronAsNode: useElectron,
    };
  }

  if (!options.appPath) {
    throw new Error('Specify either --dev or --app <unpacked-app-dir>');
  }

  const input = resolve(options.appPath);
  if (!existsSync(input)) {
    throw new Error(`Packaged app path does not exist: ${input}`);
  }

  let appRoot: string;
  if (existsSync(join(input, 'Contents', 'Resources', 'app'))) {
    appRoot = join(input, 'Contents', 'Resources', 'app');
  } else if (existsSync(join(input, 'resources', 'app'))) {
    appRoot = join(input, 'resources', 'app');
  } else if (existsSync(join(input, 'node_modules', '@deepseek-ai'))) {
    appRoot = input;
  } else {
    throw new Error(
      `Could not locate packaged resources/app directory under: ${input}`,
    );
  }

  const packagedElectron = findPackagedElectronBinary(input, options.target);
  const useElectron = packagedElectron !== null;

  return {
    mode: 'packaged',
    appRoot,
    nodeModulesRoot: join(appRoot, 'node_modules'),
    noticePaths: [
      join(appRoot, 'dist', 'resources', 'licenses', 'NOTICE.txt'),
      join(appRoot, 'resources', 'licenses', 'NOTICE.txt'),
    ],
    runtimeExecutable: packagedElectron ?? 'node',
    runtimeUseElectronAsNode: useElectron,
  };
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function runStaticComplianceChecks(layout: ResolvedLayout, spec: TargetSpec): CheckOutcome[] {
  const outcomes: CheckOutcome[] = [];
  const record = (name: string, fn: () => string) => {
    try {
      const details = fn();
      outcomes.push({ name, passed: true, details });
    } catch (err) {
      outcomes.push({
        name,
        passed: false,
        details: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const deepseekDir = join(layout.nodeModulesRoot, '@deepseek-ai');
  const metaDir = join(deepseekDir, 'libreoffice-kit');
  const engineDir = join(deepseekDir, spec.engineDirName);

  record('single-platform-engine-layout', () => {
    assertCondition(existsSync(deepseekDir), `Missing @deepseek-ai directory at ${deepseekDir}`);
    const entries = readdirSync(deepseekDir).sort();
    const wasmPresent = entries.some((name) => name.includes('wasm'));
    assertCondition(!wasmPresent, `Forbidden WASM package detected under ${deepseekDir}: ${entries.join(', ')}`);

    const expected = ['libreoffice-kit', spec.engineDirName].sort();
    assertCondition(
      entries.length === expected.length && entries.every((entry, idx) => entry === expected[idx]),
      `Expected only [${expected.join(', ')}] in ${deepseekDir}, found [${entries.join(', ')}]`,
    );
    return `Verified single native engine ${spec.enginePackage} with no WASM or foreign engines`;
  });

  record('frame-forwarding-prebuilds', () => {
    const prebuildsDir = join(metaDir, 'frame-forwarding', 'prebuilds');
    if (layout.mode === 'dev') {
      return 'Skipped foreign prebuilds pruning assertion in --dev mode';
    }
    if (!existsSync(prebuildsDir)) {
      assertCondition(
        spec.frameForwardingPrebuild === null,
        `Missing frame-forwarding/prebuilds for ${spec.target}`,
      );
      return `No frame-forwarding prebuilds present (expected for ${spec.target})`;
    }
    const subdirs = readdirSync(prebuildsDir);
    const foreign = subdirs.filter((name) => name !== spec.frameForwardingPrebuild);
    assertCondition(
      foreign.length === 0,
      `Foreign frame-forwarding prebuilds found for ${spec.target}: ${foreign.join(', ')}`,
    );
    return `Frame-forwarding prebuilds pruned to [${subdirs.join(', ') || 'none'}]`;
  });

  record('koffi-platform-policy', () => {
    const koffiDir = join(layout.nodeModulesRoot, 'koffi');
    if (layout.mode === 'dev') {
      if (spec.expectKoffi) {
        assertCondition(existsSync(koffiDir), `Missing koffi in dev node_modules for ${spec.target}`);
      }
      return `Dev koffi check passed (expectKoffi=${spec.expectKoffi})`;
    }
    if (spec.expectKoffi) {
      assertCondition(existsSync(koffiDir), `Missing koffi package for ${spec.target}`);
      const prebuildNode = join(
        layout.nodeModulesRoot,
        spec.koffiPackage!,
        spec.koffiTriplet!,
        'koffi.node',
      );
      const localBuildNode = join(koffiDir, 'build', 'koffi', spec.koffiTriplet!, 'koffi.node');
      assertCondition(
        existsSync(prebuildNode) || existsSync(localBuildNode),
        `Missing Windows koffi.node binary at ${prebuildNode} or ${localBuildNode}`,
      );
      return `Verified Windows-only koffi native addon for ${spec.target}`;
    }
    assertCondition(!existsSync(koffiDir), `koffi must not be packaged for ${spec.target}`);
    assertCondition(
      !existsSync(join(layout.nodeModulesRoot, '@koromix')),
      `@koromix/koffi-* must not be packaged for ${spec.target}`,
    );
    return `Confirmed koffi is omitted for ${spec.target}`;
  });

  record('prebuilds-manifest-and-executable', () => {
    const prebuildsPath = join(engineDir, 'prebuilds.json');
    assertCondition(existsSync(prebuildsPath), `Missing prebuilds.json at ${prebuildsPath}`);
    const prebuilds = JSON.parse(readFileSync(prebuildsPath, 'utf8')) as {
      schemaVersion?: unknown;
      status?: unknown;
      version?: unknown;
      platform?: unknown;
      engine?: { kind?: unknown; executable?: unknown };
    };
    assertCondition(prebuilds.schemaVersion === 1, `Invalid schemaVersion: ${String(prebuilds.schemaVersion)}`);
    assertCondition(prebuilds.status === 'built', `Invalid status: ${String(prebuilds.status)}`);
    assertCondition(
      prebuilds.version === EXPECTED_VERSION,
      `Expected version ${EXPECTED_VERSION}, got ${String(prebuilds.version)}`,
    );
    assertCondition(
      prebuilds.platform === spec.prebuildsPlatform,
      `Expected platform ${spec.prebuildsPlatform}, got ${String(prebuilds.platform)}`,
    );
    assertCondition(prebuilds.engine?.kind === 'native', `Expected native engine, got ${String(prebuilds.engine?.kind)}`);
    assertCondition(
      typeof prebuilds.engine?.executable === 'string' && prebuilds.engine.executable.length > 0,
      'Missing engine.executable in prebuilds.json',
    );
    const exePath = join(engineDir, prebuilds.engine.executable);
    assertCondition(existsSync(exePath), `Engine binary missing: ${exePath}`);
    const st = statSync(exePath);
    assertCondition(st.isFile() && st.size > 0, `Engine binary is empty: ${exePath}`);
    if (!spec.target.startsWith('win32-') && process.platform !== 'win32') {
      assertCondition((st.mode & 0o111) !== 0, `Engine binary lacks execute permission: ${exePath}`);
    }
    return `Verified prebuilds.json + executable ${prebuilds.engine.executable} (${(st.size / 1024 / 1024).toFixed(1)} MB)`;
  });

  record('mpl-2.0-licenses-and-sources', () => {
    for (const rel of ['LICENSE', 'NOTICE']) {
      assertCondition(existsSync(join(metaDir, rel)), `Missing meta-package ${rel}`);
    }
    for (const rel of [
      'licenses/LibreOffice-MPL-2.0.txt',
      'licenses/DeepSeek-Harness-MIT.txt',
      'licenses/LibreOffice-third-party.html',
      'sources/core-source.json',
    ]) {
      const full = join(engineDir, rel);
      assertCondition(existsSync(full) && statSync(full).size > 0, `Missing or empty compliance artifact: ${full}`);
    }
    const coreSource = JSON.parse(readFileSync(join(engineDir, 'sources', 'core-source.json'), 'utf8')) as {
      repository?: string;
      revision?: string;
    };
    assertCondition(
      typeof coreSource.revision === 'string' && /^[0-9a-f]{40}$/i.test(coreSource.revision),
      `Invalid core-source.json revision: ${String(coreSource.revision)}`,
    );
    return `Verified MPL-2.0 licenses and core-source.json (${coreSource.revision.slice(0, 12)})`;
  });

  record('selection-notice-compliance', () => {
    const existingNotice = layout.noticePaths.find((candidate) => existsSync(candidate));
    assertCondition(
      existingNotice !== undefined,
      `Selection NOTICE.txt not found in: ${layout.noticePaths.join(', ')}`,
    );
    const noticeText = readFileSync(existingNotice, 'utf8');
    for (const token of [
      'MPL-2.0',
      '@deepseek-ai/libreoffice-kit',
      'https://github.com/deepseek-ai/dsh-libreoffice-kit',
      'sources/core-source.json',
    ]) {
      assertCondition(noticeText.includes(token), `NOTICE.txt missing required MPL-2.0 text: '${token}'`);
    }
    assertCondition(
      !/officecli/i.test(noticeText),
      `NOTICE.txt still references retired OfficeCLI: ${existingNotice}`,
    );
    return `Verified ${existingNotice}`;
  });

  return outcomes;
}

/**
 * Generates an inline ESM script executed inside the target Node/Electron runtime
 * (bypassing Bun's worker.stdout === null incompatibility) to run real end-to-end
 * PPTX, DOCX, XLSX (recalc <= 1e-6), and legacy .doc/.xls/.ppt checks.
 */
function buildRuntimeSmokeScript(): string {
  return String.raw`
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const cfg = JSON.parse(process.argv[2]);
const { nodeModulesRoot, expectedEnginePackage, workDir, legacyDocPath, legacyXlsPath, legacyPptPath, tolerance } = cfg;

const kitEntryUrl = pathToFileURL(path.join(nodeModulesRoot, '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js')).href;
const fflateEntryUrl = pathToFileURL(path.join(nodeModulesRoot, 'fflate', 'esm', 'index.mjs')).href;
const kit = await import(kitEntryUrl);
const fflate = await import(fflateEntryUrl);

const resolveEnginePackage = (pkgName) => {
  if (pkgName.includes('wasm')) return undefined;
  const manifestPath = path.join(nodeModulesRoot, ...pkgName.split('/'), 'package.json');
  return fs.existsSync(manifestPath) ? manifestPath : undefined;
};

function zipFiles(entries) {
  const map = {};
  for (const [name, content] of Object.entries(entries)) {
    map[name] = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  }
  return Buffer.from(fflate.zipSync(map, { level: 6 }));
}

function decodePngAndCheckNonWhite(pngPath) {
  const buf = fs.readFileSync(pngPath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error('Invalid PNG signature: ' + pngPath);
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette = null;
  const idatChunks = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (width <= 0 || height <= 0) {
    throw new Error('Invalid PNG dimensions: ' + width + 'x' + height);
  }
  if (bitDepth !== 8) {
    throw new Error('Unexpected PNG bitDepth ' + bitDepth + ' in ' + pngPath);
  }
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!bpp) throw new Error('Unsupported PNG colorType ' + colorType);

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src++];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[rowOff - stride + x - bpp] : 0;
      let out = v;
      if (filter === 1) out = (v + a) & 0xff;
      else if (filter === 2) out = (v + b) & 0xff;
      else if (filter === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (v + paeth(a, b, c)) & 0xff;
      recon[rowOff + x] = out;
    }
  }

  let nonWhite = 0;
  const totalPixels = width * height;
  for (let i = 0; i < totalPixels; i++) {
    const idx = i * bpp;
    let r = 255, g = 255, bl = 255;
    if (colorType === 0 || colorType === 4) {
      r = g = bl = recon[idx];
    } else if (colorType === 2 || colorType === 6) {
      r = recon[idx];
      g = recon[idx + 1];
      bl = recon[idx + 2];
    } else if (colorType === 3 && palette) {
      const pi = recon[idx] * 3;
      r = palette[pi];
      g = palette[pi + 1];
      bl = palette[pi + 2];
    }
    if (r < 245 || g < 245 || bl < 245) nonWhite++;
  }
  const ratio = nonWhite / totalPixels;
  if (ratio <= 0.001) {
    throw new Error('Rendered PNG appears blank/all-white (' + (ratio * 100).toFixed(4) + '% non-white): ' + pngPath);
  }
  return { width, height, nonWhiteRatio: Number(ratio.toFixed(4)), bytes: buf.length };
}

function assertValidPdf(pdfPath) {
  const data = fs.readFileSync(pdfPath);
  if (data.length < 512 || data.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Invalid PDF output: ' + pdfPath);
  }
  return data.length;
}

function assertValidZipWithEntry(zipPath, requiredEntry) {
  const data = fs.readFileSync(zipPath);
  if (data.length < 100 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new Error('Invalid OOXML ZIP output: ' + zipPath);
  }
  const entries = fflate.unzipSync(new Uint8Array(data));
  if (!entries[requiredEntry]) {
    throw new Error('OOXML output missing ' + requiredEntry + ': ' + zipPath);
  }
  return { bytes: data.length, entries };
}

function createSamplePptx(outPath) {
  const makeSlideXml = (title, body, accentHex) =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Banner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1371600"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="' + accentHex + '"/></a:solidFill></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>' + title + '</a:t></a:r></a:p></p:txBody></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="457200" y="2200000"/><a:ext cx="8229600" cy="3600000"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="E8EEF5"/></a:solidFill></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2000"><a:solidFill><a:srgbClr val="111827"/></a:solidFill></a:rPr><a:t>' + body + '</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';

  const slideRel =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '</Relationships>';

  const files = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
      '</Relationships>',
    'ppt/presentation.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
      '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>' +
      '<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
      '</Relationships>',
    'ppt/slideMasters/slideMaster1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
      '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
    'ppt/slideMasters/_rels/slideMaster1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
      '</Relationships>',
    'ppt/slideLayouts/slideLayout1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">' +
      '<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
      '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
      '</Relationships>',
    'ppt/theme/theme1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="SmokeTheme"><a:themeElements>' +
      '<a:clrScheme name="Smoke"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>' +
      '<a:accent1><a:srgbClr val="1D4ED8"/></a:accent1><a:accent2><a:srgbClr val="047857"/></a:accent2><a:accent3><a:srgbClr val="B45309"/></a:accent3><a:accent4><a:srgbClr val="6D28D9"/></a:accent4><a:accent5><a:srgbClr val="BE123C"/></a:accent5><a:accent6><a:srgbClr val="0369A1"/></a:accent6>' +
      '<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>' +
      '<a:fontScheme name="Smoke"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
      '<a:fmtScheme name="Smoke"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
      '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
      '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
      '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
      '</a:themeElements></a:theme>',
    'ppt/slides/slide1.xml': makeSlideXml('Selection Tri-Suite Smoke - Slide 1', 'Native LibreOfficeKit Impress rendering verification.', '1D4ED8'),
    'ppt/slides/_rels/slide1.xml.rels': slideRel,
    'ppt/slides/slide2.xml': makeSlideXml('Selection Tri-Suite Smoke - Slide 2', 'Second slide verifies multi-slide PDF and PNG fidelity.', '047857'),
    'ppt/slides/_rels/slide2.xml.rels': slideRel,
  };
  fs.writeFileSync(outPath, zipFiles(files));
}

function createSampleDocx(outPath) {
  const files = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
    'word/_rels/document.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>',
    'word/styles.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="1D4ED8"/><w:sz w:val="36"/></w:rPr></w:style>' +
      '</w:styles>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:shd w:val="clear" w:color="auto" w:fill="1D4ED8"/></w:pPr>' +
      '<w:r><w:rPr><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="36"/></w:rPr><w:t>Selection Word Smoke Report</w:t></w:r></w:p>' +
      '<w:p><w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>Native Writer PDF export and PNG rasterization verification with shaded table.</w:t></w:r></w:p>' +
      '<w:tbl><w:tblPr><w:tblW w:w="8000" w:type="dxa"/><w:tblBorders>' +
      '<w:top w:val="single" w:sz="8" w:color="1F2937"/><w:bottom w:val="single" w:sz="8" w:color="1F2937"/>' +
      '<w:left w:val="single" w:sz="8" w:color="1F2937"/><w:right w:val="single" w:sz="8" w:color="1F2937"/>' +
      '<w:insideH w:val="single" w:sz="6" w:color="4B5563"/><w:insideV w:val="single" w:sz="6" w:color="4B5563"/></w:tblBorders></w:tblPr>' +
      '<w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="DBEAFE"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Metric</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="DBEAFE"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:p><w:r><w:t>LibreOfficeKit Writer</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Verified</w:t></w:r></w:p></w:tc></w:tr>' +
      '</w:tbl><w:sectPr/></w:body></w:document>',
  };
  fs.writeFileSync(outPath, zipFiles(files));
}

function createSampleXlsx(outPath) {
  // Two-sheet workbook with cross-sheet formulas intentionally WITHOUT cached <v> values.
  // Data: A2=100.5 (East), A3=250.25 (West), A4=49.25 (East)
  // Summary:
  //   B2 = SUM(Data!A2:A4)                      -> 400
  //   B3 = AVERAGE(Data!A2:A4)                  -> 133.33333333333334
  //   B4 = SUMIF(Data!B2:B4,"East",Data!A2:A4)  -> 149.75
  //   B5 = B2*0.15                              -> 60
  const files = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
    'xl/workbook.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>',
    'xl/styles.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="1" borderId="0" xfId="0" applyFill="1"/></cellXfs>' +
      '</styleSheet>',
    'xl/worksheets/sheet1.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr" s="1"><is><t>Amount</t></is></c><c r="B1" t="inlineStr" s="1"><is><t>Region</t></is></c></row>' +
      '<row r="2"><c r="A2"><v>100.5</v></c><c r="B2" t="inlineStr"><is><t>East</t></is></c></row>' +
      '<row r="3"><c r="A3"><v>250.25</v></c><c r="B3" t="inlineStr"><is><t>West</t></is></c></row>' +
      '<row r="4"><c r="A4"><v>49.25</v></c><c r="B4" t="inlineStr"><is><t>East</t></is></c></row>' +
      '</sheetData></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr" s="1"><is><t>KPI</t></is></c><c r="B1" t="inlineStr" s="1"><is><t>Value</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>Total</t></is></c><c r="B2"><f>SUM(Data!A2:A4)</f></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>Average</t></is></c><c r="B3"><f>AVERAGE(Data!A2:A4)</f></c></row>' +
      '<row r="4"><c r="A4" t="inlineStr"><is><t>EastTotal</t></is></c><c r="B4"><f>SUMIF(Data!B2:B4,"East",Data!A2:A4)</f></c></row>' +
      '<row r="5"><c r="A5" t="inlineStr"><is><t>Tax15Pct</t></is></c><c r="B5"><f>B2*0.15</f></c></row>' +
      '</sheetData></worksheet>',
  };
  fs.writeFileSync(outPath, zipFiles(files));
}

function buildCfb(streams, rootClsid) {
  const SEC = 512;
  const paddedStreams = streams.map((s) => {
    const minLen = Math.max(4096, Math.ceil(s.data.length / SEC) * SEC);
    const buf = Buffer.alloc(minLen);
    s.data.copy(buf);
    return { name: s.name, size: minLen, buf, sectors: minLen / SEC, startSec: 0 };
  });
  let nextSec = 2;
  for (const s of paddedStreams) {
    s.startSec = nextSec;
    nextSec += s.sectors;
  }
  const out = Buffer.alloc((1 + nextSec) * SEC);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(out, 0);
  out.writeUInt16LE(0x003e, 24);
  out.writeUInt16LE(0x0003, 26);
  out.writeUInt16LE(0xfffe, 28);
  out.writeUInt16LE(9, 30);
  out.writeUInt16LE(6, 32);
  out.writeUInt32LE(1, 44);
  out.writeUInt32LE(1, 48);
  out.writeUInt32LE(4096, 56);
  out.writeUInt32LE(0xfffffffe, 60);
  out.writeUInt32LE(0, 64);
  out.writeUInt32LE(0xfffffffe, 68);
  out.writeUInt32LE(0, 72);
  out.writeUInt32LE(0, 76);
  for (let i = 1; i < 109; i++) out.writeUInt32LE(0xffffffff, 76 + i * 4);
  const fatOff = SEC;
  for (let i = 0; i < 128; i++) out.writeUInt32LE(0xffffffff, fatOff + i * 4);
  out.writeUInt32LE(0xfffffffd, fatOff);
  out.writeUInt32LE(0xfffffffe, fatOff + 4);
  for (const s of paddedStreams) {
    for (let i = 0; i < s.sectors; i++) {
      const sec = s.startSec + i;
      out.writeUInt32LE(i + 1 < s.sectors ? sec + 1 : 0xfffffffe, fatOff + sec * 4);
    }
  }
  for (let slot = 0; slot < 4; slot++) {
    const off = 2 * SEC + slot * 128;
    out.writeUInt32LE(0xffffffff, off + 68);
    out.writeUInt32LE(0xffffffff, off + 72);
    out.writeUInt32LE(0xffffffff, off + 76);
    out.writeUInt32LE(0xfffffffe, off + 116);
  }
  const writeDirEntry = (slot, name, objType, left, right, child, startSec, size) => {
    const off = 2 * SEC + slot * 128;
    const nameBuf = Buffer.from(name + '\0', 'utf16le');
    nameBuf.copy(out, off);
    out.writeUInt16LE(nameBuf.length, off + 64);
    out.writeUInt8(objType, off + 66);
    out.writeUInt8(1, off + 67);
    out.writeUInt32LE(left >>> 0, off + 68);
    out.writeUInt32LE(right >>> 0, off + 72);
    out.writeUInt32LE(child >>> 0, off + 76);
    out.writeUInt32LE(startSec >>> 0, off + 116);
    out.writeUInt32LE(size >>> 0, off + 120);
  };
  writeDirEntry(0, 'Root Entry', 5, 0xffffffff, 0xffffffff, 1, 0xfffffffe, 0);
  if (rootClsid) rootClsid.copy(out, 2 * SEC + 80);
  for (let i = 0; i < paddedStreams.length; i++) {
    const s = paddedStreams[i];
    writeDirEntry(
      i + 1,
      s.name,
      2,
      0xffffffff,
      i + 1 < paddedStreams.length ? i + 2 : 0xffffffff,
      0xffffffff,
      s.startSec,
      s.size,
    );
  }
  for (const s of paddedStreams) s.buf.copy(out, (1 + s.startSec) * SEC);
  return out;
}

function createSampleLegacyXls(outPath) {
  const biff = (rec, payload) => {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(rec, 0);
    h.writeUInt16LE(payload.length, 2);
    return Buffer.concat([h, payload]);
  };
  const bofWb = biff(0x0809, Buffer.from([0x00, 0x06, 0x05, 0x00, 0xbb, 0x0d, 0xcc, 0x07, 0, 0, 0, 0, 0x06, 0, 0, 0]));
  const codepage = biff(0x0042, Buffer.from([0xb0, 0x04]));
  const sheetName = Buffer.from('LegacySheet', 'latin1');
  const bsPayload = Buffer.alloc(8 + sheetName.length);
  bsPayload.writeUInt8(sheetName.length, 6);
  bsPayload.writeUInt8(0, 7);
  sheetName.copy(bsPayload, 8);
  const boundsheet = biff(0x0085, bsPayload);
  const eof = biff(0x000a, Buffer.alloc(0));
  const globals = [bofWb, codepage, boundsheet, eof];
  boundsheet.writeUInt32LE(globals.reduce((acc, b) => acc + b.length, 0), 4);
  const bofWs = biff(0x0809, Buffer.from([0x00, 0x06, 0x10, 0x00, 0xbb, 0x0d, 0xcc, 0x07, 0, 0, 0, 0, 0x06, 0, 0, 0]));
  const numPayload = Buffer.alloc(14);
  numPayload.writeUInt16LE(0, 0);
  numPayload.writeUInt16LE(0, 2);
  numPayload.writeUInt16LE(0, 4);
  numPayload.writeDoubleLE(42.5, 6);
  const numRec = biff(0x0203, numPayload);
  fs.writeFileSync(outPath, buildCfb([{ name: 'Workbook', data: Buffer.concat([...globals, bofWs, numRec, eof]) }]));
}

function createSampleLegacyPpt(outPath) {
  const pptRec = (verInst, type, payload) => {
    const h = Buffer.alloc(8);
    h.writeUInt16LE(verInst, 0);
    h.writeUInt16LE(type, 2);
    h.writeUInt32LE(payload.length, 4);
    return Buffer.concat([h, payload]);
  };
  const docAtom = Buffer.alloc(40);
  docAtom.writeInt32LE(5760, 0);
  docAtom.writeInt32LE(4320, 4);
  docAtom.writeInt32LE(4320, 8);
  docAtom.writeInt32LE(5760, 12);
  docAtom.writeInt32LE(1, 16);
  docAtom.writeInt32LE(2, 20);
  docAtom.writeUInt16LE(1, 32);
  docAtom.writeUInt16LE(0, 34);

  const masterPersist = Buffer.alloc(20);
  masterPersist.writeUInt32LE(2, 0);
  masterPersist.writeUInt32LE(0x80000000 >>> 0, 12);
  const slidePersist = Buffer.alloc(20);
  slidePersist.writeUInt32LE(3, 0);
  slidePersist.writeUInt32LE(256, 12);

  const masterList = pptRec(0x001f, 4080, pptRec(0x0000, 1011, masterPersist));
  const slideList = pptRec(0x000f, 4080, pptRec(0x0000, 1011, slidePersist));

  const fdgg = Buffer.alloc(24);
  fdgg.writeUInt32LE(1026, 0);
  fdgg.writeUInt32LE(2, 4);
  fdgg.writeUInt32LE(2, 8);
  fdgg.writeUInt32LE(2, 12);
  fdgg.writeUInt32LE(1, 16);
  fdgg.writeUInt32LE(2, 20);
  const dgg = pptRec(0x000f, 1035, pptRec(0x000f, 0xf000, pptRec(0x0000, 0xf006, fdgg)));

  const docContainer = pptRec(
    0x000f,
    1000,
    Buffer.concat([pptRec(0x0001, 1001, docAtom), dgg, masterList, slideList, pptRec(0x0000, 1002, Buffer.alloc(0))]),
  );

  const makeSlideContainer = (type, masterIdRef, dgId, spidSeed) => {
    const sa = Buffer.alloc(24);
    sa.writeInt32LE(0, 0);
    sa.writeUInt32LE(masterIdRef >>> 0, 12);
    sa.writeUInt16LE(7, 20);
    const fdg = Buffer.alloc(8);
    fdg.writeUInt32LE(1, 0);
    fdg.writeUInt32LE(spidSeed, 4);
    const fsp = Buffer.alloc(8);
    fsp.writeUInt32LE(spidSeed, 0);
    fsp.writeUInt32LE(5, 4);
    const spContainer = pptRec(
      0x000f,
      0xf004,
      Buffer.concat([pptRec(0x0001, 0xf009, Buffer.alloc(16)), pptRec(0x0002, 0xf00a, fsp)]),
    );
    const dgContainer = pptRec(
      0x000f,
      0xf002,
      Buffer.concat([pptRec((dgId << 4) | 0, 0xf008, fdg), pptRec(0x000f, 0xf003, spContainer)]),
    );
    return pptRec(0x000f, type, Buffer.concat([pptRec(0x0002, 1007, sa), pptRec(0x000f, 1036, dgContainer)]));
  };

  const mainMaster = makeSlideContainer(1016, 0, 1, 1024);
  const slide1 = makeSlideContainer(1006, 0x80000000, 2, 2048);
  const offMaster = docContainer.length;
  const offSlide = offMaster + mainMaster.length;
  const offPersist = offSlide + slide1.length;

  const persistPayload = Buffer.alloc(16);
  persistPayload.writeUInt32LE((3 << 20) | 1, 0);
  persistPayload.writeUInt32LE(0, 4);
  persistPayload.writeUInt32LE(offMaster, 8);
  persistPayload.writeUInt32LE(offSlide, 12);
  const persistRec = pptRec(0x0000, 6002, persistPayload);

  const userEditPayload = Buffer.alloc(28);
  userEditPayload.writeUInt32LE(256, 0);
  userEditPayload.writeUInt8(0x03, 7);
  userEditPayload.writeUInt32LE(offPersist, 12);
  userEditPayload.writeUInt32LE(1, 16);
  userEditPayload.writeUInt32LE(4, 20);
  userEditPayload.writeUInt16LE(1, 24);
  const userEditRec = pptRec(0x0000, 4085, userEditPayload);
  const userEditOffset = offPersist + persistRec.length;

  const pptDocStream = Buffer.concat([docContainer, mainMaster, slide1, persistRec, userEditRec]);
  const userName = Buffer.from('CI', 'latin1');
  const cuPayload = Buffer.alloc(24 + userName.length);
  cuPayload.writeUInt32LE(20, 0);
  cuPayload.writeUInt32LE(0xe391c05f, 4);
  cuPayload.writeUInt32LE(userEditOffset, 8);
  cuPayload.writeUInt16LE(userName.length, 12);
  cuPayload.writeUInt16LE(0x03f4, 14);
  cuPayload.writeUInt8(3, 16);
  userName.copy(cuPayload, 24);
  const currentUserStream = pptRec(0x0000, 4086, cuPayload);

  const pptClsid = Buffer.from([0x10, 0x8d, 0x81, 0x64, 0x9b, 0x4f, 0xcf, 0x11, 0x86, 0xea, 0x00, 0xaa, 0x00, 0xb9, 0x29, 0xe8]);
  fs.writeFileSync(
    outPath,
    buildCfb(
      [
        { name: 'Current User', data: currentUserStream },
        { name: 'PowerPoint Document', data: pptDocStream },
      ],
      pptClsid,
    ),
  );
}

function parseCellNumericValues(sheetXml) {
  const values = {};
  const errors = [];
  const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
  let match;
  while ((match = cellRe.exec(sheetXml)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const refMatch = /\br="([A-Z]+\d+)"/.exec(attrs);
    if (!refMatch) continue;
    const ref = refMatch[1];
    if (/\bt="e"/.test(attrs)) {
      errors.push(ref);
      continue;
    }
    const vMatch = /<v>([^<]+)<\/v>/.exec(body);
    if (vMatch) {
      const num = Number(vMatch[1]);
      if (Number.isFinite(num)) values[ref] = num;
    }
  }
  return { values, errors };
}

const checks = [];
const runCheck = async (name, fn) => {
  try {
    const details = await fn();
    checks.push({ name, passed: true, details });
  } catch (err) {
    checks.push({ name, passed: false, details: err instanceof Error ? err.message : String(err) });
  }
};

const runtime = await kit.discoverRuntime({ resolveEnginePackage });
await runCheck('discover-native-runtime', async () => {
  if (runtime.backend !== 'native') {
    throw new Error('Expected native backend, got ' + runtime.backend);
  }
  if (runtime.version !== '0.2.4') {
    throw new Error('Expected version 0.2.4, got ' + runtime.version);
  }
  return 'runtime=' + runtime.backend + '@' + runtime.version + ' node=' + process.versions.node + (process.versions.electron ? ' electron=' + process.versions.electron : '') + ' engine=' + expectedEnginePackage;
});

const converter = await kit.createConverter({
  resolveEnginePackage,
  fontMetadataCacheDirectory: false,
});

try {
  // 1. PPTX
  await runCheck('pptx-pdf-and-png', async () => {
    const pptxPath = path.join(workDir, 'smoke.pptx');
    const pdfPath = path.join(workDir, 'smoke-pptx.pdf');
    const pngDir = path.join(workDir, 'smoke-pptx-pngs');
    createSamplePptx(pptxPath);
    const pdfRes = await converter.convert({ inputPath: pptxPath, outputPath: pdfPath });
    const pdfBytes = assertValidPdf(pdfPath);
    if (pdfRes.backend !== 'native' || pdfRes.pageCount !== 2) {
      throw new Error('Unexpected PPTX PDF result: ' + JSON.stringify(pdfRes));
    }
    const imgRes = await converter.renderImages({ inputPath: pptxPath, outputDir: pngDir, dpi: 144 });
    if (imgRes.backend !== 'native' || imgRes.images.length !== 2) {
      throw new Error('Expected 2 PPTX PNG images, got ' + imgRes.images.length);
    }
    const stats = imgRes.images.map((img) => decodePngAndCheckNonWhite(img.path));
    return 'pdf=' + pdfBytes + 'B (' + pdfRes.pageCount + ' pages), pngs=' + stats.map((s) => s.width + 'x' + s.height + ' nonWhite=' + (s.nonWhiteRatio * 100).toFixed(1) + '%').join(', ');
  });

  // 2. DOCX
  await runCheck('docx-pdf-and-png', async () => {
    const docxPath = path.join(workDir, 'smoke.docx');
    const pdfPath = path.join(workDir, 'smoke-docx.pdf');
    const pngDir = path.join(workDir, 'smoke-docx-pngs');
    createSampleDocx(docxPath);
    const pdfRes = await converter.convert({ inputPath: docxPath, outputPath: pdfPath });
    const pdfBytes = assertValidPdf(pdfPath);
    if (pdfRes.backend !== 'native' || !pdfRes.pageCount || pdfRes.pageCount < 1) {
      throw new Error('Unexpected DOCX PDF result: ' + JSON.stringify(pdfRes));
    }
    const imgRes = await converter.renderImages({ inputPath: docxPath, outputDir: pngDir, dpi: 144 });
    if (imgRes.backend !== 'native' || imgRes.images.length < 1) {
      throw new Error('Expected >=1 DOCX PNG image, got ' + imgRes.images.length);
    }
    const stats = imgRes.images.map((img) => decodePngAndCheckNonWhite(img.path));
    return 'pdf=' + pdfBytes + 'B (' + pdfRes.pageCount + ' page), png=' + stats[0].width + 'x' + stats[0].height + ' nonWhite=' + (stats[0].nonWhiteRatio * 100).toFixed(1) + '%';
  });

  // 3. XLSX recalculate + PDF + CSV + PNG
  await runCheck('xlsx-recalculate-pdf-csv-png', async () => {
    const xlsxPath = path.join(workDir, 'smoke.xlsx');
    const recalcPath = path.join(workDir, 'smoke-recalc.xlsx');
    const pdfPath = path.join(workDir, 'smoke-xlsx.pdf');
    const csvPath = path.join(workDir, 'smoke-summary.csv');
    const pngDir = path.join(workDir, 'smoke-xlsx-pngs');
    createSampleXlsx(xlsxPath);

    const recalcRes = await converter.recalculate({ inputPath: xlsxPath, outputPath: recalcPath });
    if (recalcRes.backend !== 'native') {
      throw new Error('Expected native recalculate backend, got ' + recalcRes.backend);
    }
    const { entries } = assertValidZipWithEntry(recalcPath, 'xl/worksheets/sheet2.xml');
    const sheet2Xml = Buffer.from(entries['xl/worksheets/sheet2.xml']).toString('utf8');
    const { values, errors } = parseCellNumericValues(sheet2Xml);
    if (errors.length > 0) {
      throw new Error('Formula errors after recalculate: ' + errors.join(', '));
    }
    const expected = {
      B2: 400,
      B3: 400 / 3,
      B4: 149.75,
      B5: 60,
    };
    let maxDiff = 0;
    for (const [cell, exp] of Object.entries(expected)) {
      const actual = values[cell];
      if (typeof actual !== 'number') {
        throw new Error('Missing cached formula value for Summary!' + cell + ' after recalculate');
      }
      const diff = Math.abs(actual - exp);
      if (diff > maxDiff) maxDiff = diff;
      if (diff > tolerance) {
        throw new Error('Formula mismatch at Summary!' + cell + ': expected ' + exp + ', got ' + actual + ' (diff=' + diff + ')');
      }
    }

    const pdfRes = await converter.convert({ inputPath: recalcPath, outputPath: pdfPath });
    const pdfBytes = assertValidPdf(pdfPath);
    if (pdfRes.backend !== 'native' || !pdfRes.pageCount || pdfRes.pageCount < 1) {
      throw new Error('Unexpected XLSX PDF result: ' + JSON.stringify(pdfRes));
    }

    await converter.convert({ inputPath: recalcPath, outputPath: csvPath, sheet: 'Summary' });
    const csvText = fs.readFileSync(csvPath, 'utf8');
    if (!csvText.includes('400') || !csvText.includes('60')) {
      throw new Error('CSV export missing recalculated values: ' + csvText);
    }

    const imgRes = await converter.renderImages({ inputPath: recalcPath, outputDir: pngDir, sheet: 'Summary', dpi: 144 });
    if (imgRes.backend !== 'native' || imgRes.images.length < 1) {
      throw new Error('Expected >=1 XLSX PNG image, got ' + imgRes.images.length);
    }
    const stats = imgRes.images.map((img) => decodePngAndCheckNonWhite(img.path));
    return 'recalc maxDiff=' + maxDiff.toExponential(2) + ' (<=1e-6), pdf=' + pdfBytes + 'B, png=' + stats[0].width + 'x' + stats[0].height + ' nonWhite=' + (stats[0].nonWhiteRatio * 100).toFixed(1) + '%';
  });

  // 4. Legacy .doc -> .docx
  await runCheck('legacy-doc-to-docx', async () => {
    if (!legacyDocPath || !fs.existsSync(legacyDocPath)) {
      throw new Error('Legacy .doc fixture missing: ' + String(legacyDocPath));
    }
    const outPath = path.join(workDir, 'legacy-out.docx');
    const res = await converter.convert({ inputPath: legacyDocPath, outputPath: outPath });
    const { bytes } = assertValidZipWithEntry(outPath, 'word/document.xml');
    return 'backend=' + res.backend + ' out=' + bytes + 'B';
  });

  // 5. Legacy .xls -> .xlsx
  await runCheck('legacy-xls-to-xlsx', async () => {
    const inPath = legacyXlsPath && fs.existsSync(legacyXlsPath) ? legacyXlsPath : path.join(workDir, 'legacy.xls');
    if (!fs.existsSync(inPath)) createSampleLegacyXls(inPath);
    const outPath = path.join(workDir, 'legacy-out.xlsx');
    const res = await converter.convert({ inputPath: inPath, outputPath: outPath });
    const { bytes, entries } = assertValidZipWithEntry(outPath, 'xl/workbook.xml');
    if (!legacyXlsPath) {
      const workbookXml = Buffer.from(entries['xl/workbook.xml'] || []).toString('utf8');
      if (!workbookXml.includes('LegacySheet')) {
        throw new Error('Converted legacy .xls did not preserve worksheet LegacySheet');
      }
    }
    return 'backend=' + res.backend + ' out=' + bytes + 'B';
  });

  // 6. Legacy .ppt -> .pptx
  await runCheck('legacy-ppt-to-pptx', async () => {
    const inPath = legacyPptPath && fs.existsSync(legacyPptPath) ? legacyPptPath : path.join(workDir, 'legacy.ppt');
    if (!fs.existsSync(inPath)) createSampleLegacyPpt(inPath);
    const outPath = path.join(workDir, 'legacy-out.pptx');
    const res = await converter.convert({ inputPath: inPath, outputPath: outPath });
    const { bytes } = assertValidZipWithEntry(outPath, 'ppt/presentation.xml');
    return 'backend=' + res.backend + ' out=' + bytes + 'B';
  });
} finally {
  await converter.dispose();
}

process.stdout.write('__SMOKE_JSON__' + JSON.stringify({ checks }) + '\n');
`;
}

function resolveLegacyFixtures(legacyDir?: string): {
  doc?: string;
  xls?: string;
  ppt?: string;
} {
  const result: { doc?: string; xls?: string; ppt?: string } = {};
  if (legacyDir && existsSync(legacyDir)) {
    for (const entry of readdirSync(legacyDir)) {
      const lower = entry.toLowerCase();
      const full = resolve(legacyDir, entry);
      if (lower.endsWith('.doc') && !result.doc) result.doc = full;
      if (lower.endsWith('.xls') && !result.xls) result.xls = full;
      if (lower.endsWith('.ppt') && !result.ppt) result.ppt = full;
    }
  }
  const repoLegacyDoc = join(
    REPO_ROOT,
    'packages',
    'pi-agent-server',
    'src',
    'tools',
    'read',
    'fixtures',
    'legacy-word-bilingual.doc',
  );
  if (!result.doc && existsSync(repoLegacyDoc)) {
    result.doc = repoLegacyDoc;
  }
  return result;
}

function runTargetRuntimeSmoke(
  layout: ResolvedLayout,
  spec: TargetSpec,
  legacyDir?: string,
): CheckOutcome[] {
  const workDir = mkdtempSync(join(tmpdir(), 'selection-verify-office-'));
  try {
    const scriptPath = join(workDir, 'smoke-runner.mjs');
    writeFileSync(scriptPath, buildRuntimeSmokeScript(), 'utf8');

    const legacy = resolveLegacyFixtures(legacyDir);
    const payload = JSON.stringify({
      nodeModulesRoot: layout.nodeModulesRoot,
      expectedEnginePackage: spec.enginePackage,
      workDir,
      legacyDocPath: legacy.doc ?? null,
      legacyXlsPath: legacy.xls ?? null,
      legacyPptPath: legacy.ppt ?? null,
      tolerance: FORMULA_TOLERANCE,
    });

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (layout.runtimeUseElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }

    const proc = spawnSync(layout.runtimeExecutable, [scriptPath, payload], {
      cwd: layout.appRoot,
      env,
      encoding: 'utf8',
      timeout: 180_000,
    });

    const stdout = proc.stdout ?? '';
    const stderr = proc.stderr ?? '';
    const markerLine = stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('__SMOKE_JSON__'));

    if (!markerLine) {
      return [
        {
          name: 'runtime-smoke-subprocess',
          passed: false,
          details: `Smoke runner exited with code ${proc.status ?? 'null'}${proc.error ? ` (${proc.error.message})` : ''}\nstderr: ${stderr.trim()}\nstdout: ${stdout.trim()}`,
        },
      ];
    }

    const parsed = JSON.parse(markerLine.slice('__SMOKE_JSON__'.length)) as {
      checks: CheckOutcome[];
    };
    if (proc.status !== 0) {
      parsed.checks.push({
        name: 'runtime-smoke-exit',
        passed: false,
        details: `Runner exited with status ${proc.status}: ${stderr.trim()}`,
      });
    }
    return parsed.checks;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function main(): void {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      dev: { type: 'boolean', default: false },
      app: { type: 'string' },
      target: { type: 'string' },
      'legacy-dir': { type: 'string' },
      report: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(`Usage:
  bun run scripts/ci/verify-packaged-office.ts --dev
  bun run scripts/ci/verify-packaged-office.ts --app <unpacked-app-dir> [--target <win32-x64|darwin-arm64|darwin-x64|linux-x64>]

Options:
  --dev                 Verify development node_modules and repo NOTICE files
  --app <path>          Path to packaged unpacked app (win-unpacked, Selection.app, or resources/app)
  --target <triple>     Target platform-arch override (default: host platform-arch)
  --legacy-dir <dir>    Optional directory containing custom .doc/.xls/.ppt fixtures
  --report <path>       Write JSON report to file
  --json                Print JSON report to stdout
`);
    process.exit(0);
  }

  const spec = resolveTarget(values.target);
  const appPath = values.app ?? positionals[0];
  const layout = resolveLayout({
    dev: values.dev ?? false,
    appPath,
    target: spec.target,
  });

  const startedAt = Date.now();
  const staticChecks = runStaticComplianceChecks(layout, spec);
  const canExecuteRuntime = spec.target === `${process.platform}-${process.arch}`;
  const runtimeChecks = canExecuteRuntime
    ? runTargetRuntimeSmoke(layout, spec, values['legacy-dir'])
    : [
        {
          name: 'runtime-smoke-host-match',
          passed: true,
          details: `Skipped native execution because host ${process.platform}-${process.arch} != target ${spec.target}`,
        },
      ];

  const allChecks = [...staticChecks, ...runtimeChecks];
  const failed = allChecks.filter((c) => !c.passed);
  const report = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    mode: layout.mode,
    target: spec.target,
    enginePackage: `${spec.enginePackage}@${EXPECTED_VERSION}`,
    appRoot: layout.appRoot,
    runtimeExecutable: layout.runtimeExecutable,
    electronRunAsNode: layout.runtimeUseElectronAsNode,
    durationMs: Date.now() - startedAt,
    summary: {
      total: allChecks.length,
      passed: allChecks.length - failed.length,
      failed: failed.length,
    },
    checks: allChecks,
  };

  if (values.report) {
    writeFileSync(resolve(values.report), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `\n=== Selection Packaged Office Verification (${layout.mode}, ${spec.target}) ===`,
    );
    console.log(`  App root: ${layout.appRoot}`);
    console.log(
      `  Runtime:  ${layout.runtimeExecutable}${layout.runtimeUseElectronAsNode ? ' (ELECTRON_RUN_AS_NODE=1)' : ''}`,
    );
    for (const check of allChecks) {
      const icon = check.passed ? 'PASS' : 'FAIL';
      console.log(`  [${icon}] ${check.name}: ${check.details}`);
    }
    console.log(
      `\nSummary: ${report.summary.passed}/${report.summary.total} passed in ${report.durationMs}ms`,
    );
  }

  if (failed.length > 0) {
    process.exit(1);
  }
}

main();
