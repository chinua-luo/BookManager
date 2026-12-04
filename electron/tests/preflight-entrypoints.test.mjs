import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const src = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
const part = (a,b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)))
const file = part('async function importFile() {', 'async function importFolder() {')
const folder = part('async function importFolder() {', 'async function renameItem(')
const drop = part('async function importDropped(drop) {', 'window.bookManager.onDropImport(drop =>')

function harness({ preview = [{ entries: [{reason:null}] }], pending = null, legacy = false, empty = false } = {}) {
  const events = []
  const api = {
    preflightSelect: async kind => { events.push('select:' + kind); return {path:'/private/example', jobId:'job', legacy} },
    preflightDrop: async () => { events.push('select:drop'); return {jobId:'job', legacy, empty} },
    dropRelease: async () => { events.push('release') }
  }
  const confirm = async (_job, names, ignored) => { events.push('preview:' + names.length + ':' + (ignored?.length || 0)); return preview }
  const name = async (...args) => { events.push('name:' + args[2]); return null }
  const factory = new Function('window','confirmPreflight','nameDialog','promptValue','showIgnoredSources','ask','notice','error',
    'const libraryId="lib", selectedFolderId=2, tree=[], createDropFileController=()=>({}); let importController={pending: PENDING}; ' + file + folder + drop + '; return {importFile,importFolder,importDropped}')
  // PENDING is supplied as a lexical constant rather than global state.
  const factory2 = new Function('PENDING', 'return (' + factory.toString() + ')')
  const app = factory2(pending)({bookManager: api}, confirm, name, async () => { events.push('tags'); return null },
    async ignored => { events.push('ignored:' + ignored.length) }, async () => {}, () => { events.push('notice') }, () => {})
  return {app,events}
}

test('file and folder preflight precede forms; pending receipt bypasses preflight', async () => {
  const f=harness(); await f.app.importFile(); assert.deepEqual(f.events,['select:file','preview:1:0','name:/private/example'])
  const d=harness(); await d.app.importFolder(); assert.deepEqual(d.events,['select:folder','preview:1:0','tags'])
  const p=harness({pending:{payload:{path:'/old/pending'}}}); await p.app.importFile(); assert.deepEqual(p.events,['name:/old/pending'])
})
test('cancelled preview does not open forms or execute import', async () => {
  for (const method of ['importFile','importFolder']) { const h=harness({preview:null}); await h.app[method](); assert.equal(h.events.some(x => x === 'tags' || x.startsWith('name:')),false) }
  const h=harness({preview:null}); await h.app.importDropped({batchId:'b',folderId:2,items:[{itemId:'a',kind:'file',displayName:'a.txt'}],ignored:[]}); assert.deepEqual(h.events,['select:drop','preview:1:0','release'])
})
test('mixed drop previews all, filters rejected sources, and preserves ignored notices', async () => {
  const h=harness({preview:[{entries:[{reason:null}]},{entries:[{reason:'invalid_document'}]}]})
  await h.app.importDropped({batchId:'b',folderId:2,items:[{itemId:'a',kind:'file',displayName:'ok.txt',sourceIndex:0},{itemId:'b',kind:'file',displayName:'bad.pdf',sourceIndex:1}],ignored:[{sourceIndex:2,reason:'invalid'}]})
  assert.deepEqual(h.events,['select:drop','preview:2:1','ignored:2','name:ok.txt','release'])
})
test('empty non-Windows drop reports reasons without a confirmation form', async () => {
  const h=harness({empty:true}); await h.app.importDropped({batchId:'b',items:[],ignored:[{reason:'invalid',sourceIndex:0}]})
  assert.deepEqual(h.events,['select:drop','release','ignored:1','notice'])
})
test('Windows legacy selection follows previous flow without presenting preflight', async () => {
  const h=harness({legacy:true}); await h.app.importFolder(); assert.deepEqual(h.events,['select:folder','tags'])
})
