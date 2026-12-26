#!/usr/bin/env node
/**
 * Build a self-contained portable directory package of gflow-cli using
 * Astral python-build-standalone (CPython 3.13.18 install_only_stripped).
 *
 * Usage:
 *   node scripts/build-portable.mjs --target <win32-x64|darwin-arm64|darwin-x64|linux-x64> [--version <ver>]
 *
 * Zero external npm dependencies; requires Node >= 20, tar, and uv.
 * Does NOT download Playwright Chromium (users reuse local Google Chrome).
 */
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PBS_TAG = '20261215'
const PBS_VERSION = '3.13.18+20261215'
const PBS_BASE = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_TAG}`

const TARGETS = {
  'win32-x64': {
    pbsFile: `cpython-${PBS_VERSION}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`,
    pbsSha256: '8eeb270d51cc9cd544cb6c314719f170b251859b61016ec7915494d016ef5932',
    ext: 'zip',
    isWindows: true,
    shimName: 'gflow.cmd'
  },
  'darwin-arm64': {
    pbsFile: `cpython-${PBS_VERSION}-aarch64-apple-darwin-install_only_stripped.tar.gz`,
    pbsSha256: 'd48c41b0e03bb060c3a87e18b00e4b1947671fb0286fa6c9066e1637f40c82c8',
    ext: 'tar.gz',
    isWindows: false,
    shimName: 'gflow'
  },
  'darwin-x64': {
    pbsFile: `cpython-${PBS_VERSION}-x86_64-apple-darwin-install_only_stripped.tar.gz`,
    pbsSha256: 'f42a1c210e73a27dcbecb5bafc0ef6733b5d9f2606c73fc714ecef3e3428cfc0',
    ext: 'tar.gz',
    isWindows: false,
    shimName: 'gflow'
  },
  'linux-x64': {
    pbsFile: `cpython-${PBS_VERSION}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    pbsSha256: 'ff74eb4cbfedf13968cb04545b4626bbcd1c05bf976f7dbaa625cb5143ef44b7',
    ext: 'tar.gz',
    isWindows: false,
    shimName: 'gflow'
  }
}

function fail(message) {
  console.error(`[build-portable] ERROR: ${message}`)
  process.exit(1)
}

function parseArg(name) {
  const idx = process.argv.indexOf(name)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null
}

function readProjectVersion() {
  const pyproject = readFileSync(join(repoRoot, 'pyproject.toml'), 'utf8')
  const match = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)
  if (!match) fail('Could not read version from pyproject.toml')
  return match[1]
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

async function downloadAndVerify(url, destPath, expectedSha256) {
  if (existsSync(destPath) && sha256File(destPath) === expectedSha256) {
    console.log(`[build-portable] Using cached ${destPath}`)
    return
  }
  mkdirSync(dirname(destPath), { recursive: true })
  console.log(`[build-portable] Downloading ${url}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) fail(`Download failed HTTP ${res.status}: ${url}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  writeFileSync(destPath, bytes)
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expectedSha256) {
    rmSync(destPath, { force: true })
    fail(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`)
  }
  console.log(`[build-portable] Verified SHA-256: ${actual}`)
}

function systemTarExe() {
  if (process.platform === 'win32' && process.env.SystemRoot) {
    const candidate = join(process.env.SystemRoot, 'System32', 'tar.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'tar'
}

function findPosixPythonBinaryName(pythonBinDir) {
  const entries = readdirSync(pythonBinDir)
  for (const name of ['python3.13', 'python3', 'python']) {
    const full = join(pythonBinDir, name)
    if (entries.includes(name) && existsSync(full) && !lstatSync(full).isSymbolicLink()) {
      return name
    }
  }
  for (const name of entries) {
    if (/^python3\.\d+$/.test(name) && !lstatSync(join(pythonBinDir, name)).isSymbolicLink()) {
      return name
    }
  }
  fail(`Could not find real Python executable in ${pythonBinDir}`)
}

function pruneTree(stageDir, isWindows) {
  const pyDir = join(stageDir, 'python')
  const topRemove = ['include', 'tcl', 'Tools', 'Doc', 'libs']
  for (const rel of topRemove) {
    rmSync(join(pyDir, rel), { recursive: true, force: true })
  }
  const stdlibDir = isWindows
    ? join(pyDir, 'Lib')
    : join(pyDir, 'lib', 'python3.13')
  const stdlibRemove = ['test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'venv']
  for (const rel of stdlibRemove) {
    rmSync(join(stdlibDir, rel), { recursive: true, force: true })
  }
  const walkAndPrune = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') {
          rmSync(full, { recursive: true, force: true })
          continue
        }
        walkAndPrune(full)
      } else if (entry.isFile()) {
        if (/\.(?:pyc|pyo|pdb|a)$/i.test(entry.name)) {
          rmSync(full, { force: true })
        }
      }
    }
  }
  walkAndPrune(pyDir)
}

function dereferenceAllSymlinks(stageDir, realPythonName) {
  const stageReal = realpathSync(stageDir)
  // Remove redundant python/bin/python* symlink aliases (our shim invokes realPythonName directly).
  const binDir = join(stageDir, 'python', 'bin')
  if (existsSync(binDir)) {
    for (const name of readdirSync(binDir)) {
      if (name === realPythonName) continue
      const full = join(binDir, name)
      if (lstatSync(full).isSymbolicLink()) {
        rmSync(full, { force: true })
      }
    }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const lstat = lstatSync(full)
      if (lstat.isSymbolicLink()) {
        let targetReal
        try {
          targetReal = realpathSync(full)
        } catch {
          // Broken symlink (e.g. optional doc/alias) — remove it.
          rmSync(full, { force: true })
          continue
        }
        if (targetReal !== stageReal && !targetReal.startsWith(stageReal + sep)) {
          fail(`Symlink escapes staging root: ${relative(stageDir, full)} -> ${targetReal}`)
        }
        const targetStat = statSync(targetReal)
        if (targetStat.isDirectory()) {
          // Avoid duplicating entire directories; drop dangling/redundant dir symlink only if inside lib aliases.
          fail(`Unexpected directory symlink inside portable bundle: ${relative(stageDir, full)}`)
        }
        rmSync(full, { force: true })
        copyFileSync(targetReal, full)
        chmodSync(full, targetStat.mode & 0o777)
        continue
      }
      if (lstat.isDirectory()) walk(full)
    }
  }
  walk(stageDir)
  // Final assertion: zero symlinks remain.
  const verifyNoSymlinks = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) fail(`Symlink remained after dereference: ${relative(stageDir, full)}`)
      if (st.isDirectory()) verifyNoSymlinks(full)
    }
  }
  verifyNoSymlinks(stageDir)
}

function measureTree(dir) {
  let files = 0
  let bytes = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      const st = lstatSync(full)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        files += 1
        bytes += st.size
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

function writeShim(stageDir, spec, realPythonName) {
  if (spec.isWindows) {
    const content = [
      '@echo off',
      'setlocal',
      'set "PYTHONUTF8=1"',
      'set "PYTHONIOENCODING=utf-8"',
      'set "PYTHONNOUSERSITE=1"',
      '"%~dp0python\\python.exe" -m gflow_cli %*',
      'endlocal & exit /b %ERRORLEVEL%',
      ''
    ].join('\r\n')
    writeFileSync(join(stageDir, 'gflow.cmd'), content, 'utf8')
    return join(stageDir, 'gflow.cmd')
  }
  const content = [
    '#!/bin/sh',
    'DIR="$(cd "$(dirname "$0")" && pwd)"',
    'export PYTHONUTF8=1',
    'export PYTHONIOENCODING=utf-8',
    'export PYTHONNOUSERSITE=1',
    `exec "$DIR/python/bin/${realPythonName}" -m gflow_cli "$@"`,
    ''
  ].join('\n')
  const shimPath = join(stageDir, 'gflow')
  writeFileSync(shimPath, content, 'utf8')
  chmodSync(shimPath, 0o755)
  return shimPath
}

function smokeTest(shimPath, spec, expectedVersion) {
  const minimalPath = spec.isWindows
    ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32`
    : '/usr/bin:/bin'
  const cleanEnv = {
    ...(spec.isWindows
      ? {
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          WINDIR: process.env.SystemRoot || 'C:\\Windows',
          TEMP: process.env.TEMP || 'C:\\Windows\\Temp',
          TMP: process.env.TMP || 'C:\\Windows\\Temp',
          LOCALAPPDATA: process.env.LOCALAPPDATA || '',
          APPDATA: process.env.APPDATA || '',
          USERPROFILE: process.env.USERPROFILE || '',
          ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
        }
      : {
          HOME: process.env.HOME || '/tmp',
          TMPDIR: process.env.TMPDIR || '/tmp'
        }),
    PATH: minimalPath
  }
  const runSmoke = (args) => {
    const result = spec.isWindows
      ? spawnSync(cleanEnv.ComSpec, ['/d', '/s', '/c', `"${shimPath}" ${args.join(' ')}`], {
          env: cleanEnv,
          encoding: 'utf8',
          windowsVerbatimArguments: true
        })
      : spawnSync(shimPath, args, { env: cleanEnv, encoding: 'utf8' })
    if (result.status !== 0) {
      fail(`Smoke test failed (${args.join(' ')}), exit=${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
    }
    return `${result.stdout || ''}\n${result.stderr || ''}`
  }
  const versionOut = runSmoke(['--version'])
  if (!versionOut.includes(expectedVersion)) {
    fail(`--version output missing ${expectedVersion}: ${versionOut}`)
  }
  const helpOut = runSmoke(['--help'])
  if (!helpOut.includes('credits') || !helpOut.includes('image') || !helpOut.includes('video')) {
    fail(`--help output incomplete:\n${helpOut}`)
  }
  runSmoke(['credits', '--help'])
  console.log(`[build-portable] Clean-PATH smoke test passed: ${versionOut.trim()}`)
}

function createZipWithPython(pythonExe, sourceDir, outZipPath) {
  const pyCode = [
    'import os, sys, zipfile',
    'src = os.path.abspath(sys.argv[1])',
    'out = os.path.abspath(sys.argv[2])',
    'root_name = os.path.basename(src)',
    'with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '    for dirpath, dirnames, filenames in os.walk(src):',
    '        dirnames.sort()',
    '        for name in sorted(filenames):',
    '            full = os.path.join(dirpath, name)',
    '            rel = os.path.relpath(full, src).replace(os.sep, "/")',
    '            zf.write(full, f"{root_name}/{rel}")'
  ].join('\n')
  execFileSync(pythonExe, ['-c', pyCode, sourceDir, outZipPath], { stdio: 'inherit' })
}

async function main() {
  const target = parseArg('--target')
  if (!target || !TARGETS[target]) {
    fail(`Invalid or missing --target. Expected one of: ${Object.keys(TARGETS).join(', ')}`)
  }
  const spec = TARGETS[target]
  const baseVersion = readProjectVersion()
  const rawVersion = parseArg('--version') || `${baseVersion}-portable.1`
  const version = rawVersion.replace(/^v/, '')

  const cacheDir = join(repoRoot, 'dist', 'cache')
  const portableRoot = join(repoRoot, 'dist', 'portable')
  const releaseDir = join(repoRoot, 'dist', 'release')
  const folderName = `gflow-${version}-${target}`
  const stageDir = join(portableRoot, folderName)
  const pbsArchivePath = join(cacheDir, spec.pbsFile)

  await downloadAndVerify(`${PBS_BASE}/${spec.pbsFile}`, pbsArchivePath, spec.pbsSha256)

  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  mkdirSync(releaseDir, { recursive: true })

  console.log(`[build-portable] Extracting ${spec.pbsFile}...`)
  execFileSync(systemTarExe(), ['-xzf', pbsArchivePath, '-C', stageDir], { stdio: 'inherit' })

  const pythonExe = spec.isWindows
    ? join(stageDir, 'python', 'python.exe')
    : join(stageDir, 'python', 'bin', findPosixPythonBinaryName(join(stageDir, 'python', 'bin')))
  if (!existsSync(pythonExe)) fail(`Python executable missing after extract: ${pythonExe}`)

  console.log('[build-portable] Installing gflow-cli into portable Python...')
  const installArgs = ['pip', 'install', '--python', pythonExe, '--no-compile', '--break-system-packages', repoRoot]
  execFileSync('uv', installArgs, { stdio: 'inherit', cwd: repoRoot })

  console.log('[build-portable] Pruning non-runtime files...')
  pruneTree(stageDir, spec.isWindows)

  let realPythonName = 'python.exe'
  if (!spec.isWindows) {
    realPythonName = findPosixPythonBinaryName(join(stageDir, 'python', 'bin'))
    console.log(`[build-portable] Dereferencing POSIX symlinks (entry: ${realPythonName})...`)
    dereferenceAllSymlinks(stageDir, realPythonName)
  }

  const shimPath = writeShim(stageDir, spec, realPythonName)
  const licensePath = join(repoRoot, 'LICENSE')
  if (existsSync(licensePath)) copyFileSync(licensePath, join(stageDir, 'LICENSE'))
  writeFileSync(
    join(stageDir, 'PORTABLE_ORIGIN.md'),
    [
      '# multideck-flow-cli portable package',
      '',
      `- Upstream: https://github.com/ffroliva/gflow-cli (MIT License)`,
      `- Packaged version: ${version} (gflow-cli ${baseVersion})`,
      `- Target: ${target}`,
      `- Bundled runtime: astral-sh/python-build-standalone ${PBS_TAG} (CPython ${PBS_VERSION})`,
      '- Playwright Chromium is intentionally NOT bundled; uses local Google Chrome.',
      ''
    ].join('\n'),
    'utf8'
  )

  smokeTest(shimPath, spec, baseVersion)

  const stats = measureTree(stageDir)
  const archiveName = `${folderName}.${spec.ext}`
  const archivePath = join(releaseDir, archiveName)
  rmSync(archivePath, { force: true })

  console.log(`[build-portable] Creating archive ${archiveName}...`)
  if (spec.isWindows) {
    createZipWithPython(pythonExe, stageDir, archivePath)
  } else {
    execFileSync(systemTarExe(), ['-czf', archivePath, '-C', portableRoot, folderName], { stdio: 'inherit' })
  }

  const archiveSize = statSync(archivePath).size
  const sha256 = sha256File(archivePath)
  writeFileSync(join(releaseDir, `${archiveName}.sha256`), `${sha256}  ${archiveName}\n`, 'utf8')

  console.log(
    JSON.stringify(
      {
        target,
        version,
        archiveName,
        archivePath,
        archiveBytes: archiveSize,
        archiveMB: Number((archiveSize / 1024 / 1024).toFixed(2)),
        extractedFiles: stats.files,
        extractedMB: Number((stats.bytes / 1024 / 1024).toFixed(2)),
        sha256
      },
      null,
      2
    )
  )
}

main().catch((err) => fail(err?.stack || String(err)))
