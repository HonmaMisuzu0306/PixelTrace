// Open the actual exported file in an isolated, offline browser over a private pipe.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const [file, resultPath] = process.argv.slice(2)
if (!file || !resultPath) throw Error('Usage: node tests/phase2/offline_report.mjs <export.html> <result.json>')
const executable = [
  path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
].find(existsSync)
if (!executable) throw Error('No Chromium browser available')
const profile = mkdtempSync(path.join(tmpdir(),'pixeltrace-report-check-'))
const profileIdentity = lstatSync(profile,{bigint:true})
const child = spawn(executable, ['--headless','--disable-gpu','--disable-background-networking','--no-first-run',
  '--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'], {windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe']})
const ended = once(child,'exit')
const pending = new Map(), external = []
let rest = '', sequence = 0
child.stdio[4].setEncoding('utf8').on('data',chunk=>{
  const messages = (rest+chunk).split('\0')
  rest=messages.pop()
  for (const message of messages) {
    const r=JSON.parse(message)
    if (r.method==='Network.requestWillBeSent' && /^https?:/.test(r.params.request.url)) external.push(r.params.request.url)
    if (r.id && pending.has(r.id)) {
      pending.get(r.id)(r)
      pending.delete(r.id)
    }
  }
})
async function command(method, params={}, sessionId) {
  const id=++sequence
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Timed out: '+method))},10000)
    pending.set(id, r=>{clearTimeout(timer);r.error?reject(Error(r.error.message)):resolve(r.result)})
    child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0')
  })
}
try {
  const {targetId}=await command('Target.createTarget',{url:'about:blank'})
  const {sessionId}=await command('Target.attachToTarget',{targetId,flatten:true})
  const tab=(method,params)=>command(method,params,sessionId)
  await tab('Network.enable')
  await tab('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0})
  const url=pathToFileURL(path.resolve(file)).href
  await tab('Page.navigate',{url})
  let info
  for (let n=0;n<60;n++) {
    const r=await tab('Runtime.evaluate',{returnByValue:true,expression:'({url:location.href,ready:document.readyState,title:document.title,headings:[...document.querySelectorAll("h2")].map(el=>el.textContent),rows:document.querySelectorAll("tbody tr").length,images:[...document.images].map(i=>({width:i.naturalWidth,height:i.naturalHeight,embedded:i.src.startsWith("data:image/png;base64,")}))})'})
    info=r.result.value
    if (info.url===url && info.ready==='complete' && info.rows>0 && info.images.every(i=>i.width>0)) break
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  assert.equal(info.url,url)
  assert.equal(info.ready,'complete')
  assert.ok(info.rows && info.images.length && info.images.every(i=>i.width && i.height && i.embedded))
  for (const h of ['分析条件','图层影响排名','热力图','性能与异常','解释与限制']) assert.ok(info.headings.includes(h))
  assert.deepEqual(external,[])
  const {product}=await command('Browser.getVersion')
  delete info.url
  writeFileSync(resultPath,JSON.stringify({status:'PASS',offline:true,externalRequests:0,browser:product,file:path.basename(file),...info},null,2))
  console.log('PASS',resultPath)
} finally {
  if (child.exitCode===null) { try {await command('Browser.close')} catch { child.kill() } }
  await ended
  const current=lstatSync(profile,{bigint:true})
  assert.ok(current.isDirectory() && current.ino===profileIdentity.ino && current.birthtimeNs===profileIdentity.birthtimeNs &&
    path.dirname(realpathSync(profile))===realpathSync(tmpdir()) && path.basename(profile).startsWith('pixeltrace-report-check-'))
  rmSync(profile,{recursive:true,maxRetries:6,retryDelay:120})
}
