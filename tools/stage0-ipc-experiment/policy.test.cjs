'use strict'
const test = require('node:test'), assert = require('node:assert/strict')
const { createPolicy } = require('./policy.cjs')
test('identity, frame, generation, forgery and replay fail before read', () => {
 const p = createPolicy(), frame = {}, child = {}, other = {}
 p.issue('t', 1, frame, 7)
 for (const args of [['fake',1,frame,7,frame],['t',2,frame,7,frame],['t',1,child,7,frame],['t',1,frame,8,frame],['t',1,other,7,other]]) {
  assert.deepEqual(p.request(...args), {ok:false}); assert.equal(p.reads, 0)
 }
 assert.deepEqual(p.request('t',1,frame,7,frame), {ok:true,value:'synthetic-source'})
 assert.deepEqual(p.request('t',1,frame,7,frame), {ok:false}); assert.equal(p.reads, 1)
})
