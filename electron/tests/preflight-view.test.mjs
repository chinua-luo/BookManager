import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const text = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
const code = text.slice(text.indexOf('async function confirmPreflight('), text.indexOf('async function importDropped(drop)'))
class Node {
  constructor(tag) { this.tag=tag; this.children=[]; this.textContent=''; this.events={}; this.disabled=false }
  append(...items) { this.children.push(...items) }
  setAttribute() {}
  addEventListener(name, callback) { this.events[name]=callback }
  allText() { return [this.textContent, ...this.children.map(c => c.allText())].join(' ') }
}
function harness(status) {
  const footer = new Node('footer'), events = []; let body, opts
  const document = {createElement: tag => new Node(tag)}
  const element = (tag, _cls, text='') => { const n=new Node(tag); n.textContent=text; return n }
  const modal = (_title, content, options) => { body=content; opts=options; return {panel:{querySelector:()=>footer},close(){opts.onDismiss()}} }
  const api={preflightProgress:async () => status, preflightCancel:async () => events.push('cancel'),preflightRelease:async () => events.push('release')}
  const run = new Function('document','element','modal','window',code + '; return confirmPreflight')(document,element,modal,{bookManager:api})
  return {run,footer,events,get body(){return body}}
}
const tick = () => new Promise(r=>setImmediate(r))
test('mixed preview shows full hierarchy, sanitized names, reasons and requires confirmation',async()=>{
  const data=[{directories:[[],['empty'],['nested']],entries:[{components:['nested','ok.txt'],reason:null},{components:['bad.pdf'],reason:'invalid_document'}]}]
  const h=harness({state:'done',result:data}); const result=h.run('job',['/private'],[{sourceIndex:2,reason:'invalid'}]); await tick()
  assert.match(h.body.allText(), /empty/); assert.match(h.body.allText(), /nested \/ ok.txt/); assert.match(h.body.allText(), /文件格式无效/); assert.match(h.body.allText(), /来源 3/); assert.doesNotMatch(h.body.allText(), /private/)
  assert.equal(h.footer.children[1].disabled,false); h.footer.children[1].events.click(); assert.deepEqual(await result,data); assert.deepEqual(h.events,['release'])
})
test('zero accepted or failed preview cannot confirm; cancelling running job releases it',async()=>{
  for (const state of [{state:'done',result:[{directories:[[]],entries:[{components:['bad'],reason:'no_extension'}]}]}, {state:'failed'}]) {
    const h=harness(state); const result=h.run('job',['source']); await tick(); assert.equal(h.footer.children[1].disabled,true); h.footer.children[0].events.click(); assert.equal(await result,null)
  }
  let resolve; const h=harness({state:'running'}); h.run // actual request cancellation while progress is unresolved
  const pending=new Promise(r=>{resolve=r}); const doc={createElement:tag=>new Node(tag)}; const footer=new Node('footer'); const events=[]; let options
  const run=new Function('document','element','modal','window',code+'; return confirmPreflight')(doc,(tag,_c,text='')=>{const n=new Node(tag);n.textContent=text;return n},(_t,_b,o)=>{options=o;return{panel:{querySelector:()=>footer},close:()=>options.onDismiss()}},{bookManager:{preflightProgress:()=>pending,preflightCancel:async()=>events.push('cancel'),preflightRelease:async()=>events.push('release')}})
  const result=run('job',['source']); footer.children[0].events.click(); assert.equal(await result,null); resolve({state:'done',result:[]}); await tick(); assert.deepEqual(events,['cancel','release'])
})
