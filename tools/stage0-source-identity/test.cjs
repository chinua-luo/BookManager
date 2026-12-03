'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {spawnSync}=require('node:child_process'), {createSample}=require('./samples.cjs');
function cleanup(s) { fs.closeSync(s.oracle); assert.equal(path.dirname(fs.realpathSync(s.base)),fs.realpathSync(os.tmpdir())); assert.match(path.basename(s.base),/^bookmanager-source-identity-/); fs.rmSync(s.base,{recursive:true,force:true}); }
for(const kind of ['file','directory']) test(`${kind}: replacement and worker retain original opened object`,()=>{
 const s=createSample(kind);
 try {
  s.inject(); const replacement=fs.lstatSync(s.source); assert.notEqual(replacement.ino,s.initial.ino);
  assert.throws(()=>s.inject(),/already injected/);
  const w=spawnSync('/usr/bin/python3',[path.join(__dirname,'worker.py'),kind],{stdio:['ignore','pipe','pipe',s.oracle],encoding:'utf8'});
  assert.equal(w.status,0,w.stderr); const result=JSON.parse(w.stdout); assert.equal(result.marker,'original'); assert.equal(result.dev,s.initial.dev); assert.equal(result.ino,s.initial.ino);
 } finally {cleanup(s);}
});
test('invalid kind rejected before sample creation',()=>assert.throws(()=>createSample('../file'),/invalid kind/));
test('launcher rejects invalid mode or extra arguments before launching',()=>{
 const script=path.join(__dirname,'run.sh');
 for (const args of [['file','invalid'],['file','during-drag','extra']]) {
  const r=spawnSync('/bin/bash',[script,...args],{encoding:'utf8'}); assert.equal(r.status,2);
 }
});
test('changed sample is rejected before injection',()=>{
 const s=createSample('file'); try {fs.renameSync(s.source,path.join(s.base,'other')); fs.symlinkSync('other',s.source); assert.throws(()=>s.inject(),/sample changed/); assert.equal(fs.readFileSync(path.join(s.base,'other'),'utf8'),'original');} finally {cleanup(s);}
});
test('pre-existing held target is not overwritten',()=>{
 const s=createSample('file'); try {fs.writeFileSync(path.join(s.base,'original-held'),'sentinel'); assert.throws(()=>s.inject(),/held exists/); assert.equal(fs.readFileSync(path.join(s.base,'original-held'),'utf8'),'sentinel');} finally {cleanup(s);}
});
test('native receiver compiles and rejects malformed view handles',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bookmanager-identity-addon-test-'));
 try { const binary=path.join(dir,'addon.node'); const c=spawnSync('/usr/bin/clang',['-fobjc-arc','-Wall','-Wextra','-Wno-unused-parameter','-bundle','-undefined','dynamic_lookup','-I/usr/local/include/node','-framework','Cocoa',path.join(__dirname,'addon.m'),'-o',binary],{encoding:'utf8'}); assert.equal(c.status,0,c.stderr); const a=require(binary); assert.throws(()=>a.install(),/invalid native view/); assert.throws(()=>a.install(Buffer.alloc(1),'source',false,()=>{},()=>{},true),/invalid native view/); assert.throws(()=>a.install(Buffer.alloc(8),'/tmp/source',false,()=>{},()=>{},'during-drag'),/invalid arguments/); }
 finally {assert.match(path.basename(dir),/^bookmanager-identity-addon-test-/);fs.rmSync(dir,{recursive:true,force:true});}
});
