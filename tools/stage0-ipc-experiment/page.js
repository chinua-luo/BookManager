'use strict'
window.addEventListener('message', async event => {
 if (event.source !== parent || parent === window || event.data?.kind !== 'probe') return
 const result = await window.probe.request(event.data.token)
 parent.postMessage({kind:'result',result,sandboxed:window.probe.sandboxed}, '*')
})
window.childProbe = token => new Promise((resolve, reject) => {
 const frame = document.createElement('iframe')
 const timer = setTimeout(() => reject(new Error('child IPC timed out')), 5000)
 const listener = event => {
  if (event.source !== frame.contentWindow || event.data?.kind !== 'result') return
  clearTimeout(timer); window.removeEventListener('message', listener); frame.remove(); resolve(event.data)
 }
 window.addEventListener('message', listener)
 frame.onload = () => frame.contentWindow.postMessage({kind:'probe',token}, '*')
 frame.src = 'page.html?child=1'; document.body.appendChild(frame)
})
