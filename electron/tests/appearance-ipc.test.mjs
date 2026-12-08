import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const main = readFileSync(new URL('../main.mjs', import.meta.url), 'utf8')
const preload = readFileSync(new URL('../preload.cjs', import.meta.url), 'utf8')
test('appearance IPC is restricted to the trusted main frame and exposes no paths', () => {
  assert.ok(main.includes('isTrustedSender(event, mainWindow, bridgeUrl)'))
  for (const channel of ['load', 'save', 'list', 'bytes', 'remove', 'preview', 'apply-failure', 'system-fonts', 'system-font-labels', 'resolve-system-font', 'import']) {
    const index = main.indexOf("ipcMain.handle('appearance:" + channel + "'")
    assert.notEqual(index, -1, channel)
    const next = main.indexOf('ipcMain.handle(', index + 15)
    const section = main.slice(index, next < 0 ? main.length : next)
    assert.ok(section.includes('trustedAppearance(event)'), channel)
  }
  assert.ok(main.includes('revision !== navigationGeneration'))
  assert.ok(preload.includes("appearanceImport: () => ipcRenderer.invoke('appearance:import')"))
  assert.ok(preload.includes("appearanceBytes: id => ipcRenderer.invoke('appearance:bytes', id)"))
})
