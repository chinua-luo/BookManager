import test from 'node:test'
import assert from 'node:assert/strict'
import { createDropFileController } from '../src/drop-file-controller.js'
import { notificationFromError } from '../user-errors.mjs'
const payload={folderIds:[2],tags:[],nameParts:{},note:''}
test('unsupported format is a fixed safe reason', async () => {
  const c=createDropFileController({dropExecute:async()=>({state:'failed',reason:'unsupported_format',path:'/secret'})},'lib','batch','item')
  await assert.rejects(c.run(payload),e=>{ const n=notificationFromError(e); return n.errorType==='unsupported_format' && !n.msg.includes('/secret') })
})
for (const reason of ['target_missing','library_changed']) {
  test('blocked '+reason+' unlocks and allows a fresh attempt', async () => {
    let calls=0
    const api={dropExecute:async()=>++calls===1?{state:'blocked',reason}:{state:'success'},dropStatus:async()=>{throw Error('unexpected query')}}
    const c=createDropFileController(api,'lib','batch','item')
    await assert.rejects(c.run(payload),error=>notificationFromError(error).errorType===reason)
    assert.equal(c.pending,null)
    assert.equal((await c.run({...payload,folderIds:[1]})).state,'success')
    assert.equal(calls,2)
  })
}
test('unknown keeps pending and queries original instead of reexecuting',async()=>{
  let posts=0,queries=0
  const c=createDropFileController({dropExecute:async()=>{posts++;return {state:'unknown'}},dropStatus:async()=>{queries++;return {state:'unknown'}}},'lib','batch','item')
  await assert.rejects(c.run(payload));await assert.rejects(c.run(payload));assert.ok(c.pending);assert.equal(posts,1);assert.equal(queries,1)
})
