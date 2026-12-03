'use strict'
function createPolicy() {
 const grants = new Map(); let reads = 0
 return {
  issue(token, owner, frame, generation) { grants.set(token, { owner, frame, generation, used: false }) },
  request(token, owner, frame, generation, mainFrame) {
   const g = grants.get(token)
   if (!g || g.used || frame !== mainFrame || g.frame !== frame || g.owner !== owner || g.generation !== generation) return {ok:false}
   g.used = true; reads += 1 // Synthetic read occurs only after authorization.
   return {ok:true,value:'synthetic-source'}
  },
  get reads() { return reads }
 }
}
module.exports = { createPolicy }
