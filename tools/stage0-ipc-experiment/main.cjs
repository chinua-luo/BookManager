'use strict'
const { app, BrowserWindow, ipcMain } = require('electron')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createPolicy } = require('./policy.cjs')
const policy = createPolicy(), generations = new Map(), wins = []
const page = path.join(__dirname, 'page.html')
function makeWindow() {
 const win = new BrowserWindow({show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:true}})
 wins.push(win); generations.set(win.webContents.id, 0)
 win.webContents.on('did-start-navigation', (_event, _url, isSameDocument, isMainFrame) => {
  if (isMainFrame && !isSameDocument) generations.set(win.webContents.id, generations.get(win.webContents.id) + 1)
 })
 return win
}
ipcMain.handle('experiment:request', (event, token) => policy.request(token, event.sender.id, event.senderFrame, generations.get(event.sender.id), event.sender.mainFrame))
function issue(win) {
 const token = randomUUID(); policy.issue(token, win.webContents.id, win.webContents.mainFrame, generations.get(win.webContents.id)); return token
}
async function invoke(win, token) { return win.webContents.executeJavaScript('window.probe.request(' + JSON.stringify(token) + ')') }
async function deny(label, action) {
 const before = policy.reads; assert.deepEqual(await action(), {ok:false}, label)
 assert.equal(policy.reads, before, label + ': trusted read before denial')
 console.log('PASS ' + label + ': denied; trusted reads unchanged (' + before + ')')
}
async function run() {
 const a = makeWindow(), b = makeWindow(); await Promise.all([a.loadFile(page), b.loadFile(page)])
 assert.equal(await a.webContents.executeJavaScript('window.probe.sandboxed'), true, 'main renderer sandbox')
 const token = issue(a)
 await deny('forgery', () => invoke(a, 'forged-token'))
 await deny('other window', () => invoke(b, token))
 const before = policy.reads
 const child = await a.webContents.executeJavaScript('window.childProbe(' + JSON.stringify(token) + ')')
 assert.equal(child.sandboxed, true, 'child renderer sandbox'); assert.deepEqual(child.result, {ok:false}, 'subframe')
 assert.equal(policy.reads, before, 'subframe: trusted read before denial'); console.log('PASS subframe: denied; trusted reads unchanged (' + before + ')')
 assert.deepEqual(await invoke(a, token), {ok:true,value:'synthetic-source'}); assert.equal(policy.reads, before + 1)
 console.log('PASS legitimate main-frame request: exactly one synthetic read')
 await deny('replay', () => invoke(a, token))
 const stale = issue(a), previous = generations.get(a.webContents.id)
 await a.loadFile(page, {query:{navigated:'1'}})
 assert.ok(generations.get(a.webContents.id) > previous, 'main-frame navigation generation increment')
 await deny('navigation generation', () => invoke(a, stale))
 const fresh = issue(a); assert.deepEqual(await invoke(a, fresh), {ok:true,value:'synthetic-source'}); assert.equal(policy.reads, before + 2)
 console.log('PASS post-navigation fresh capability; total synthetic reads 2')
}
app.whenReady().then(run).then(() => { console.log('EXPERIMENT PASS (isolated only)'); app.exit(0) }).catch(error => { console.error(error); app.exit(1) })
setTimeout(() => { console.error('Experiment timed out'); app.exit(1) }, 30000).unref()
