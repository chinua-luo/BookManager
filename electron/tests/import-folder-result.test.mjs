import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importErrorLines } from '../import-details.mjs'

const source = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
const section = source.slice(source.indexOf('async function importFolder()'), source.indexOf('async function renameItem('))
function harness(result) {
  const dialogs = [], notices = [], messages = []; let finishRefresh
  const refreshPending = new Promise(resolve => { finishRefresh = resolve })
  const make = (tag, text = '') => ({ tag, textContent: text, children: [], append(...nodes) { this.children.push(...nodes) }, setAttribute() {} })
  const document = { createElement: tag => make(tag) }
  const modal = (title, body, opts) => { dialogs.push({title, body, opts}); return { close() {} } }
  const api = { preflightSelect: async () => ({ path: '/private/source', legacy: true }), post: async () => result, get: async () => ({}) }
  const factory = new Function('document', 'window', 'crypto', 'selectedFolderId', 'promptValue', 'element', 'modal', 'message', 'notice', 'refresh', 'importErrorLines', 'importSummary', 'notificationFromError', 'setInterval', 'clearInterval', 'PROGRESS_POLL_INTERVAL_MS', section + '; return importFolder')
  const run = factory(document, {bookManager: api}, {randomUUID:()=> 'job'}, 4, async()=>'', (tag, cls, text)=>make(tag,text), modal, x=>messages.push(x), x=>notices.push(x), ()=>refreshPending, importErrorLines, ()=>null, ()=>({}), ()=>1, ()=>{}, 100)
  return { run, dialogs, notices, messages, finishRefresh }
}
test('normal folder displays every safe error before refresh completes', async () => {
  const h = harness({folderId:null,fileCount:0,errors:[{components:['valid.xyz'],reason:'unsupported_format'},{components:['/secret/path'],reason:'read_error'}]})
  const done = h.run(); await new Promise(resolve=>setImmediate(resolve))
  const dialog = h.dialogs.find(x=>x.title==='文件夹导入结果'); assert.ok(dialog)
  const lines = dialog.body.children[1].children.map(x=>x.textContent)
  assert.deepEqual(lines,['valid.xyz：不支持的文件格式','项目 2：无法读取']); assert.doesNotMatch(JSON.stringify(lines), /secret/)
  h.finishRefresh(); await done
})
test('normal folder true empty warns without success message', async () => {
  const h=harness({folderId:null,fileCount:0,errors:[],skippedEmpty:true}); const done=h.run(); await new Promise(resolve=>setImmediate(resolve))
  assert.equal(h.notices[0].errorType,'empty_folder'); assert.equal(h.messages.some(x=>x.includes('已添加文件夹')),false)
  h.finishRefresh(); await done
})
