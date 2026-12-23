// Bundles the app, and the code it shares with the main app (../src), into one file.
import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

export const options = {
  absWorkingDir: root,
  entryPoints: ['src/server.ts'],
  outfile: 'dist/server.cjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  // The shared files import these by name; they must come from this folder, not the main app's.
  alias: { '@': '../src', zod: './node_modules/zod' },
  // Optional native add-on of the database driver, not installed.
  external: ['pg-native'],
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await build(options)
  await writeFile(`${root}/dist/meta.json`, JSON.stringify(result.metafile))
}
