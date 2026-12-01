import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'

const source=readFileSync(new URL('../../host/extendscript/pixeltrace.jsx',import.meta.url),'utf8')
function fixture() {
  class CompItem {}
  const comp=Object.assign(new CompItem(), {id:2,name:'A',time:0, numLayers:0,
    frameDuration:0.04,width:320,height:180,pixelAspect:1,displayStartTime:0})
  const project={activeItem:comp,file:{fsName:'D:\\sample.aep',displayName:'sample.aep'},renderQueue:{numItems:0,rendering:false}}
  const context=vm.createContext({$:{global:{}},CompItem,app:{project,version:'fixture'}})
  vm.runInContext(source,context)
  return {project,comp,api:context.$.global.PixelTrace}
}
test('read-only preflight exposes project identity and the same active-queue and proxy protections',()=>{
  const {project,comp,api}=fixture()
  assert.equal(api.inspect().projectName,'sample.aep')
  assert.equal(api.inspect().renderIssue,'')
  project.renderQueue.rendering=true
  assert.match(api.inspect().renderIssue,/正在渲染/)
  comp.useProxy=true
  assert.match(api.inspect().renderIssue,/代理/)
  project.file=null
  assert.equal(api.inspect().projectPath,'')
  assert.equal(api.inspect().saved,false)
  project.activeItem=null
  assert.equal(api.hello().saved,false)
  project.file={displayName:'saved.aep'}
  assert.equal(api.hello().projectName,'saved.aep')
})
test('a saved project change invalidates stale candidate confirmation before any host mutation',()=>{
  const {project,api}=fixture()
  assert.throws(()=>api.begin(2,'subset',0,[1],null,'D:\\other.aep'),/工程文件已切换/)
  assert.equal(api.pending(),null)
  project.file=null
  assert.throws(()=>api.begin(2,'selected',0,[1],null,'D:\\sample.aep'),/工程文件已切换/)
  assert.throws(()=>api.begin(2,'subset',0,[],null,''),/勾选/)
})
