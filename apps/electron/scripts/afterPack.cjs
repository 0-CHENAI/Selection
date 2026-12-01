/**
 * electron-builder afterPack hook
 *
 * Copies the pre-compiled macOS 26+ Liquid Glass icon (Assets.car) into the
 * app bundle. The Assets.car file is compiled locally using actool with the
 * macOS 26 SDK (not available in CI), then committed to the repo.
 *
 * To regenerate Assets.car after icon changes:
 *   cd apps/electron
 *   xcrun actool "resources/icon.icon" --compile "resources" \
 *     --app-icon AppIcon --minimum-deployment-target 26.0 \
 *     --platform macosx --output-partial-info-plist /dev/null
 *
 * For older macOS versions, the app falls back to icon.icns which is
 * included separately by electron-builder.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { createRequire } = require('module');
const { packageHostRuntimeArchives } = require('./package-host-runtimes.cjs');
const {
  copyRuntimeTree,
  shouldPreserveRuntimeSymlinks,
} = require('../../../scripts/build/copy-runtime-tree.cjs');

function copySharpRuntime(context, resourcesRoot) {
  const archName = ({ 1: 'x64', 3: 'arm64' })[context.arch] || String(context.arch);
  const target = `${context.electronPlatformName}-${archName}`;
  const rootDir = path.resolve(context.packager.projectDir, '..', '..');
  const sharpPackage = JSON.parse(fs.readFileSync(path.join(rootDir, 'node_modules', 'sharp', 'package.json'), 'utf8'));
  // Windows prebuilt sharp already contains its libvips DLLs.
  const packages = context.electronPlatformName === 'win32'
    ? [`@img/sharp-${target}`]
    : [`@img/sharp-${target}`, `@img/sharp-libvips-${target}`];

  for (const name of packages) {
    const source = path.join(rootDir, 'node_modules', name);
    const destination = path.join(resourcesRoot, 'app', 'node_modules', name);
    const version = sharpPackage.optionalDependencies?.[name];
    if (!version) throw new Error(`Sharp does not support packaged target ${target}: ${name}`);

    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(source)) {
      fs.cpSync(source, destination, { recursive: true, dereference: true });
    } else {
      // Cross-platform builds do not install the target's optional dependency.
      const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-sharp-'));
      try {
        const archive = execFileSync('npm', ['pack', `${name}@${version}`, '--pack-destination', temporary, '--silent'],
          { encoding: 'utf8' }).trim().split(/\r?\n/).at(-1);
        if (!archive) throw new Error(`Could not download ${name}@${version}`);
        fs.mkdirSync(destination, { recursive: true });
        execFileSync('tar', ['-xzf', path.join(temporary, archive), '-C', destination, '--strip-components=1']);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
  }

  const binding = path.join(resourcesRoot, 'app', 'node_modules', `@img/sharp-${target}`, 'lib', `sharp-${target}.node`);
  if (!fs.existsSync(binding)) throw new Error(`Packaged sharp binding is missing: ${binding}`);
  if (context.electronPlatformName === 'win32' && !fs.existsSync(path.join(path.dirname(binding), 'libvips-42.dll'))) {
    throw new Error(`Packaged sharp libvips DLL is missing for ${target}`);
  }
  if (target === `${process.platform}-${process.arch}`) {
    const fromMain = createRequire(path.join(resourcesRoot, 'app', 'dist', 'main.cjs'));
    fromMain(`@img/sharp-${target}/sharp.node`);
  }
  console.log(`Packaged sharp native runtime for ${target}`);
}

const LIBREOFFICE_KIT_VERSION = '0.2.4';

const LIBREOFFICE_KIT_TARGETS = {
  'win32-x64': {
    enginePackage: '@deepseek-ai/libreoffice-kit-win32-x64',
    prebuildsPlatform: 'win32-x64',
    frameForwardingPrebuild: 'win32-x64',
    includeKoffi: true,
    koffiPackage: '@koromix/koffi-win32-x64',
    koffiTriplet: 'win32_x64',
  },
  'darwin-arm64': {
    enginePackage: '@deepseek-ai/libreoffice-kit-darwin-arm64',
    prebuildsPlatform: 'darwin-arm64',
    frameForwardingPrebuild: 'darwin-arm64',
    includeKoffi: false,
  },
  'darwin-x64': {
    enginePackage: '@deepseek-ai/libreoffice-kit-darwin-x64',
    prebuildsPlatform: 'darwin-x64',
    frameForwardingPrebuild: 'darwin-x64',
    includeKoffi: false,
  },
  'linux-x64': {
    enginePackage: '@deepseek-ai/libreoffice-kit-linux-x64-glibc',
    prebuildsPlatform: 'linux-x64-glibc',
    frameForwardingPrebuild: null,
    includeKoffi: false,
  },
};

function resolveTargetTriple(context) {
  const archName = ({ 1: 'x64', 3: 'arm64' })[context.arch] || String(context.arch);
  return `${context.electronPlatformName}-${archName}`;
}

function copyOrDownloadNpmPackage(rootDir, packageName, version, destination, tempPrefix) {
  const source = path.join(rootDir, 'node_modules', packageName);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(source)) {
    fs.cpSync(source, destination, { recursive: true, dereference: true });
    return;
  }

  // Cross-platform builds do not install the target's optional dependency locally.
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const archive = execFileSync(
      npmBin,
      ['pack', `${packageName}@${version}`, '--pack-destination', temporary, '--silent'],
      { encoding: 'utf8', shell: process.platform === 'win32' },
    ).trim().split(/\r?\n/).at(-1);
    if (!archive) throw new Error(`Could not download ${packageName}@${version}`);
    fs.mkdirSync(destination, { recursive: true });
    execFileSync('tar', ['-xzf', path.join(temporary, archive), '-C', destination, '--strip-components=1']);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function resolveDependencySource(rootDir, parentDir, depName) {
  const nested = path.join(parentDir, 'node_modules', depName);
  if (fs.existsSync(nested)) return nested;
  const hoisted = path.join(rootDir, 'node_modules', depName);
  if (fs.existsSync(hoisted)) return hoisted;
  return null;
}

function copyJsDependencyTree(rootDir, depName, parentDir, destNodeModules, visited) {
  if (visited.has(depName)) return;
  visited.add(depName);

  const source = resolveDependencySource(rootDir, parentDir, depName);
  if (!source) {
    throw new Error(`Required LibreOfficeKit dependency is missing from node_modules: ${depName}`);
  }
  const destination = path.join(destNodeModules, depName);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, dereference: true });

  const pkgJsonPath = path.join(source, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return;
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  for (const childDep of Object.keys(pkgJson.dependencies || {})) {
    copyJsDependencyTree(rootDir, childDep, source, destNodeModules, visited);
  }
}

function copyWindowsKoffiRuntime(rootDir, destNodeModules, targetSpec) {
  const koffiSource = path.join(rootDir, 'node_modules', 'koffi');
  if (!fs.existsSync(koffiSource)) {
    throw new Error('Required Windows FFI dependency is missing from node_modules: koffi');
  }

  const koffiDest = path.join(destNodeModules, 'koffi');
  fs.rmSync(koffiDest, { recursive: true, force: true });
  fs.mkdirSync(koffiDest, { recursive: true });

  const koffiRuntimeEntries = [
    'package.json',
    'LICENSE.txt',
    'index.js',
    'index.cjs',
    'indirect.js',
    'indirect.cjs',
    'index.d.ts',
    'src/koffi/index.cjs',
    'src/koffi/index.js',
    'src/koffi/indirect.cjs',
    'src/koffi/indirect.js',
    'src/koffi/src/static.cjs',
    'src/koffi/src/static.js',
    'src/koffi/src/trampolines.cjs',
  ];
  for (const rel of koffiRuntimeEntries) {
    const src = path.join(koffiSource, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(koffiDest, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  const localNativeBuild = path.join(koffiSource, 'build', 'koffi', targetSpec.koffiTriplet);
  if (fs.existsSync(localNativeBuild)) {
    const nativeDest = path.join(koffiDest, 'build', 'koffi', targetSpec.koffiTriplet);
    fs.mkdirSync(path.dirname(nativeDest), { recursive: true });
    fs.cpSync(localNativeBuild, nativeDest, { recursive: true, dereference: true });
  }

  const koffiPkg = JSON.parse(fs.readFileSync(path.join(koffiSource, 'package.json'), 'utf8'));
  const prebuildVersion = koffiPkg.optionalDependencies?.[targetSpec.koffiPackage] || koffiPkg.version;
  const prebuildDest = path.join(destNodeModules, targetSpec.koffiPackage);
  copyOrDownloadNpmPackage(rootDir, targetSpec.koffiPackage, prebuildVersion, prebuildDest, 'selection-koffi-');

  const prebuildAddon = path.join(prebuildDest, targetSpec.koffiTriplet, 'koffi.node');
  const buildAddon = path.join(koffiDest, 'build', 'koffi', targetSpec.koffiTriplet, 'koffi.node');
  if (!fs.existsSync(prebuildAddon) && !fs.existsSync(buildAddon)) {
    throw new Error(`Packaged Windows koffi native addon is missing (${prebuildAddon})`);
  }
}

function copyLibreOfficeKitRuntime(context, resourcesRoot) {
  const target = resolveTargetTriple(context);
  const targetSpec = LIBREOFFICE_KIT_TARGETS[target];
  if (!targetSpec) {
    throw new Error(`Unsupported packaged LibreOfficeKit target: ${target}`);
  }

  const rootDir = path.resolve(context.packager.projectDir, '..', '..');
  const destNodeModules = path.join(resourcesRoot, 'app', 'node_modules');
  const metaPackageName = '@deepseek-ai/libreoffice-kit';
  const metaSource = path.join(rootDir, 'node_modules', metaPackageName);
  const metaPkgPath = path.join(metaSource, 'package.json');
  if (!fs.existsSync(metaPkgPath)) {
    throw new Error(`Required package is missing from node_modules: ${metaPackageName}`);
  }

  const metaPkg = JSON.parse(fs.readFileSync(metaPkgPath, 'utf8'));
  const engineVersion = metaPkg.optionalDependencies?.[targetSpec.enginePackage] || metaPkg.version;
  if (engineVersion !== LIBREOFFICE_KIT_VERSION) {
    throw new Error(
      `Unexpected ${targetSpec.enginePackage} version: expected ${LIBREOFFICE_KIT_VERSION}, got ${engineVersion}`,
    );
  }

  // 1. Copy the @deepseek-ai/libreoffice-kit meta-package and prune foreign
  //    frame-forwarding prebuilds (critical for macOS Apple Notarization).
  const metaDest = path.join(destNodeModules, metaPackageName);
  fs.rmSync(metaDest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(metaDest), { recursive: true });
  fs.cpSync(metaSource, metaDest, { recursive: true, dereference: true });

  const framePrebuildsDir = path.join(metaDest, 'frame-forwarding', 'prebuilds');
  if (fs.existsSync(framePrebuildsDir)) {
    for (const entry of fs.readdirSync(framePrebuildsDir, { withFileTypes: true })) {
      if (entry.name !== targetSpec.frameForwardingPrebuild) {
        fs.rmSync(path.join(framePrebuildsDir, entry.name), { recursive: true, force: true });
      }
    }
  }

  // 2. Copy transitive JS runtime dependencies (fontkit, saxes, fflate, etc.).
  const visited = new Set();
  const requiredJsDeps = new Set([
    'fontkit',
    'saxes',
    'fflate',
    ...Object.keys(metaPkg.dependencies || {}),
  ]);
  for (const dep of requiredJsDeps) {
    copyJsDependencyTree(rootDir, dep, metaSource, destNodeModules, visited);
  }

  // 3. Copy or fetch the single target native engine unpacked under resources/app/node_modules
  //    (never tarred, so @electron/osx-sign deep-signs macOS binaries automatically).
  const engineDest = path.join(destNodeModules, targetSpec.enginePackage);
  copyOrDownloadNpmPackage(rootDir, targetSpec.enginePackage, engineVersion, engineDest, 'selection-lokit-');

  // 4. Copy single-platform koffi ONLY for Windows x64; never ship koffi on macOS/Linux.
  if (targetSpec.includeKoffi) {
    copyWindowsKoffiRuntime(rootDir, destNodeModules, targetSpec);
  } else {
    fs.rmSync(path.join(destNodeModules, 'koffi'), { recursive: true, force: true });
    fs.rmSync(path.join(destNodeModules, '@koromix'), { recursive: true, force: true });
  }

  // 5. Fail-closed packaging integrity & compliance gate.
  const deepseekScopeDir = path.join(destNodeModules, '@deepseek-ai');
  const packagedDeepseekEntries = fs.readdirSync(deepseekScopeDir).sort();
  const expectedEngineDirName = targetSpec.enginePackage.split('/')[1];
  const expectedDeepseekEntries = ['libreoffice-kit', expectedEngineDirName].sort();
  if (
    packagedDeepseekEntries.length !== expectedDeepseekEntries.length ||
    packagedDeepseekEntries.some((name, index) => name !== expectedDeepseekEntries[index])
  ) {
    throw new Error(
      `Packaged @deepseek-ai/ packages mismatch for ${target}: expected [${expectedDeepseekEntries.join(', ')}], found [${packagedDeepseekEntries.join(', ')}]`,
    );
  }

  for (const requiredMetaFile of ['LICENSE', 'NOTICE', 'package.json', 'lib/index.js', 'lib/worker.js', 'lib/font-snapshot-worker.js']) {
    const filePath = path.join(metaDest, requiredMetaFile);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Packaged @deepseek-ai/libreoffice-kit file is missing: ${requiredMetaFile}`);
    }
  }

  if (fs.existsSync(framePrebuildsDir)) {
    const remainingPrebuilds = fs.readdirSync(framePrebuildsDir);
    const forbiddenPrebuilds = remainingPrebuilds.filter((name) => name !== targetSpec.frameForwardingPrebuild);
    if (forbiddenPrebuilds.length > 0) {
      throw new Error(
        `Foreign frame-forwarding prebuilds survived pruning for ${target}: ${forbiddenPrebuilds.join(', ')}`,
      );
    }
  }

  const prebuildsPath = path.join(engineDest, 'prebuilds.json');
  if (!fs.existsSync(prebuildsPath)) {
    throw new Error(`Packaged LibreOfficeKit prebuilds.json is missing: ${prebuildsPath}`);
  }
  const prebuilds = JSON.parse(fs.readFileSync(prebuildsPath, 'utf8'));
  if (prebuilds.schemaVersion !== 1) {
    throw new Error(`Invalid LibreOfficeKit prebuilds.json schemaVersion: ${prebuilds.schemaVersion}`);
  }
  if (prebuilds.status !== 'built') {
    throw new Error(`Invalid LibreOfficeKit prebuilds.json status: ${prebuilds.status}`);
  }
  if (prebuilds.version !== LIBREOFFICE_KIT_VERSION) {
    throw new Error(
      `Invalid LibreOfficeKit prebuilds.json version: expected ${LIBREOFFICE_KIT_VERSION}, got ${prebuilds.version}`,
    );
  }
  if (prebuilds.platform !== targetSpec.prebuildsPlatform) {
    throw new Error(
      `Invalid LibreOfficeKit prebuilds.json platform: expected ${targetSpec.prebuildsPlatform}, got ${prebuilds.platform}`,
    );
  }
  if (prebuilds.engine?.kind !== 'native' || typeof prebuilds.engine?.executable !== 'string' || !prebuilds.engine.executable) {
    throw new Error(`Invalid LibreOfficeKit prebuilds.json engine descriptor for ${target}`);
  }

  const executablePath = path.join(engineDest, prebuilds.engine.executable);
  if (!fs.existsSync(executablePath)) {
    throw new Error(`Packaged LibreOfficeKit native executable is missing: ${executablePath}`);
  }
  const executableStat = fs.statSync(executablePath);
  if (!executableStat.isFile() || executableStat.size === 0) {
    throw new Error(`Packaged LibreOfficeKit native executable is empty: ${executablePath}`);
  }
  if (context.electronPlatformName !== 'win32' && process.platform !== 'win32') {
    if ((executableStat.mode & 0o111) === 0) {
      fs.chmodSync(executablePath, 0o755);
    }
    if ((fs.statSync(executablePath).mode & 0o111) === 0) {
      throw new Error(`Packaged LibreOfficeKit native executable is not executable: ${executablePath}`);
    }
  }

  for (const complianceRel of [
    'licenses/LibreOffice-MPL-2.0.txt',
    'licenses/DeepSeek-Harness-MIT.txt',
    'licenses/LibreOffice-third-party.html',
    'sources/core-source.json',
  ]) {
    const compliancePath = path.join(engineDest, complianceRel);
    if (!fs.existsSync(compliancePath)) {
      throw new Error(`Packaged LibreOfficeKit compliance artifact is missing: ${complianceRel}`);
    }
  }
  const sourcesDir = path.join(engineDest, 'sources');
  if (!fs.existsSync(sourcesDir) || fs.readdirSync(sourcesDir).length === 0) {
    throw new Error(`Packaged LibreOfficeKit sources/ directory is missing or empty: ${sourcesDir}`);
  }

  console.log(`Packaged LibreOfficeKit native runtime for ${target} (${targetSpec.enginePackage}@${engineVersion})`);
}

function pruneForeignPlatformRuntimes(context, resourcesRoot) {
  const target = resolveTargetTriple(context);
  const binDirectories = [
    path.join(resourcesRoot, 'app', 'resources', 'bin'),
    path.join(resourcesRoot, 'app', 'dist', 'resources', 'bin'),
  ];
  let prunedCount = 0;
  for (const binDirectory of binDirectories) {
    if (!fs.existsSync(binDirectory)) continue;
    for (const entry of fs.readdirSync(binDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^(?:darwin|win32|linux)-(?:arm64|x64)$/.test(entry.name)) continue;
      if (entry.name === target) continue;
      fs.rmSync(path.join(binDirectory, entry.name), { recursive: true, force: true });
      prunedCount += 1;
    }
  }
  console.log(`Packaged platform bin runtimes pruned to ${target} (removed ${prunedCount} foreign target dir(s))`);
}

function resolvePackagedResourcesRoot(context) {
  if (context.electronPlatformName !== 'darwin') {
    return path.join(context.appOutDir, 'resources');
  }
  const productFilename = context.packager.appInfo.productFilename;
  if (!productFilename) throw new Error('Packaged app product filename is missing');
  return path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources');
}

function hasAny(root, relatives) {
  return relatives.some(relative => fs.existsSync(path.join(root, relative)));
}

function copyHostRuntime(projectDir, resourcesRoot, relative, markers, platform) {
  const source = path.join(projectDir, relative);
  if (!fs.existsSync(source)) throw new Error(`Required host runtime is missing: ${relative}`);
  const destination = path.join(resourcesRoot, 'app', relative);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  // Must match staging: POSIX keeps in-tree file symlinks, Windows flattens.
  // Do not recopy host runtimes with dereference enabled; that inflates macOS Git.
  copyRuntimeTree(source, destination, {
    preserveSymlinks: shouldPreserveRuntimeSymlinks(platform),
  });
  if (!hasAny(destination, markers)) {
    throw new Error(`Packaged host runtime is missing: ${relative}`);
  }
}

function copyAgentRuntimes(context, resourcesRoot) {
  const projectDir = context.packager.projectDir;
  // electron-builder excludes nested node_modules and may omit symlinked vendor directories.
  // Copy the reviewed runtime trees after its filters, before signing the application.
  for (const relative of ['resources/session-mcp-server', 'resources/pi-agent-server', 'vendor/bun']) {
    const source = path.join(projectDir, relative);
    if (!fs.existsSync(source)) throw new Error(`Required agent runtime is missing: ${relative}`);
    const destination = path.join(resourcesRoot, 'app', relative);
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, dereference: true });
  }
  for (const relative of ['resources/session-mcp-server/index.js', 'resources/pi-agent-server/index.js',
    'resources/pi-agent-server/photon_rs_bg.wasm', 'resources/pi-agent-server/image-resize-worker.js', 'resources/pi-agent-server/read-image-resize-worker.js',
    `vendor/bun/${context.electronPlatformName === 'win32' ? 'bun.exe' : 'bun'}`]) {
    if (!fs.existsSync(path.join(resourcesRoot, 'app', relative))) throw new Error(`Packaged agent runtime is missing: ${relative}`);
  }
  if (context.electronPlatformName === 'linux') {
    copyHostRuntime(projectDir, resourcesRoot, 'vendor/git', ['bin/git'], 'linux');
    copyHostRuntime(projectDir, resourcesRoot, 'vendor/python', ['bin/python3', 'bin/python'], 'linux');
  }
  const ripgrep = 'node_modules/@vscode/ripgrep';
  const sources = [path.join(projectDir, ripgrep), path.join(projectDir, '..', '..', ripgrep)];
  const source = sources.find(candidate => fs.existsSync(candidate));
  if (!source) throw new Error('Required search runtime is missing: @vscode/ripgrep');
  const destination = path.join(resourcesRoot, 'app', ripgrep);
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, dereference: true });
  if (!fs.existsSync(path.join(destination, 'bin', context.electronPlatformName === 'win32' ? 'rg.exe' : 'rg'))) {
    throw new Error('Packaged search binary is missing');
  }
}

module.exports = async function afterPack(context) {
  const resourcesRoot = resolvePackagedResourcesRoot(context);
  copyAgentRuntimes(context, resourcesRoot);
  if (context.electronPlatformName !== 'linux') {
    const arch = ({ 1: 'x64', 3: 'arm64' })[context.arch] || String(context.arch);
    packageHostRuntimeArchives(context.packager.projectDir, path.join(resourcesRoot, 'app'), context.electronPlatformName, arch);
  }
  pruneForeignPlatformRuntimes(context, resourcesRoot);
  copySharpRuntime(context, resourcesRoot);
  copyLibreOfficeKitRuntime(context, resourcesRoot);

  // Only process macOS builds
  if (context.electronPlatformName !== 'darwin') {
    console.log('Skipping Liquid Glass icon (not macOS)');
    return;
  }

  const appPath = context.appOutDir;
  const resourcesDir = resourcesRoot;
  const precompiledAssets = path.join(context.packager.projectDir, 'resources', 'Assets.car');

  console.log(`afterPack: projectDir=${context.packager.projectDir}`);
  console.log(`afterPack: looking for Assets.car at ${precompiledAssets}`);

  // Check if pre-compiled Assets.car exists
  if (!fs.existsSync(precompiledAssets)) {
    console.log('Warning: Pre-compiled Assets.car not found in resources/');
    console.log('The app will use the fallback icon.icns on all macOS versions');
    return;
  }

  // Copy pre-compiled Assets.car to the app bundle
  const destAssetsCar = path.join(resourcesDir, 'Assets.car');
  try {
    fs.copyFileSync(precompiledAssets, destAssetsCar);
    console.log(`Liquid Glass icon copied: ${destAssetsCar}`);
  } catch (err) {
    // Don't fail the build if Assets.car can't be copied - app will use fallback icon.icns
    console.log(`Warning: Could not copy Assets.car: ${err.message}`);
    console.log('The app will use the fallback icon.icns on all macOS versions');
  }
};

module.exports.pruneForeignPlatformRuntimes = pruneForeignPlatformRuntimes;
module.exports.resolvePackagedResourcesRoot = resolvePackagedResourcesRoot;
module.exports.copySharpRuntime = copySharpRuntime;
module.exports.copyLibreOfficeKitRuntime = copyLibreOfficeKitRuntime;
module.exports.copyAgentRuntimes = copyAgentRuntimes;
