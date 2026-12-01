// Rasterize genuine CEP DOM states and canvas bitmaps captured by verify.js.
// The browser only receives captured markup, packaged CSS and PNG data.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {existsSync} from 'node:fs'
import {readFile, writeFile, mkdir, mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {createHash} from 'node:crypto'

const [, , session, output] = process.argv
if (!session || !output) throw Error('node tests/cep/rasterize_views.mjs <accepted CEP run> <output directory>')
const run = resolve(session), target = resolve(output)
const load = filename => readFile(join(run, filename),'utf8').then(JSON.parse)
const report = await load('cep.json')
assert.equal(report.status,'PASS')
assert.ok(report.frames.length === 6 && report.frames.every(r=>r.identicalRGBA))
await mkdir(target,{recursive:true})
const css = await readFile(join(run,'views','panel.css'),'utf8')
const browser = [
  process.env.PIXELTRACE_CHROMIUM,
  process.env.ProgramFiles && join(process.env.ProgramFiles,'Google','Chrome','Application','chrome.exe'),
  process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'],'Microsoft','Edge','Application','msedge.exe'),
].find(f=>f && existsSync(f))
if (!browser) throw Error('Set PIXELTRACE_CHROMIUM to a local Chromium executable.')
const profile = await mkdtemp(join(tmpdir(),'pixeltrace-print-'))
const child = spawn(browser, ['--headless','--disable-gpu','--disable-background-networking','--no-first-run',
  '--no-default-browser-check','--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'],
  {windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']})
const stopped = new Promise(resolve=>child.on('exit',resolve))
const requests = new Map()
let id = 0, fragment = ''
child.stdio[4].setEncoding('utf8')
child.stdio[4].on('data',data=>{
  const messages = (fragment+data).split('\0')
  fragment = messages.pop()
  for (const msg of messages) {
    const reply = JSON.parse(msg)
    const ticket = requests.get(reply.id)
    if (ticket) {
      requests.delete(reply.id)
      clearTimeout(ticket.timer)
      if (reply.error) ticket.reject(Error(reply.error.message))
      else ticket.resolve(reply.result)
    }
  }
})
function send(method, params={}, sessionId) {
  return new Promise((resolve,reject)=>{
    const next = ++id
    const timer = setTimeout(()=>{requests.delete(next);reject(Error('No Chromium reply to '+method))},15000)
    requests.set(next,{resolve,reject,timer})
    child.stdio[3].write(JSON.stringify({id:next, method,params,sessionId})+'\0')
  })
}

const screens = [
  ['welcome','welcome',1240,780],
  ['workspace','workspace',1240,720],
  ['probe','probe',1100,680,'.view-pane'],
  ['ranking','ranking',1240,940,'.ranking-pane'],
  ['heatmap','heatmap',1100,670],
  ['comparison','comparison',1100,670],
  ['workspace','docked',360,540],
]
const sources = []
try {
  const {targetId} = await send('Target.createTarget',{url:'about:blank'})
  const {sessionId} = await send('Target.attachToTarget',{targetId,flatten:true})
  const tab = (method,params)=>send(method,params,sessionId)
  const {frameTree} = await tab('Page.getFrameTree')
  for (const [state,file,width,height,clipTo] of screens) {
    const capture = await load(join('views',state+'.json'))
    await tab('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false})
    await tab('Page.setDocumentContent',{frameId:frameTree.frame.id,html:
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>'+css+'</style><body><div id="root">'+capture.html+'</div></body></html>'})
    // At alternate viewport sizes the live Viewer fits the native image to its
    // viewport. Apply that same fit for this square-pixel fixture after reflow.
    const prepared = await tab('Runtime.evaluate',{awaitPromise:true,returnByValue:true,expression:
      '(async function(pngs,clipTo){'+
      'await document.fonts.ready;await Promise.all([...document.images].map(img=>img.decode()));'+
      'const canvases=[...document.querySelectorAll("canvas")];if(canvases.length!==pngs.length)throw Error("Canvas count");'+
      'await Promise.all(canvases.map(async(c,i)=>{const img=new Image();img.src=pngs[i];await img.decode();c.getContext("2d").drawImage(img,0,0)}));'+
      'const img=document.querySelector(".pt-viewer-image"),area=document.querySelector(".pt-viewer-area");'+
      'if(img && img.offsetParent && canvases.length){const ratio=canvases[0].width/canvases[0].height,w=Math.min(area.clientWidth,area.clientHeight*ratio);img.style.width=w+"px";img.style.height=w/ratio+"px"}'+
      'if(document.documentElement.scrollWidth>innerWidth)throw Error("Horizontal window overflow");'+
      'for(const el of document.querySelectorAll(".pt-header button,.product-nav button")){const b=el.getBoundingClientRect();if(b.width&&(b.right>innerWidth+1||b.left<0))throw Error("Header overflow: "+el.textContent)}'+
      'if(!clipTo)return null;const r=document.querySelector(clipTo).getBoundingClientRect();if(!r.width||!r.height)throw Error("Hidden crop");'+
      'return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1}})('+JSON.stringify(capture.canvas)+','+JSON.stringify(clipTo??null)+')'})
    assert.ok(!prepared.exceptionDetails,prepared.exceptionDetails?.exception?.description)
    const clip = prepared.result.value
    const {data} = await tab('Page.captureScreenshot',{format:'png',...(clip?{clip}:{})})
    const png = Buffer.from(data,'base64')
    await writeFile(join(target,file+'.png'),png)
    sources.push({file:file+'.png',capture:state+'.json',capturedAt:capture.capturedAt,
      liveViewport:[capture.width,capture.height],renderViewport:[width,height],crop:clip??null,
      sha256:createHash('sha256').update(png).digest('hex')})
  }
  await writeFile(join(run,'views','screenshots.json'),JSON.stringify({suite:report.status,images:sources},null,2))
  console.log('Rasterized '+sources.length+' screens from '+run)
} finally {
  try { await send('Browser.close') } catch { child.kill() }
  await stopped
  await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:100})
}
