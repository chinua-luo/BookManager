import assert from 'node:assert/strict'
import test from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises'
import { checkFrontend, startupFailure } from '../startup-checks.mjs'
import { frontendSourceDigest, writeFrontendManifest } from '../frontend-freshness.mjs'
import { createMainLogger } from '../diagnostics.mjs'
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
  await writeFile(path.join(project,'main.mjs'),'main'); await writeFile(path.join(project,'package.json'),'{}'); await writeFile(path.join(project,'pnpm-lock.yaml'),'lock')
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
  await writeFile(path.join(project,'package.json'),'{}'); await writeFile(path.join(project,'pnpm-lock.yaml'),'lock')
  const before=frontendSourceDigest(project); await writeFile(path.join(project,'src/main.js'),'two')
  assert.throws(()=>writeFrontendManifest(project,root,before),/sources changed/)
  await assert.rejects(checkFrontend(root,project),error=>notificationFromError(error).errorType==='frontend_stale')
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

test('main process logging failure falls back once without recursion or throwing', async t => {
  const root = await fixture(t); const file = path.join(root, 'file')
  await writeFile(file, 'not a directory')
  const messages = []
  const log = createMainLogger(file, { fallback: value => messages.push(value) })
  assert.doesNotThrow(() => log(new Error('original failure')))
  assert.equal(messages.length, 1)
  assert.match(messages[0], /original failure/)
})
