// Only injected into the isolated QA copy after the production bundle. The
// caller has opened its own fixture, selected Shape, and measured the full frame.
window.verifyPixelTraceProduct = async function ({get,host,dir,fs,path,report,waitFor,sleep,subsetFrames}) {
  const check=(value,detail)=>{if(!value)throw Error(detail)}
  const $=q=>document.querySelector(q)
  const button=(label,selector='button')=>Array.from(document.querySelectorAll(selector)).find(b=>b.textContent.trim()===label)
  const click=async el=>{check(el&&!el.disabled,'Missing enabled product control');el.click();await sleep(80)}
  const field=(text,type)=>Array.from(document.querySelectorAll('.history-page label')).find(l=>l.firstChild?.textContent.trim()===text)?.querySelector(type)
  async function change(el,value) {
    check(el,'Missing form control for '+value)
    const input=el.tagName==='INPUT'
    Object.getOwnPropertyDescriptor(input?HTMLInputElement.prototype:HTMLSelectElement.prototype,'value').set.call(el,String(value))
    el.dispatchEvent(new Event(input?'input':'change',{bubbles:true}))
    await sleep(80)
  }
  async function waitProduct(predicate,label) {
    return waitFor(()=>{
      const alert=$('.history-page [role=alert],.pt-app>.notice.error')
      if(alert)throw Error(label+' · '+alert.textContent)
      return predicate()
    },label)
  }
  const req=window.cep_node.require, codec=req(new CSInterface().getSystemPath('extension')+'/node_modules/pngjs/lib/png-sync.js')
  const base=path.join(dir,'product'), out=path.join(base,'exports')
  const historyDir=path.join(base,'history'), renderTempDir=path.join(base,'render-temp'), cacheDir=path.join(base,'cache')
  for(const folder of [out,historyDir,renderTempDir])fs.mkdirSync(folder,{recursive:true})
  const owned=()=>fs.readdirSync(historyDir).filter(n=>/^pt-[0-9a-f]{32}$/.test(n))
  check(!owned().length && !fs.readdirSync(out).length,'QA product directory is not empty')
  const key='pixeltrace.settings.v1', old=localStorage.getItem(key)
  const files={}, product={exports:files}
  report.product=product
  const readPNG=file=>codec.read(fs.readFileSync(file),{checkCRC:true})
  const meta=folder=>JSON.parse(fs.readFileSync(path.join(historyDir,folder,'snapshot.json'),'utf8'))
  const localClick=name=>click(button(name,'.history-page button'))
  try {
    localStorage.setItem(key,JSON.stringify({theme:'graphite',historyDir,renderTempDir,cacheDir,maxCacheMiB:256}))
    await click(get('open-history'))
    await waitProduct(()=>get('snapshot-save'),'real analysis available to capture')
    await change(field('导出目录','input'),out)
    for(const kind of ['html','json','csv','difference','heatmap','comparison']){
      await change(field('格式','select'),kind)
      const before=new Set(fs.readdirSync(out))
      await click(get('snapshot-export'))
      files[kind]=await waitProduct(()=>{
        const status=$('.history-page [role=status]')?.textContent
        return status?.includes('已导出到') && fs.readdirSync(out).find(n=>!before.has(n))
      },'export '+kind)
    }
    const data=JSON.parse(fs.readFileSync(path.join(out,files.json),'utf8')), row=data.layers.find(l=>l.name==='Shape')
    check(data.schemaVersion===1 && data.project.key && data.parameters.region===null && data.parameters.threshold===8 &&
      data.comp.width===320 && data.comp.height===180 && data.performance.completedFrames===2 &&
      row.metrics.changedPixels===2976 && row.metrics.maximumDifference===171 && row.rank===1,'Exported JSON disagrees with real Shape ablation')
    check(fs.readFileSync(path.join(out,files.csv),'utf8').includes('"2976","57600"'),'CSV does not include the measured pixel counts')
    const html=fs.readFileSync(path.join(out,files.html),'utf8'), embedded=html.match(/data:image\/png;base64,([a-zA-Z0-9+/=]+)/)
    const diff=readPNG(path.join(out,files.difference)),heat=readPNG(path.join(out,files.heatmap)),pair=readPNG(path.join(out,files.comparison))
    const expectedHeat=embedded && codec.read(req('buffer').Buffer.from(embedded[1],'base64'),{checkCRC:true})
    check(embedded && expectedHeat.data.equals(heat.data) && html.includes('图层影响排名') && html.includes('性能与异常'),'HTML lacks matching inline heatmap or report sections')
    const start=(97*320+78)*4
    check(diff.data[start]===171 && heat.data[start+3]===171,'Exported difference or heatmap mismatch')
    const orig=readPNG(path.join(dir,'reference','baseline.png')),after=readPNG(path.join(dir,'reference','Shape.png'))
    check(pair.width===640 && pair.height===180,'Wrong comparison PNG dimensions')
    for(let y=0;y<180;y++){
      const p=y*1280
      check(pair.data.slice(p*2,p*2+1280).equals(orig.data.slice(p,p+1280)) &&
        pair.data.slice(p*2+1280,p*2+2560).equals(after.data.slice(p,p+1280)),'Comparison PNG differs from independent reference at scanline '+y)
    }
    for(const box of document.querySelectorAll('.history-page input[type=checkbox]'))await click(box)
    await click(get('snapshot-save'))
    await waitProduct(()=>owned().length===1 && $('.history-detail tbody') && $('.history-preview'),'snapshot and retained PNG available')
    const a=meta(owned()[0])
    check(a.evidence.length===2 && a.layers.find(l=>l.name==='Shape').metrics.changedPixels===2976,'Stored data differs from current analysis')
    product.firstSnapshot=a.id
    await click(button('工作台','.product-nav button'))
    await click(get('open-history'))
    await localClick('历史记录')
    await waitProduct(()=>$('.history-detail tbody') && $('.history-preview'),'reopened snapshot')
    check($('.history-detail').textContent.includes('5.17%'),'Reopened detail missing Shape ratio')
    await click(button('工作台','.product-nav button'))
    const effect=$('[aria-label="分析「Effect」"]')
    check(effect && !effect.checked && $('[aria-label="分析「Shape」"]').checked,'Wrong initial AE selection')
    await click(effect)
    check($('#scope').value==='subset','Independent layer selection did not enter subset mode')
    await click(get('analyze'))
    if(get('confirm-analysis'))await click(get('confirm-analysis'))
    await waitProduct(()=>subsetFrames.length===3 && get('analysis-done'),'subset render and cleanup')
    check(subsetFrames.every(f=>f.identicalRGBA) && ['baseline','Shape','Effect'].every(name=>subsetFrames.some(f=>f.name===name)),
      'Subset ablation changed reference frames')
    const selected=await host('app.project.activeItem.selectedLayers.length === 1 && app.project.activeItem.selectedLayers[0].name === "Shape"')
    check(selected==='true','Subset unexpectedly changed the AE selection')
    check(!fs.readdirSync(renderTempDir).length,'Subset left a temporary folder')
    product.subsetFrames=subsetFrames
    await click(document.querySelectorAll('[aria-label="影响范围"] button')[1])
    await click(get('open-history'));await click(get('snapshot-save'))
    await waitProduct(()=>owned().length===2 && $('.history-detail tbody'),'second snapshot')
    const second=owned().map(meta).find(s=>s.id!==a.id)
    check(second.evidence.length===0 && second.layers.filter(l=>l.candidate).length===2,'Default snapshot must contain metadata only')
    await localClick('快照对比')
    await waitProduct(()=>$('.history-detail tbody'),'comparing both snapshots')
    const compared=$('.history-detail')
    check(compared.textContent.includes('候选图层集合不同') && Array.from(compared.querySelectorAll('tr')).some(tr=>
      tr.textContent.includes('Shape') && tr.textContent.includes('0.000 个百分点')),'Comparable metrics or incomparable ranking labels missing')
    await localClick('历史记录');await localClick('删除快照');await localClick('确认删除')
    await waitProduct(()=>owned().length===1 && owned()[0]==='pt-'+a.id && !fs.existsSync(path.join(historyDir,'pt-'+second.id)),'deleting only the selected snapshot')
    product.comparisonAndDeletion='PASS'
    await click(get('open-settings'))
    await click(button('预览诊断包','.pt-settings button'))
    const preview=JSON.parse(Array.from(document.querySelectorAll('.pt-settings pre')).find(n=>n.textContent.includes('"schemaVersion"')).textContent)
    check(preview.product==='PixelTrace' && preview.cepAvailable && preview.aeVersion && preview.connection==='AE 已连接',
      'Diagnostic preview lacks live CEP connection metadata')
    await click(button('生成本地诊断包','.pt-settings button'))
    const status=await waitFor(()=>$('.diag-path')?.textContent,'diagnostic destination')
    const packageText=fs.readFileSync(status,'utf8'), diagnostics=JSON.parse(packageText)
    check(diagnostics.product==='PixelTrace' && diagnostics.cepAvailable && diagnostics.connection===preview.connection && diagnostics.aeVersion===preview.aeVersion &&
      !/[a-z]:[\\/]|\.aep\b/i.test(packageText),'Diagnostic package discloses paths or lacks environment data')
    fs.writeFileSync(path.join(base,'diagnostics.json'),packageText,{flag:'wx'})
    product.diagnostics='PASS'
    await click(button('返回工作台','.pt-settings button'))
  } finally {
    if(old===null)localStorage.removeItem(key);else localStorage.setItem(key,old)
  }
}
