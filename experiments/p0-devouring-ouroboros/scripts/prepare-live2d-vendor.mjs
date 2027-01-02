#!/usr/bin/env node
/**
 * Prepare browser bundles for the optional Live2D renderer.
 *
 * - PixiJS 6.5.10 (MIT) and pixi-live2d-display 0.4.0 (MIT) come from the
 *   experiment's devDependencies.
 * - live2dcubismcore.min.js is Live2D's proprietary Cubism Core. It is
 *   downloaded from the official CDN into an ignored local vendor directory and
 *   must not be committed or redistributed without checking Live2D's license.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = path.join(ROOT, 'src', 'host', 'renderer', 'vendor')
const CORE_URL = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js'

const copies = [
  [path.join(ROOT, 'node_modules', 'pixi.js', 'dist', 'browser', 'pixi.min.js'), 'pixi.min.js'],
  [path.join(ROOT, 'node_modules', 'pixi-live2d-display', 'dist', 'cubism4.min.js'), 'cubism4.min.js'],
]

fs.mkdirSync(VENDOR, { recursive: true })
for (const [source, target] of copies) {
  if (!fs.existsSync(source)) throw new Error(`missing ${source}; run pnpm install in the experiment directory first`)
  fs.copyFileSync(source, path.join(VENDOR, target))
  console.log('copied', target, fs.statSync(path.join(VENDOR, target)).size)
}

const coreTarget = path.join(VENDOR, 'live2dcubismcore.min.js')
if (!fs.existsSync(coreTarget) || process.argv.includes('--force-core')) {
  console.log('downloading Live2D Cubism Core from official CDN...')
  const response = await fetch(CORE_URL)
  if (!response.ok) throw new Error(`Cubism Core download failed: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  fs.writeFileSync(coreTarget, bytes)
  console.log('downloaded live2dcubismcore.min.js', bytes.length)
} else {
  console.log('kept existing live2dcubismcore.min.js', fs.statSync(coreTarget).size)
}
