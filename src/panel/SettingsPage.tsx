import {useState} from 'react'
import {connectedHost, nativeRequire} from './bridge'
import {pending, type Snapshot} from './session'
import {PRODUCT_VERSION} from './product'
import {getRuntimeSettings, savePreferences, clearDerivedCache, cacheInventory, renderFolderInventory, type Preferences} from './settings'
import {recentErrors, diagnosticPackage, writeDiagnostics} from './diagnostics'
import './settings.css'

interface Props {
  connection:string; status:string; error:string; busy:boolean; snapshot:Snapshot|null; orphan:boolean
  onClose:()=>void; onGuide:()=>void; onHistory:()=>void
}

export function SettingsPage(props:Props) {
  const [draft, setDraft] = useState(getRuntimeSettings)
  const [notice,setNotice] = useState('')
  const [diagnosticFile,setDiagnosticFile] = useState('')
  const [inspecting,setInspecting] = useState(false)
  const [revision,refresh] = useState(0)
  const [cleaning,setCleaning] = useState(false)
  const saved = getRuntimeSettings()
  let bytes = 0, temp = 0, rows:ReturnType<typeof recentErrors> = [], readError = ''
  try {
    bytes = cacheInventory(saved.cacheDir).reduce((n,f) => n + f.bytes, 0)
    temp = renderFolderInventory().present
    rows = recentErrors()
  } catch (error) { readError = String(error) }
  function apply(fn:()=>void) {
    try { fn() } catch (error) { setNotice(String(error)) }
  }
  function choose(key:'cacheDir'|'historyDir'|'renderTempDir') {
    const cep = (window as unknown as {cep?:{fs:{showOpenDialog:(multi:boolean, dirs:boolean, title:string, initial:string, types:string[])=>{data:string[];err:number}}}}).cep
    if (!cep?.fs) { setNotice('请在输入框填写本机目录的完整路径。'); return }
    const choice = cep.fs.showOpenDialog(false,true,'选择存储位置',draft[key],[])
    if (choice.err) throw Error('无法打开目录选择器。')
    if (choice.data.length) {
      const folder = nativeRequire()('path').join(choice.data[0],{cacheDir:'PixelTrace-Cache',historyDir:'PixelTrace-History',renderTempDir:'PixelTrace-Temp'}[key])
      setDraft({...draft,[key]:folder})
    }
  }
  async function cleanup() {
    setCleaning(true)
    try {
      if (await pending()) throw Error('有未结束的 AE 会话，请回工作台完成或清理后重试。')
      const pruned = renderFolderInventory(true).removed
      const cached = clearDerivedCache(saved.cacheDir)
      setNotice('已清理 ' + cached + ' 个可重建缓存文件、' + pruned + ' 个过期的渲染临时目录。')
      refresh(revision+1)
    } catch (e) { setNotice(String(e)) }
    finally { setCleaning(false) }
  }
  const aeVersion = props.snapshot?.aeVersion || (props.connection === 'AE 已连接' ? connectedHost().aeVersion : undefined)
  const diagnostic = () => diagnosticPackage({...props,aeVersion},bytes,temp,rows)
  return <section className="pt-settings" aria-label="设置与诊断" data-testid="settings-page">
    <div className="settings-title"><h2>设置与诊断</h2><button onClick={props.onClose}>返回工作台</button></div>
    <div className="settings-grid"><section><h3>基础设置</h3>
      <p>PixelTrace {PRODUCT_VERSION} · 简体中文</p>
      <label>面板主题<select value={draft.theme} onChange={e=>setDraft({...draft,theme:e.target.value as Preferences['theme']})}>
        <option value="graphite">石墨深色</option><option value="contrast">高对比深色</option></select></label>
      {(['cacheDir','renderTempDir','historyDir'] as const).map((key,i)=><label key={key}>
        {['派生图像缓存目录','渲染临时目录','历史快照目录'][i]}
        <span className="path-field"><input value={draft[key]} placeholder={key==='renderTempDir' ? '系统临时目录' : ''} onChange={e=>setDraft({...draft,[key]:e.target.value})}/>
        <button onClick={()=>apply(()=>choose(key))}>浏览</button></span></label>)}
      <label>最大缓存容量（MiB）<input type="number" min="32" max="256" value={draft.maxCacheMiB} onChange={e=>setDraft({...draft,maxCacheMiB:Number(e.target.value)})}/></label>
      <p>内存分析和磁盘派生图像各自使用此上限。切换历史目录后，原记录仍可在原目录中打开。</p>
      <button className="primary" disabled={props.busy} onClick={()=>apply(()=>{savePreferences(draft);setNotice('设置已保存。')})}>保存设置</button>
    </section><section><h3>数据管理</h3>
      <dl><dt>派生图像缓存</dt><dd>{(bytes/1048576).toFixed(2)} MiB</dd><dt>已登记的渲染临时目录</dt><dd>{temp}</dd></dl>
      <p>清理可重建的导出缓存，以及已登记、闲置超过 24 小时且内容可核实的渲染目录。</p>
      <div className="settings-buttons"><button disabled={props.busy || cleaning} onClick={()=>void cleanup()}>清理缓存与过期临时文件</button><button onClick={props.onHistory}>管理历史快照</button></div>
      <h3>诊断中心</h3><dl><dt>AE 连接</dt><dd>{props.connection}</dd><dt>CEP 运行时</dt><dd>{window.__adobe_cep__ ? '已加载' : '未检测到'}</dd>
      <dt>当前任务</dt><dd>{props.status || '空闲'}</dd><dt>宿主残留会话</dt><dd>{props.orphan?'待清理':'无已知残留'}</dd>
      <dt>AE 版本</dt><dd>{aeVersion || '尚未读取'}</dd></dl>
      <details><summary>最近错误记录（本机）</summary>{props.error && <pre>{props.error}</pre>}
        {rows.length ? rows.map((r,i)=><p key={i}><time>{new Date(r.timestamp).toLocaleString()}</time> · {r.category}<br/>{r.detail || r.event}</p>) : <p>近期日志没有错误记录。</p>}</details>
      <button onClick={()=>setInspecting(!inspecting)}>{inspecting?'收起诊断预览':'预览诊断包'}</button>
      {inspecting && <div><p>可分享字段包括运行环境、任务状态和错误类别。详细错误仅显示在本机。</p>
        {!!window.__adobe_cep__ && <pre>{JSON.stringify(diagnostic(),null,2)}</pre>}
        <button disabled={!window.__adobe_cep__ || !!readError} onClick={()=>apply(()=>{const file = writeDiagnostics(diagnostic());setDiagnosticFile(file);setNotice('诊断包已保存。')})}>生成本地诊断包</button></div>}
      {diagnosticFile && <p className="diag-path">{diagnosticFile}</p>}
      <button onClick={props.onGuide}>查看首次使用引导</button>
    </section></div>
    {(notice || readError) && <p role="status">{[notice,readError].filter(Boolean).join(' · ')}</p>}
  </section>
}
