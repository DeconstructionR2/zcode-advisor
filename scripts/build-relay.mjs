import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { out } from './output-root.mjs'

// Build on Windows with x64 MinGW-w64. CC may point to a standalone gcc.exe.
if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const paths = [
    ...process.env.PATH.split(delimiter),
    'C:/msys64/ucrt64/bin',
    'C:/msys64/mingw64/bin',
    'C:/ruby/msys64/ucrt64/bin',
  ]
  const gcc =
    process.env.CC ||
    paths
      .filter(isAbsolute)
      .map((dir) => join(dir, 'gcc.exe'))
      .find(existsSync)
  if (!gcc) throw Error('Install x64 MinGW-w64 or set CC to its gcc.exe path')
  // GCC subprocesses also need the toolchain DLLs. Do not change the host PATH.
  const env = { ...process.env }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')
  if (isAbsolute(gcc)) env[pathKey] = dirname(resolve(gcc)) + delimiter + env[pathKey]
  const options = { cwd: root, windowsHide: true, env }
  if (execFileSync(gcc, ['-dumpmachine'], options).toString().trim() !== 'x86_64-w64-mingw32') {
    throw Error('CC must target x86_64-w64-mingw32')
  }
  // Same output root as build.mjs, so a test never writes into the checkout.
  mkdirSync(out, { recursive: true })
  // A console subsystem would start a conhost even for a hidden, piped hook.
  execFileSync(
    gcc,
    [
      '-std=c11',
      '-Os',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-ffreestanding',
      '-fno-stack-protector',
      '-nostdlib',
      '-s',
      '-Wl,-e,start,--subsystem,windows,--no-insert-timestamp',
      '-o',
      join(out, 'relay.exe'),
      'native/relay.c',
      '-lkernel32',
    ],
    { ...options, stdio: 'inherit' },
  )
}
