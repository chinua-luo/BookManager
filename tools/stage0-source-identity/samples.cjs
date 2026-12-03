'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
function createSample(kind) {
  if (kind !== 'file' && kind !== 'directory') throw new TypeError('invalid kind');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmanager-source-identity-'));
  const source = path.join(base, 'source'), held = path.join(base, 'original-held');
  if (kind === 'directory') { fs.mkdirSync(source, {mode:0o700}); fs.writeFileSync(path.join(source, 'marker.txt'), 'original', {mode:0o600, flag:'wx'}); }
  else fs.writeFileSync(source, 'original', {mode:0o600, flag:'wx'});
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (kind === 'directory' ? fs.constants.O_DIRECTORY : 0);
  const oracle = fs.openSync(source, flags), initial = fs.fstatSync(oracle);
  let injected = false;
  function inject() {
    if (injected) throw Error('already injected');
    const current = fs.lstatSync(source);
    if (current.dev !== initial.dev || current.ino !== initial.ino || (kind === 'directory' ? !current.isDirectory() : !current.isFile())) throw Error('sample changed');
    try { fs.lstatSync(held); throw Error('held exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    injected = true;
    fs.renameSync(source, held);
    if (kind === 'directory') { fs.mkdirSync(source, {mode:0o700}); fs.writeFileSync(path.join(source, 'marker.txt'), 'replacement', {mode:0o600, flag:'wx'}); }
    else fs.writeFileSync(source, 'replacement', {mode:0o600, flag:'wx'});
  }
  return {base, source, kind, oracle, initial, inject};
}
module.exports = {createSample};
