import { defineConfig } from 'vite'
import { fileViewerRenderers } from '@file-viewer/vite-plugin'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { frontendSourceDigest, writeFrontendManifest } from './frontend-freshness.mjs'

const electronDir = path.dirname(fileURLToPath(import.meta.url))
function freshnessManifest() {
  let config, source, written = false
  return {
    name: 'bookmanager-build-freshness', apply: 'build',
    configResolved(value) { config = value },
    buildStart() { written = false; source = frontendSourceDigest(electronDir) },
    writeBundle() { written = true },
    closeBundle: { order: 'post', sequential: true, handler() {
      if (written) writeFrontendManifest(electronDir, path.resolve(config.root, config.build.outDir), source)
    } }
  }
}

export default defineConfig({
  root: 'src',
  base: './',
  plugins: [fileViewerRenderers({
    formats: ['pdf', 'docx', 'xlsx', 'pptx', 'epub', 'image', 'text'],
    autoPresets: false,
    inject: false,
    copyAssets: true
  }), freshnessManifest()],
  build: {
    outDir: '../dist',
    emptyOutDir: true
  }
})
