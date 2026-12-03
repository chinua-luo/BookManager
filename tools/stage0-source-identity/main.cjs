'use strict';
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs'), path = require('node:path');
const {spawnSync} = require('node:child_process');
const {createSample} = require('./samples.cjs');
const addon = require('./addon.node');
const kind = process.env.BOOKMANAGER_PROBE_KIND;
const mode = process.env.BOOKMANAGER_PROBE_MODE;
if (!['before-open','during-drag','before-enter'].includes(mode)) throw Error('invalid mode');
const sample = createSample(kind);
app.setPath('userData', path.join(sample.base, 'userData'));
function log(event, data={}) { console.log(JSON.stringify({event, monotonic_ns:process.hrtime.bigint().toString(), ...data})); }
function equal(a,b) {return a.dev === b.dev && a.ino === b.ino;}
let win, timer, enteredTooEarly=false;
app.whenReady().then(async () => {
  win = new BrowserWindow({width:680,height:300,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await win.loadURL('data:text/html,<title>Isolated identity probe</title>');
  addon.install(win.getNativeWindowHandle(), sample.source, kind === 'directory', () => {
    log(mode === 'during-drag' ? 'drag-entered-before-injection' : 'reference-received-before-injection', {kind,mode});
    sample.inject();
    const replacement=fs.lstatSync(sample.source);
    log('injection-completed-before-reference-open', {kind,replacement_differs:!equal(sample.initial,replacement)});
  }, (fd,status,isReference,hasFileURLType) => {
    if (status === 'entered-too-early') { enteredTooEarly=true; clearTimeout(timer); }
    log('native-result', {kind,status,received_is_reference:isReference,pasteboard_file_url_type:hasFileURLType});
    if (fd < 0) return;
    try {
      const opened=fs.fstatSync(fd), replacement=fs.lstatSync(sample.source);
      const child=spawnSync('/usr/bin/python3',[path.join(__dirname,'worker.py'),kind], {stdio:['ignore','pipe','pipe',fd],encoding:'utf8',timeout:5000});
      let worker=null; try {worker=JSON.parse(child.stdout);} catch {}
      log('identity-comparison', {kind,opened_matches_oracle:equal(opened,sample.initial),opened_matches_replacement:equal(opened,replacement),replacement_differs:!equal(replacement,sample.initial),worker_exit:child.status,worker_marker:worker?.marker ?? null,worker_matches_opened:!!worker && worker.dev===opened.dev && worker.ino===opened.ino});
    } catch(e) { log('comparison-failed',{kind,code:e.code || 'error'}); }
    finally {fs.closeSync(fd);}
  }, mode === 'during-drag', mode === 'before-enter');
  log('ready',{kind,mode,sample:sample.source,sandbox:true,contextIsolation:true,nodeIntegration:false});
  if (mode === 'before-enter') {
    timer=setTimeout(()=>{
      if (enteredTooEarly || win.isDestroyed()) return;
      try {
        sample.inject(); addon.markPreinjected();
        log('pre-entry-injection-completed',{kind,replacement_differs:!equal(sample.initial,fs.lstatSync(sample.source))});
      } catch(e) { log('pre-entry-injection-failed',{kind,code:e.code || 'error'}); }
    },60000);
    log('timer-armed',{kind,delay_ms:60000});
  }
}).catch(e=>{log('startup-error',{code:e.code || 'error'}); app.exit(2);});
app.on('window-all-closed',()=>{clearTimeout(timer);fs.closeSync(sample.oracle);app.quit();});
