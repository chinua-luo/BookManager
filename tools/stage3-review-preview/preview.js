import { renderStage3Review } from '../../electron/src/stage3-review.js'
const root = document.querySelector('#review'), result = document.querySelector('#demo-result')
const base = { folders: [{id:1,name:'书库',children:[{id:2,name:'待读'},{id:3,name:'资料'}]}], targetId:2, tags:'', ignored:[{sequence:3,kind:'文本',reason:'不支持的来源类型'}] }
const states = {
 ready: {items:[{sequence:1,state:'pending'},{sequence:2,state:'pending'}]},
 unknown: {items:[{sequence:1,state:'unknown'},{sequence:2,state:'pending'}]},
 compensation: {items:[{sequence:1,state:'compensation'},{sequence:2,state:'pending'}]},
 changed: {libraryChanged:true,items:[{sequence:1,state:'success'},{sequence:2,state:'pending'}]},
 empty: {items:[]}
}
function show(name) {
 result.textContent = ''
 renderStage3Review(root, {...base,...states[name]}, () => { result.textContent = '预览已确认：没有发出请求，也没有写入任何数据。' })
}
document.querySelectorAll('[data-scenario]').forEach(button => button.addEventListener('click', () => show(button.dataset.scenario)))
show('ready')
