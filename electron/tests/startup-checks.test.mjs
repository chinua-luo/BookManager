import assert from 'node:assert/strict'
import test from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { checkFrontend, startupFailure } from '../startup-checks.mjs'
import { frontendSourceDigest, writeFrontendManifest } from '../frontend-freshness.mjs'
import { createMainLogger, copyLegacyMainLogs } from '../diagnostics.mjs'
import { notificationFromError } from '../user-errors.mjs'

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bookmanager-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'assets'), { recursive: true })
  await mkdir(path.join(root, 'vendor/djvu'), { recursive: true })
  await writeFile(path.join(root, 'index.html'), '<script type="module" src="/assets/main.js"></script><link href="/assets/main.css" rel="stylesheet">')
  for (const name of ['assets/main.js', 'assets/main.css', 'vendor/djvu/djvu.js', 'vendor/djvu/djvu_viewer.js']) await writeFile(path.join(root, name), 'fixture')
  return root
}

test('frontend preflight verifies the built entry and bundled preview dependencies', async t => {
  const root = await fixture(t)
  await checkFrontend(root)
  await rm(path.join(root, 'assets/main.js'))
  await assert.rejects(checkFrontend(root), error => notificationFromError(error).errorType === 'frontend_missing')
})

test('frontend preflight rejects missing DjVu assets and external or escaping entries', async t => {
  const root = await fixture(t)
  await rm(path.join(root, 'vendor/djvu/djvu.js'))
  await assert.rejects(checkFrontend(root), /BM_NOTICE/)
  for (const source of ['https://example.com/main.js', '../main.js']) {
    await writeFile(path.join(root, 'index.html'), `<script src="${source}"></script>`)
    await assert.rejects(checkFrontend(root), /BM_NOTICE/)
  }
})

test('freshness gate blocks missing, changed source and changed build before loading', async t => {
  const root = await fixture(t), project = await mkdtemp(path.join(os.tmpdir(), 'bookmanager-source-'))
  t.after(() => rm(project, {recursive:true,force:true}))
  await mkdir(path.join(project,'src')); await writeFile(path.join(project,'src/main.js'),'source')
  await writeFile(path.join(project,'main.mjs'),'main'); await writeFile(path.join(project,'package.json'),'{}'); await writeFile(path.join(project,'pnpm-lock.yaml'),'lock'); await writeFile(path.join(project,'pnpm-workspace.yaml'),'workspace')
  const stale = error => notificationFromError(error).errorType === 'frontend_stale' && /npm --prefix electron run build/.test(notificationFromError(error).msg)
  await assert.rejects(checkFrontend(root,project), stale)
  writeFrontendManifest(project,root,frontendSourceDigest(project)); await checkFrontend(root,project)
  await writeFile(path.join(project,'src/main.js'),'changed'); await assert.rejects(checkFrontend(root,project),stale)
  writeFrontendManifest(project,root,frontendSourceDigest(project)); await checkFrontend(root,project)
  await writeFile(path.join(root,'assets/main.js'),'modified'); await assert.rejects(checkFrontend(root,project),stale)
  writeFrontendManifest(project,root,frontendSourceDigest(project)); await checkFrontend(root,project)
  await writeFile(path.join(root,'bookmanager-build.json'),'broken'); await assert.rejects(checkFrontend(root,project),stale)
})

test('build rejects source changes during build and does not certify stale output', async t => {
  const root=await fixture(t), project=await mkdtemp(path.join(os.tmpdir(),'bookmanager-source-'))
  t.after(()=>rm(project,{recursive:true,force:true}))
  await mkdir(path.join(project,'src')); await writeFile(path.join(project,'src/main.js'),'one')
  await writeFile(path.join(project,'package.json'),'{}'); await writeFile(path.join(project,'pnpm-lock.yaml'),'lock'); await writeFile(path.join(project,'pnpm-workspace.yaml'),'workspace')
  const before=frontendSourceDigest(project); await writeFile(path.join(project,'src/main.js'),'two')
  assert.throws(()=>writeFrontendManifest(project,root,before),/sources changed/)
  await assert.rejects(checkFrontend(root,project),error=>notificationFromError(error).errorType==='frontend_stale')
})

test('workspace and bounded installed metadata invalidate a stable manifest', async t => {
  const output=await fixture(t), project=await mkdtemp(path.join(os.tmpdir(),'bm-dependencies-'))
  t.after(()=>rm(project,{recursive:true,force:true}))
  const write=(name,text)=>writeFile(path.join(project,name),text)
  await mkdir(path.join(project,'src')); await write('src/main.js','source')
  await write('package.json',JSON.stringify({dependencies:{example:'1.0.0'}})); await write('pnpm-lock.yaml','lock'); await write('pnpm-workspace.yaml','workspace')
  await mkdir(path.join(project,'node_modules/.pnpm/example@1/node_modules/example'),{recursive:true})
  await write('node_modules/.pnpm/example@1/node_modules/example/package.json','{"version":"1"}')
  await symlink('.pnpm/example@1/node_modules/example',path.join(project,'node_modules/example'))
  await write('node_modules/.modules.yaml','metadata'); await write('node_modules/.pnpm/lock.yaml','installed')
  const stamp=()=>writeFrontendManifest(project,output,frontendSourceDigest(project))
  const stale=err=>notificationFromError(err).errorType==='frontend_stale'
  stamp(); const initial=await readFile(path.join(output,'bookmanager-build.json'),'utf8'); stamp()
  assert.equal(await readFile(path.join(output,'bookmanager-build.json'),'utf8'),initial); await checkFrontend(output,project)
  for (const [file,value] of [['pnpm-workspace.yaml','changed'],['node_modules/.modules.yaml','updated'],['node_modules/.pnpm/lock.yaml','updated'],['node_modules/.pnpm/example@1/node_modules/example/package.json','{"version":"2"}']]) {
    await write(file,value); await assert.rejects(checkFrontend(output,project),stale); stamp(); await checkFrontend(output,project)
  }
  await rm(path.join(project,'node_modules/example')); await assert.rejects(checkFrontend(output,project),stale)
})

test('dependency symlink outside installed tree fails closed', async t => {
  const output=await fixture(t), project=await mkdtemp(path.join(os.tmpdir(),'bm-dependencies-')), external=await mkdtemp(path.join(os.tmpdir(),'bm-external-'))
  t.after(()=>Promise.all([rm(project,{recursive:true,force:true}),rm(external,{recursive:true,force:true})]))
  await mkdir(path.join(project,'src')); await mkdir(path.join(project,'node_modules'))
  for (const [file,data] of [['src/main.js','source'],['package.json',JSON.stringify({dependencies:{example:'1'}})],['pnpm-lock.yaml','lock'],['pnpm-workspace.yaml','workspace']]) await writeFile(path.join(project,file),data)
  await writeFile(path.join(external,'package.json'),'{}'); await symlink(external,path.join(project,'node_modules/example'))
  assert.throws(()=>frontendSourceDigest(project),/outside node_modules/)
  await assert.rejects(checkFrontend(output,project),err=>notificationFromError(err).errorType==='frontend_stale')
})

test('production freshness gate stops before backend and reaches native fatal dialog', async () => {
  const main = await readFile(new URL('../main.mjs',import.meta.url),'utf8')
  const ready = main.slice(main.indexOf('if (primaryInstance) app.whenReady()'))
  assert.ok(ready.indexOf("await checkFrontend(staticDir, path.join(projectDir, 'electron'))") < ready.indexOf('await startBridge()'))
  assert.ok(ready.includes("reportFatal('startup', startup.title, startup.msg)")); assert.ok(ready.includes('app.quit()'))
  assert.ok(main.includes('dialog.showErrorBox(title, msg)'))
})

test('production startup invokes native error reporter and never starts bridge for stale build', async t => {
  const main = await readFile(new URL('../main.mjs',import.meta.url),'utf8')
  const begin = main.indexOf('app.whenReady().then(async () => {', main.indexOf('if (primaryInstance)'))
  const end = main.indexOf("\n\napp.on('window-all-closed'",begin)
  const execution = main.slice(begin,end); const reports=[]; let quit=0, bridge=0
  const app={whenReady:()=>Promise.resolve(),setName(){},getPath:()=>'/unused',quit(){quit++}}
  const process={env:{},on(){},platform:'darwin'}
  const run=new Function('app','path','process','console','createMainLogger','ensureInstanceIdentity','checkFrontend','reportFatal','notificationFromError','startupFailure','startBridge','staticDir','projectDir','token', 'return '+execution)
  const root=await fixture(t)
  await run(app,path,process,{error() {}},()=>()=>{},async()=>{},checkFrontend,(_id,title,msg)=>reports.push({title,msg}),notificationFromError,startupFailure,async()=>{bridge++},root,'/missing-project','token')
  assert.equal(bridge,0); assert.equal(quit,1); assert.equal(reports.length,1); assert.match(reports[0].title,/界面需要重新构建/); assert.match(reports[0].msg,/npm --prefix electron run build/)
})

test('fatal startup reasons have specific safe system messages', () => {
  for (const type of ['dependency_missing', 'python_missing', 'data_permission', 'data_corrupt', 'disk_full', 'frontend_missing', 'instance_identity_invalid', 'instance_identity_unavailable', 'instance_identity_timeout']) {
    const notice = notificationFromError(startupFailure(type))
    assert.equal(notice.level, 'fatal'); assert.equal(notice.errorType, type)
    assert.doesNotMatch(notice.msg, /Traceback|ENOENT|EACCES/)
  }
  assert.equal(notificationFromError(startupFailure('Traceback secret')).errorType, 'startup_failed')
})

test('instance identity failures explain the problem without leaking internals', () => {
  const expectations = {
    instance_identity_invalid: /安装实例标识.*损坏/,
    instance_identity_unavailable: /无法读取或创建安装实例标识/,
    instance_identity_timeout: /初始化安装实例标识超时/
  }
  for (const [type, message] of Object.entries(expectations)) {
    const notice = notificationFromError(startupFailure(type))
    assert.equal(notice.level, 'fatal')
    assert.equal(notice.errorType, type)
    assert.match(notice.title, /安装身份/)
    assert.match(notice.msg, message)
    for (const value of [notice.title, notice.msg]) {
      assert.doesNotMatch(value, /\.instance-id|BookManagerData|EACCES|EPERM|ENOENT|Traceback|Error:|\/Users\/|[A-Za-z]:\\/)
    }
  }
})

test('main process diagnostics persist Error stacks and redact tokens', async t => {
  const root = await fixture(t)
  const log = createMainLogger(root, { token: 'bridge-secret' })
  log('Request failed:', new Error('bridge-secret Bearer bearer-secret https://example.com/?token=url-secret'))
  const [name] = await readdir(path.join(root, 'logs'))
  const record = JSON.parse(await readFile(path.join(root, 'logs', name), 'utf8'))
  assert.match(record.detail, /Error:|at /)
  assert.doesNotMatch(record.detail, /bridge-secret|bearer-secret|url-secret/)
})

test('diagnostics follow the current library and retain old logs without overwrite', async t => {
  const root = await fixture(t), legacy = path.join(root, 'legacy'), first = path.join(root, 'first'), second = path.join(root, 'second')
  await mkdir(path.join(legacy, 'logs'), { recursive: true })
  await writeFile(path.join(legacy, 'logs', 'electron-2026-01-01.jsonl'), 'legacy\n')
  await mkdir(path.join(first, 'logs'), { recursive: true })
  await writeFile(path.join(first, 'logs', 'electron-2026-01-01.jsonl'), 'existing\n')
  copyLegacyMainLogs(legacy, first); copyLegacyMainLogs(legacy, first)
  const imported = (await readdir(path.join(first, 'logs'))).filter(name => name.includes('.migrated-'))
  assert.equal(imported.length, 1)
  assert.equal(await readFile(path.join(first, 'logs', imported[0]), 'utf8'), 'legacy\n')
  assert.equal(await readFile(path.join(first, 'logs', 'electron-2026-01-01.jsonl'), 'utf8'), 'existing\n')
  let current = first; const log = createMainLogger(() => current)
  log('first'); current = second; log('second')
  assert.ok((await readdir(path.join(first, 'logs'))).some(name => name.startsWith('electron-')))
  assert.ok((await readdir(path.join(second, 'logs'))).some(name => name.startsWith('electron-')))
})

test('library migration changes the main log destination', async () => {
  const main = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
  const source = main.slice(main.indexOf('async function postJson('), main.indexOf('async function logOperation('))
  const create = new Function('path', 'bridgeFetch', 'responseJson', "let mainLogHome = '/old'; " + source + '; return { postJson, home: () => mainLogHome }')
  let result = { dataHome: '/new' }
  const h = create(path, async () => ({}), async () => result)
  await h.postJson('/api/settings/data/migrate', {}); assert.equal(h.home(), '/new')
  result = { dataHome: 'relative' }; await h.postJson('/api/settings/data/migrate', {}); assert.equal(h.home(), '/new')
})

test('main process logging failure falls back once without recursion or throwing', async t => {
  const root = await fixture(t); const file = path.join(root, 'file')
  await writeFile(file, 'not a directory')
  const messages = []
  const log = createMainLogger(file, { fallback: value => messages.push(value) })
  assert.doesNotThrow(() => log(new Error('original failure')))
  assert.equal(messages.length, 1)
  assert.match(messages[0], /original failure/)
})
