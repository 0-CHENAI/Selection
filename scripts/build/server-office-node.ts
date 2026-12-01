import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { curlDownload, verifySha256, type Arch } from './common'

// Official Node release archives. Ship only the executable and its license.
const version = '22.23.5'
const checksums = {
  'darwin-arm64': 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d',
  'darwin-x64': 'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422',
  'linux-arm64': '8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3',
  'linux-x64': 'c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1',
}

export async function installServerOfficeNode(config: {
  platform: 'darwin' | 'linux'
  arch: Arch
  electronDir: string
  outputDir: string
  skipDownload: boolean
}): Promise<void> {
  const target = `${config.platform}-${config.arch}` as const
  const name = `node-v${version}-${target}`
  const cache = join(config.electronDir, '.cache', 'downloads')
  const archive = join(cache, `${name}.tar.gz`)
  await mkdir(cache, { recursive: true })
  if (!existsSync(archive) || !(await verifySha256(archive, checksums[target]))) {
    if (config.skipDownload) {
      throw new Error(`Verified Node archive required for --skip-download: ${archive}`)
    }
    const temp = await mkdtemp(join(cache, 'office-node-'))
    try {
      const download = join(temp, `${name}.tar.gz`)
      await curlDownload(download, [`https://nodejs.org/dist/v${version}/${name}.tar.gz`])
      if (!(await verifySha256(download, checksums[target]))) {
        throw new Error(`Invalid checksum for ${name}`)
      }
      await rename(download, archive)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  const dest = join(config.outputDir, 'vendor', 'node')
  await mkdir(dest, { recursive: true })
  await $`tar -xzf ${archive} -C ${dest} --strip-components=1 ${name + '/bin/node'} ${name + '/LICENSE'}`
  await chmod(join(dest, 'bin', 'node'), 0o755)
}
