import test from 'node:test'
import assert from 'node:assert/strict'
import { createDropImports } from '../drop-import.mjs'

const tree = { libraryId:'lib', folders:[{id:1, children:[]}] }
const info = {isFile:()=>true, isDirectory:()=>false, isSymbolicLink:()=>false}
test('lost response remains unknown and is not automatically retried', async () => {
  let posted, posts = 0, receipt = {state:'pending'}
  const api = createDropImports({stat:async()=>info, newId:(()=>{let n=0;return()=>String(++n)})(),
    post:async (_path, body) => {posts++; posted=body; throw new Error('lost response')},
    read:async p => p === '/api/tree' ? tree : receipt })
  const batch = await api.register([{path:'/private/test.txt',kind:'file'}])
  assert.equal(JSON.stringify(batch).includes('/private/'),false)
  const input={libraryId:'lib',folderIds:[1],tags:[],nameParts:{}}
  const result = await api.execute(batch.batchId,batch.items[0].itemId,input)
  assert.equal(result.state,'unknown'); assert.ok(posted.requestId)
  await assert.rejects(api.execute(batch.batchId,batch.items[0].itemId,input)); assert.equal(posts,1)
  receipt = {state:'success',result:{stats:{created:1},entries:[]}}
  assert.equal((await api.status(batch.batchId,batch.items[0].itemId)).state,'success')
})
test('mixed input preserves ordering and ignores text without exposing paths', async () => {
  const api = createDropImports({stat:async p=>p.endsWith('dir') ? {isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false} : info, read:async()=>tree,post:async()=>({})})
  const batch = await api.register([{kind:'file',path:'/private/one.txt'},{kind:'text',path:''},{kind:'file',path:'/private/dir'},{kind:'file',path:''}])
  assert.deepEqual(batch.items.map(x=>[x.kind,x.sourceIndex]),[['file',0],['folder',2]])
  assert.deepEqual(batch.ignored.map(x=>[x.reason,x.sourceIndex]),[['invalid',1],['no_path',3]])
  assert.equal(JSON.stringify(batch).includes('/private/'),false)
})
test('wrong library never reaches business post', async () => {
  let posts=0
  const api=createDropImports({stat:async()=>info,read:async()=>tree,post:async()=>{posts++;return {}}})
  const batch=await api.register([{kind:'file',path:'/private/one.txt'}])
  await assert.rejects(api.execute(batch.batchId,batch.items[0].itemId,{libraryId:'other',folderIds:[1],tags:[]}))
  assert.equal(posts,0)
})
test('directory partial retains all safe per-file reasons', async () => {
  const errors = [{components:['子目录','good.bad'],reason:'unsupported_format'},{components:['/private/path'],reason:'read_error'},{components:['secret'],reason:'/private/exception'}]
  const api=createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),read:async()=>tree,post:async()=>({errors,skippedEmpty:true})})
  const batch=await api.register([{path:'/private/dir',kind:'file'}])
  const result=await api.execute(batch.batchId,batch.items[0].itemId,{libraryId:'lib',folderIds:[1],tags:[]})
  assert.equal(result.state,'partial'); assert.equal(result.errors.length,3); assert.deepEqual(result.errors[0],errors[0]); assert.equal(result.errors[1].components[0],'项目 2'); assert.equal(result.errors[2].reason,'import_failed'); assert.doesNotMatch(JSON.stringify(result),/\/private/)
})
test('folder partial is preserved and never routes to file import', async () => {
  let route, body
  const api = createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),
    read:async()=>tree, post:async(p,b)=>{route=p;body=b;return {errors:['skipped']} }})
  const batch=await api.register([{path:'/private/dir',kind:'file'}])
  assert.equal((await api.execute(batch.batchId,batch.items[0].itemId,{libraryId:'lib',folderIds:[1],tags:[]})).state,'partial')
  assert.equal(route,'/api/import/folder');assert.equal(body.path,'/private/dir')
})

test('posted directory cancellation is partial; unstarted work is skipped', async () => {
  let cancelImport, started
  const gate=new Promise(resolve=>{started=resolve})
  const api=createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),read:async()=>tree,
    post:async p=>{ if(p.includes('/cancel/')) {cancelImport();return {cancelRequested:true}};return new Promise((resolve,reject)=>{cancelImport=()=>reject(Object.assign(new Error('cancelled'),{code:'import_cancelled'}));started()}) }})
  const batch=await api.register([{path:'/tmp/first',kind:'file'},{path:'/tmp/second',kind:'file'}])
  const input={libraryId:'lib',folderIds:[1],tags:[]}
  const running=api.execute(batch.batchId,batch.items[0].itemId,input)
  await gate;await api.cancel(batch.batchId)
  assert.deepEqual(await running, {state:'partial'})
  assert.deepEqual(await api.execute(batch.batchId,batch.items[1].itemId,input), {state:'skipped'})
})
test('target rejection after posting permits a corrected target',async()=>{
  let calls=0
  const api=createDropImports({stat:async()=>info,read:async()=>tree,post:async()=>{if(++calls===1)throw Object.assign(new Error('missing'),{code:'target_missing'});return {stats:{created:1},entries:[]}}})
  const batch=await api.register([{path:'/tmp/file',kind:'file'}]),input={libraryId:'lib',folderIds:[1],tags:[],nameParts:{}}
  await assert.rejects(api.execute(batch.batchId,batch.items[0].itemId,input))
  assert.equal((await api.execute(batch.batchId,batch.items[0].itemId,input)).state,'success')
})

test('empty folder result is skipped rather than reported successful', async () => {
  const api=createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),read:async()=>tree,post:async()=>({skippedEmpty:true,errors:[]})})
  const batch=await api.register([{path:'/tmp/empty',kind:'file'}])
  assert.deepEqual(await api.execute(batch.batchId,batch.items[0].itemId,{libraryId:'lib',folderIds:[1],tags:[]}), {state:'skipped',reason:'empty_folder'})
})

test('only explicit true skippedEmpty yields empty folder reason', async () => {
  for (const skippedEmpty of [false, null, 'true', undefined]) {
    const api=createDropImports({stat:async()=>({isFile:()=>false,isDirectory:()=>true,isSymbolicLink:()=>false}),read:async()=>tree,post:async()=>({skippedEmpty,errors:[]})})
    const batch=await api.register([{path:'/tmp/dir',kind:'file'}])
    assert.deepEqual(await api.execute(batch.batchId,batch.items[0].itemId,{libraryId:'lib',folderIds:[1],tags:[]}), {state:'success'})
  }
})
