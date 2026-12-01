import type { Analysis } from '../../panel/session'
import { differenceImage, type Frame } from '../difference-engine'
import { statusNames, type ImageKind, type TraceSnapshot } from './model'

type PngCodec = { read:(bytes:Uint8Array)=>Frame; write:(frame:Frame)=>Uint8Array }
export function renderEvidence(analysis:Analysis, layerId:number, kind:ImageKind, codec:PngCodec) {
  const row = analysis.results.find(r => r.layer.id === layerId)
  if (!row) throw Error('没有该图层的真实渲染结果。')
  const {width,height,data} = analysis.baseline
  if (kind !== 'comparison') return codec.write({width,height,data:differenceImage(row.map,kind)})
  const ablated = codec.read(row.png)
  if (ablated.width !== width || ablated.height !== height) throw Error('消融帧与基准尺寸不符。')
  const stride = width * 4
  const pair = new Uint8Array(data.length * 2)
  for (let y = 0; y < height; y++) {
    const start = y * stride
    pair.set(data.subarray(start,start+stride),2*start)
    pair.set(ablated.data.subarray(start,start+stride),2*start+stride)
  }
  return codec.write({width:width*2,height,data:pair})
}

function escapeHTML(value:unknown) {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!))
}
const ordered = (s:TraceSnapshot) => s.layers.slice().sort((a,b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.index - b.index)
export function reportJSON(s:TraceSnapshot) { return JSON.stringify(s,null,2) + '\n' }
export function reportCSV(s:TraceSnapshot) {
  function cell(v:string | number | null | undefined) {
    let str = v == null ? '' : String(v)
    // Escape formulas even when opened directly in spreadsheet software.
    if (typeof v === 'string' && /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(str.normalize('NFKC'))) str = "'" + str
    return '"' + str.replace(/"/g,'""') + '"'
  }
  const rows = ordered(s).map(l => [l.rank,l.id,l.index,l.name,l.kind,l.candidate ? 1 : 0,l.status,
    l.metrics?.meanAbsoluteDifference,l.metrics?.changedPixelRatio,l.metrics?.maximumDifference,
    l.metrics?.changedPixels,l.metrics?.pixelCount,l.reason])
  return '\uFEFF' + ['rank,layer_id,index,name,kind,candidate,status,mean_absolute_difference,changed_pixel_ratio,maximum_difference,changed_pixels,pixel_count,reason',
    ...rows.map(r => r.map(cell).join(','))].join('\r\n') + '\r\n'
}
export function reportHTML(s:TraceSnapshot, images:{name:string; base64:string}[]) {
  const h = escapeHTML, {comp:c,performance:p,parameters:param} = s
  const r = param.region
  const rows = ordered(s).map(l => '<tr>' + [l.rank ?? '—', l.name, l.kind, statusNames[l.status],
    l.metrics?.meanAbsoluteDifference.toFixed(4) ?? '—', l.metrics ? (100*l.metrics.changedPixelRatio).toFixed(3)+'%' : '—',
    l.metrics?.maximumDifference ?? '—',l.metrics ? l.metrics.changedPixels+' / '+l.metrics.pixelCount : '—', l.reason].map(v => '<td>'+h(v)+'</td>').join('') + '</tr>').join('')
  const issues = [...s.errors,...s.warnings]
  const evidence = images.map(img => {
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(img.base64)) throw Error('PNG 编码无效。')
    return '<figure><img alt="图层热力图" src="data:image/png;base64,'+img.base64+'"><figcaption>'+h(img.name)+' · 最大通道差，透明区域为零差异</figcaption></figure>'
  }).join('')
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; img-src data:; style-src &apos;unsafe-inline&apos;"><title>PixelTrace · '+h(c.name)+'</title>' +
    '<style>*{box-sizing:border-box}body{margin:40px auto;padding:0 24px;max-width:1100px;background:#16191d;color:#e6e9ed;font:15px/1.65 system-ui,sans-serif}h1,h2{line-height:1.2}header{border-bottom:2px solid #65d9ca}header small{color:#74d5c8}h2{font-size:19px;margin-top:32px}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}.scroll{overflow-x:auto}td,th{padding:6px;text-align:left;border-bottom:1px solid #49515a}th{color:#9ad5cc}p,li,td{overflow-wrap:anywhere}figure{margin:12px 0}img{max-width:100%;max-height:65vh;background:#303841}code{font-size:12px}@media print{body{background:white;color:black;margin:0}th,header small{color:#254a43}tr,figure{break-inside:avoid}}</style>' +
    '<header><small>PixelTrace '+h(s.productVersion)+' · Debug Your Visuals.</small><h1>'+h(c.name)+'</h1><p>A Visual Debugger for After Effects.</p></header>' +
    '<h2>分析条件</h2><p>工程 '+h(s.project.name)+' · 合成 ID '+c.id+' · After Effects '+h(s.aeVersion)+'<br>'+c.width+' × '+c.height+' px · 像素宽高比 '+c.pixelAspect+' · 时间 '+c.time+' s · '+h((1/c.frameDuration).toFixed(3))+' fps<br>' +
    '取样 '+(r ? '('+r.x+', '+r.y+') '+r.width+' × '+r.height+' px' : '全画面')+' · RGBA8 · 阈值 '+param.threshold+' · '+(param.sortBy==='mad' ? '按平均差异排序' : '按变化占比排序')+'</p>' +
    '<p>分析时间 '+h(s.analyzedAt)+' · '+h(statusNames[s.status])+'<br>记录 ID <code>'+h(s.id)+'</code></p>' +
    '<h2>图层影响排名</h2><div class="scroll"><table><thead><tr>'+['排名','图层','类型','状态','平均差异','变化占比','最大差异','变化 / 区域像素','说明'].map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows+'</tbody></table></div>' +
    '<h2>热力图</h2>'+(evidence || '<p>此记录未保留热力图。</p>') +
    '<h2>性能与异常</h2><p>端到端分析耗时 '+(p.elapsedMs/1000).toFixed(3)+' 秒 · 已完成基准及消融帧 '+p.completedFrames+' / '+p.plannedFrames+'。表达式核验可能产生额外渲染。</p>' +
    (issues.length ? '<ul>'+issues.map(e=>'<li>'+h(e)+'</li>').join('')+'</ul>' : '<p>本轮未记录错误或警告。</p>') +
    '<h2>解释与限制</h2><p>平均差异为所选区域四个 RGBA 通道绝对差的均值。变化像素比例统计最大通道差严格大于阈值的像素。零影响表示该范围的最大通道差为零。未分析、失败和不确定项没有数值。</p><p>单次关闭一个顶层图层，图层之间可能存在重叠或依赖。8 位输出会量化高位深差异。第三方效果、随机表达式及跨合成依赖可能影响可重复性。已验证环境为 Windows 上的 AE 25.6.4 中文版。</p></html>'
}
