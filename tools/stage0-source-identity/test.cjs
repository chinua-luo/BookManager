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
test('pre-entry timer injects once and early entry cancels it', async()=>{
 const vm=require('node:vm'), code=fs.readFileSync(path.join(__dirname,'main.cjs'),'utf8');
 for (const early of [false,true]) {
  const s=createSample('file'); let timer, cancelled=false, marked=0, handler, logs=[];
  const addon={install(...args){handler=args[4]; assert.equal(args[5],false);assert.equal(args[6],true);},markPreinjected(){marked++;}};
  class Window {async loadURL(){} getNativeWindowHandle(){return Buffer.alloc(8)} isDestroyed(){return false}}
  const electron={app:{setPath(){},whenReady(){return Promise.resolve()},on(){},exit(){}},BrowserWindow:Window};
  const requireMock=(id)=>id==='electron'?electron:id==='./addon.node'?addon:id==='./samples.cjs'?{createSample:()=>s}:require(id);
  const processMock={env:{BOOKMANAGER_PROBE_KIND:'file',BOOKMANAGER_PROBE_MODE:'before-enter'},hrtime:process.hrtime};
  const context={require:requireMock,process:processMock,console:{log:s=>logs.push(JSON.parse(s))},__dirname, setTimeout:(fn,ms)=>{assert.equal(ms,60000);timer=fn;return 1},clearTimeout:()=>{cancelled=true}};
  try {vm.runInNewContext(code,context); await new Promise(resolve=>setImmediate(resolve)); assert.equal(typeof timer,'function');
   if(early) handler(-1,'entered-too-early',false,false); if(!cancelled) timer();
   assert.equal(marked,early?0:1); assert.equal(logs.some(x=>x.event==='pre-entry-injection-completed'),!early);
   assert.equal(fs.existsSync(path.join(s.base,'original-held')),!early);
  } finally {cleanup(s);}
 }
});
test('native receiver compiles and rejects malformed view handles',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bookmanager-identity-addon-test-'));
 try { const binary=path.join(dir,'addon.node'); const c=spawnSync('/usr/bin/clang',['-fobjc-arc','-Wall','-Wextra','-Wno-unused-parameter','-bundle','-undefined','dynamic_lookup','-I/usr/local/include/node','-framework','Cocoa',path.join(__dirname,'addon.m'),'-o',binary],{encoding:'utf8'}); assert.equal(c.status,0,c.stderr); const a=require(binary); assert.throws(()=>a.install(),/invalid native view/); assert.throws(()=>a.install(Buffer.alloc(1),'source',false,()=>{},()=>{},true,false),/invalid native view/); assert.throws(()=>a.install(Buffer.alloc(8),'/tmp/source',false,()=>{},()=>{},'during-drag',false),/invalid arguments/); assert.throws(()=>a.install(Buffer.alloc(8),'/tmp/source',false,()=>{},()=>{},true,true),/invalid arguments/); assert.throws(()=>a.markPreinjected(),/cannot mark pre-injection/); }
 finally {assert.match(path.basename(dir),/^bookmanager-identity-addon-test-/);fs.rmSync(dir,{recursive:true,force:true});}
});
