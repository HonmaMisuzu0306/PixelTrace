import { useEffect, useMemo, useRef, useState } from 'react'
import { measure, probeRegion, type Region } from '../features/difference-engine'
import { analyze, finish, inspect, locate, pending, type Analysis, type Snapshot } from './session'
import { Viewer } from './Viewer'
import { InfluenceRanking } from './InfluenceRanking'
import { profileDuration, profileSync } from './profile'
import { cancelTask, connectedHost, createTask, interruptedNotice, nativeRequire, reconnect, recordLoadedVersion, type TraceTask } from './bridge'
import { AnalysisHistory, type AttemptRecord } from './AnalysisHistory'
import { SettingsPage } from './SettingsPage'
import { getRuntimeSettings } from './settings'
import { PRODUCT_VERSION } from './product'
import { Welcome } from './Welcome'
import { candidateLayers, connectionLabels, duration, estimate, priorGuideDismissed, rememberGuide, userError, type Connection, type Scope } from './workbench'
import './styles.css'

type Tab = 'layers' | 'viewer' | 'ranking'
type Page = 'work' | 'history' | 'settings'
type Progress = { done: number; total: number }
type Orphan = NonNullable<Awaited<ReturnType<typeof pending>>>

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// A failed handshake alone cannot distinguish a closed host from a broken bridge.
async function connectionAfterFailure(): Promise<Connection> {
  try {
    const req = nativeRequire(), proc = req('process')
    if (proc.platform !== 'win32' || !proc.env.SystemRoot) return 'error'
    const executable = req('path').join(proc.env.SystemRoot, 'System32', 'tasklist.exe')
    return await new Promise(resolve => req('child_process').execFile(executable,
      ['/FO','CSV','/NH','/FI','IMAGENAME eq AfterFX.exe'], {windowsHide:true,timeout:2000},
      (err: unknown, stdout: string) => resolve(!err && !/AfterFX\.exe/i.test(stdout) ? 'stopped' : 'error')))
  } catch { return 'error' }
}

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [connection, setConnection] = useState<Connection>('connecting')
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [scope, setScope] = useState<Scope>('selected')
  const [subset, setSubset] = useState(new Set<number>())
  const [filter, setFilter] = useState('')
  const [global, setGlobal] = useState(false)
  const [threshold, setThreshold] = useState(8)
  const [sortBy, setSortBy] = useState<'mad'|'coverage'>('mad')
  const [region, setRegion] = useState<Region>({ x: 0, y: 0, width: 1, height: 1 })
  const [activeId, setActiveId] = useState(0)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [stopping, setStopping] = useState(false)
  const [ioBusy, setIoBusy] = useState(false)
  const [orphan, setOrphan] = useState<Orphan | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState<AttemptRecord | null>(null)
  const [attemptSnapshot, setAttemptSnapshot] = useState<Snapshot|null>(null)
  const [status, setStatus] = useState('正在连接 AE…')
  const [showGuide, setShowGuide] = useState(() => !priorGuideDismissed())
  const [tab, setTab] = useState<Tab>(() => priorGuideDismissed() ? 'layers' : 'viewer')
  const [page, setPage] = useState<Page>('work')
  const [historyDir, setHistoryDir] = useState(() => getRuntimeSettings().historyDir)
  const timings = useRef(new Map<string, number[]>())
  const cancelled = useRef(false)
  const currentTask = useRef<TraceTask | null>(null)
  const locked = useRef(false)
  const mounted = useRef(true)
  const started = useRef(0)
  const allCancel = useRef<HTMLButtonElement>(null)
  const allTrigger = useRef<HTMLButtonElement>(null)
  const allSubmit = useRef<HTMLButtonElement>(null)

  const candidates = candidateLayers(snapshot?.layers ?? [], scope, subset)
  const candidateIds = new Set(candidates.map(layer => layer.id))
  const filtered = snapshot?.layers.filter(layer => layer.name.toLowerCase().includes(filter.toLowerCase().trim())) ?? []
  const ids = useMemo(() => new Set(analysis?.results.map(result => result.layer.id)), [analysis])
  const total = candidates.length + 1
  const busy = !!progress || ioBusy
  const timingKey = snapshot && snapshot.saved ? JSON.stringify([snapshot.projectPath, snapshot.compId, snapshot.width,
    snapshot.height, snapshot.time, [...candidateIds]]) : ''
  const failedIds = new Set(attempt && attempt.status !== 'completed' ? attempt.candidateIds : [])
  const failedLabel = attempt?.status === 'cancelled' ? '已取消' : attempt?.status === 'uncertain' ? '结果不确定' : '分析失败'

  function closeGuide() { rememberGuide(); setShowGuide(false) }
  function changePage(next: Page) {
    if (next === 'history') setHistoryDir(getRuntimeSettings().historyDir)
    setPage(next)
  }
  function changeSubset(next: Set<number>) { setSubset(next); setScope('subset') }

  async function refresh() {
    if (locked.current) return
    locked.current = true
    setIoBusy(true)
    setError('')
    setAttempt(null)
    setAttemptSnapshot(null)
    setConnection('connecting')
    setStatus('正在读取当前合成…')
    let reachedHost = false
    try {
      await reconnect()
      reachedHost = true
      recordLoadedVersion(PRODUCT_VERSION)
      const unclosed = await pending()
      if (!mounted.current) return
      setConnection('connected')
      setOrphan(unclosed)
      const next = await inspect()
      if (!mounted.current) return
      setSnapshot(next)
      setScope('selected')
      setSubset(new Set(next.layers.filter(l => l.selected && l.eligible).map(l => l.id)))
      setAnalysis(null)
      setStatus(interruptedNotice() || '已读取当前合成')
    } catch (err) {
      const nextConnection = reachedHost ? 'connected' : await connectionAfterFailure()
      if (mounted.current) {
        setConnection(nextConnection)
        setSnapshot(null)
        setAnalysis(null)
        setError(message(err))
        setStatus('等待读取合成')
      }
    } finally {
      locked.current = false
      if (mounted.current) setIoBusy(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => {
      mounted.current = false
      cancelled.current = true
      if (currentTask.current) cancelTask(currentTask.current)
    }
  }, [])

  useEffect(() => {
    if (confirmAll) allCancel.current?.focus()
  }, [confirmAll])

  async function clearOrphan() {
    if (!orphan || locked.current) return
    locked.current = true
    setIoBusy(true)
    try {
      const result = await finish(orphan.token)
      if (result.warnings.length) throw new Error(result.warnings.join('\n'))
      setOrphan(null)
      setError('')
      setStatus('已清理中断的分析会话')
    } catch (err) { setError(message(err)) }
    finally { locked.current = false; setIoBusy(false) }
  }

  async function run() {
    if (!snapshot || !candidates.length || orphan || locked.current) return
    locked.current = true
    cancelled.current = false
    started.current = Date.now()
    setConfirmAll(false)
    setError('')
    closeGuide()
    setPage('work')
    setAttempt(null)
    const sample = scope === 'subset' ? {...snapshot, layers:snapshot.layers.map(l => ({...l, selected:subset.has(l.id)}))} : snapshot
    setAttemptSnapshot(sample)
    let completedFrames = 0
    const record = (state: AttemptRecord['status'], detail: string): AttemptRecord => ({
      startedAt:new Date(started.current).toISOString(), elapsedMs: Date.now() - started.current,
      candidateIds: [...candidateIds], completedFrames, status:state, error:detail,
    })
    setAnalysis(null)
    setStopping(false)
    setProgress({ done: 0, total })
    setStatus('正在初始化分析')
    try {
      currentTask.current = createTask()
      const result = await analyze(sample, scope, (done, count) => {
        completedFrames = done
        if (!mounted.current) return
        setProgress({ done, total: count })
        if (!cancelled.current) setStatus(done === count ? '正在清理临时资源' : done > 0 ? '正在分析图层' : '正在渲染基准帧')
      }, () => cancelled.current, currentTask.current)
      if (!mounted.current || cancelled.current) return
      const center = probeRegion(Math.floor(result.baseline.width / 2), Math.floor(result.baseline.height / 2), 2)
      profileDuration('resultReady', 0)
      const first = profileSync('region', () => result.results.reduce((best, row) => {
        const score = measure(row.map, center).meanAbsoluteDifference
        return score > best.score ? { id: row.layer.id, score } : best
      }, { id: 0, score: -1 }))
      setRegion(center)
      setGlobal(false)
      setActiveId(first.id)
      setAnalysis(result)
      setTab('viewer')
      const elapsed = (Date.now() - started.current) / 1000
      if (timingKey) {
        const samples = timings.current.get(timingKey) ?? []
        timings.current.set(timingKey, [...samples.slice(-7), elapsed])
      }
      setAttempt(record('completed', ''))
      setStatus('分析完成 · ' + result.results.length + ' 层 · ' + elapsed.toFixed(1) + ' 秒')
    } catch (err) {
      if (!mounted.current) return
      const detail = message(err)
      const label = cancelled.current ? '分析已取消' : detail.includes('结果不确定') ? '结果不确定' : '分析失败'
      setError(detail)
      setStatus(label)
      setAttempt(record(cancelled.current ? 'cancelled' : label === '结果不确定' ? 'uncertain' : 'failed', detail))
    } finally {
      currentTask.current = null
      if (mounted.current) {
        try { setOrphan(await pending()) } catch (err) { setError(previous => [previous, message(err)].filter(Boolean).join('\n')) }
        setProgress(null)
        setStopping(false)
      }
      locked.current = false
    }
  }

  async function reveal(id: number) {
    if (!analysis || locked.current) return
    locked.current = true
    setIoBusy(true)
    setActiveId(id)
    setError('')
    try {
      await locate(analysis.snapshot.compId, id)
      const next = await inspect()
      const name = analysis.results.find(result => result.layer.id === id)?.layer.name
      const sameFrame = next.compId === analysis.snapshot.compId && Math.abs(next.time - analysis.snapshot.time) < 0.00001
      if (sameFrame) setSnapshot(next)
      setStatus('已在 AE 选中「' + name + '」' + (sameFrame ? '' : ' · 当前时间已变化，刷新可读取新帧'))
    } catch (err) { setError(message(err)) }
    finally { locked.current = false; setIoBusy(false) }
  }

  function dismissConfirm() {
    setConfirmAll(false)
    allTrigger.current?.focus()
  }

  const hostInfo = connection === 'connected' ? connectedHost() : {}
  const aeVersion = snapshot?.aeVersion || hostInfo.aeVersion
  const projectName = snapshot?.projectName || hostInfo.projectName
  return <main className="pt-app">
    <header className="pt-header">
      <div className="brand"><img src="./brand/logo.png" alt="" width="35" height="35" />
        <div><strong>PixelTrace</strong><small>Debug Your Visuals.</small></div></div>
      <div className="host-meta"><span className={'host-indicator ' + connection} />
        <span>{connectionLabels[connection]}</span>
        {aeVersion && <span className="version">{aeVersion.split('x')[0]}</span>}</div>
      <div className="comp-context">
        <span className="project" title={projectName}>{projectName || (snapshot ? '未保存工程' : '等待工程')}</span>
        <span className="path-separator" aria-hidden="true">/</span>
        <strong title={snapshot?.name}>{snapshot?.name ?? '尚未读取合成'}</strong>
        {snapshot && <span className="mono">{snapshot.time.toFixed(3)} s</span>}
      </div>
      <div className="header-actions">
        <span className="product-version" title="PixelTrace 版本">v{PRODUCT_VERSION}</span>
        <button data-testid="refresh" className="icon-button" aria-label="刷新当前合成" title="刷新合成、时间和所选图层，清除上次画面" disabled={busy} onClick={() => void refresh()}>↻</button>
        <button ref={allTrigger} className="primary" data-testid="analyze" disabled={!snapshot || !candidates.length || !!orphan || busy}
          onClick={() => scope === 'all' || candidates.length >= 10 ? setConfirmAll(true) : void run()}><span aria-hidden="true">▶</span> 开始分析</button>
      </div>
    </header>
    <nav className="product-nav" aria-label="产品导航">
      <button aria-current={page === 'work' ? 'page' : undefined} onClick={() => changePage('work')}>工作台</button>
      <button data-testid="open-history" disabled={busy} aria-current={page === 'history' ? 'page' : undefined} onClick={() => changePage('history')}>快照与导出</button>
      <button data-testid="open-settings" disabled={busy} aria-current={page === 'settings' ? 'page' : undefined} onClick={() => changePage('settings')}>设置与诊断</button>
      <button className="guide-link" onClick={() => { setPage('work'); setShowGuide(true); setTab('viewer') }}>使用指南</button>
    </nav>

    {orphan && !progress && <div className="notice"><span>有一个未结束的会话，进度 {orphan.completed} / {orphan.total}。</span>
      <button onClick={() => void clearOrphan()} disabled={busy}>结束并清理</button></div>}
    {error && <div role="alert" className="notice error"><div><strong>{userError(error)}</strong>
      <details><summary>技术详情</summary><pre>{error}</pre></details></div>
      <button className="dismiss" aria-label="关闭提示" onClick={() => setError('')}>×</button></div>}
    {analysis?.warnings.map(warning => <div className="notice" key={warning}>{warning}</div>)}

    {page === 'settings' ? <div className="product-page"><SettingsPage connection={connectionLabels[connection]} status={status} error={error}
      busy={busy} snapshot={snapshot} orphan={!!orphan} onClose={() => changePage('work')} onHistory={() => changePage('history')}
      onGuide={() => {setPage('work'); setTab('viewer'); setShowGuide(true)}} /></div>
      : page === 'history' ? <div className="product-page"><AnalysisHistory historyDir={historyDir} analysis={analysis} snapshot={attemptSnapshot ?? snapshot}
        region={region} global={global} threshold={threshold} sortBy={sortBy} activeId={activeId} attempt={attempt} /></div>
      : <><nav className="mobile-tabs" aria-label="工作区">
      {(['layers', 'viewer', 'ranking'] as const).map((key, i) => <button className={tab === key ? 'chosen' : ''} aria-pressed={tab === key} key={key} onClick={() => setTab(key)}>
        {['图层', '画面', '影响排序'][i]}</button>)}
    </nav>

    <div className={'workbench tab-' + tab}>
      <aside className="pane layers-pane">
        <div className="pane-title"><h2><i className="pane-symbol symbol-layers" aria-hidden="true" />图层</h2><span className="mono">{snapshot?.layers.length ?? 0}</span></div>
        <div className="layer-controls">
          <label htmlFor="scope">分析范围</label>
          <select id="scope" value={scope} onChange={e => setScope(e.target.value as Scope)} disabled={busy}>
            <option value="selected">AE 时间轴选中</option><option value="all">全部可用图层</option><option value="subset">面板勾选</option>
          </select>
          <label className="search-field"><span aria-hidden="true">⌕</span><input type="search" value={filter} placeholder="筛选图层名称"
            aria-label="筛选图层名称" onChange={e => setFilter(e.target.value)} /></label>
          <div className="subset-tools"><button disabled={busy || !snapshot} onClick={() => setScope('all')}>全选</button>
            <button disabled={busy || !snapshot} onClick={() => changeSubset(new Set(snapshot?.layers.filter(l => l.eligible && !candidateIds.has(l.id)).map(l => l.id)))}>反选</button>
            <span>{candidates.length} 层待测</span></div>
        </div>
        <div className="list-caption">图层名称 <span>状态</span></div>
        <div className="layer-list">
          {filtered.map(layer => {
            const done = ids.has(layer.id)
            const included = candidateIds.has(layer.id)
            return <div className="layer-entry" key={layer.id}><input type="checkbox" aria-label={'分析「' + layer.name + '」'} checked={included}
              disabled={!layer.eligible || busy} onChange={e => {
                const next = new Set(candidateIds)
                if (e.target.checked) next.add(layer.id); else next.delete(layer.id)
                changeSubset(next)
              }} />
              <button className={'layer-row ' + (done && activeId === layer.id ? 'active ' : '') + (!layer.eligible ? 'unavailable' : '')}
              disabled={!done} title={layer.reason || layer.kind + (done ? ' · 查看消融画面' : '')}
              onClick={() => { setActiveId(layer.id); setTab('viewer') }}>
              <span className="index">{layer.index.toString().padStart(2, '0')}</span>
              <span className="layer-info"><span className="layer-name">{layer.name}</span><small>{layer.reason || layer.kind}</small></span>
              <span className={'row-state ' + (done ? 'done' : failedIds.has(layer.id) ? 'trouble' : included ? 'included' : '')}>{done ? '已分析' : !layer.eligible ? '排除'
                : failedIds.has(layer.id) ? failedLabel : included ? '待分析' : '未分析'}</span>
            </button></div>
          })}
          {!filtered.length && <p className="quiet">{snapshot ? '没有匹配的图层' : '等待读取合成'}</p>}
        </div>
        <div className="pane-foot">{candidates.length} 个候选图层{snapshot && !snapshot.saved ? ' · 工程尚未保存' : ''}</div>
      </aside>

      <section className="pane view-pane">
        <div className="pane-title"><h2><i className="pane-symbol symbol-probe" aria-hidden="true" />画面探针</h2>{snapshot && <span className="mono">{snapshot.width} × {snapshot.height}</span>}</div>
        {showGuide && !progress ? <Welcome connection={connection} snapshot={snapshot} orphan={!!orphan} onDone={closeGuide} />
          : analysis ? <div className="viewer-slot"><Viewer analysis={analysis} activeId={activeId} region={region} onRegion={setRegion} /></div>
          : <div className="empty-preview"><img src="./brand/logo.png" alt="" width="64" height="64" /><h3>{progress ? '正在获取渲染帧' : '等待基准画面'}</h3>
            <p>{progress ? '分析完成后即可检查像素和局部影响。'
              : snapshot && candidates.length ? '点击「开始分析」生成基准画面。' : '在 AE 时间轴选择可见图层，回到面板点击刷新。'}</p></div>}
      </section>

      <InfluenceRanking analysis={analysis} region={region} global={global} onGlobal={setGlobal}
        threshold={threshold} onThreshold={setThreshold} sortBy={sortBy} onSort={setSortBy}
        unavailable={failedIds.size ? attemptSnapshot?.layers.filter(l => failedIds.has(l.id)).map(l => l.name) ?? [] : []} failedLabel={failedLabel}
        activeId={activeId} busy={busy} onReveal={id => void reveal(id)} />
    </div></>}

    <footer className="status-bar">
      <div role="status" data-testid={analysis && !progress ? 'analysis-done' : undefined}><span className={'status-led ' + (progress ? 'running' : analysis ? 'complete' : '')} />{status}</div>
      {progress && <><progress max={progress.total} value={progress.done} />
        <span className="progress-text">完成 {progress.done}/{progress.total} · 剩余 {progress.total - progress.done}</span>
        <span className="progress-eta">图层 {Math.max(0, progress.done - 1)}/{progress.total - 1} ·
          {progress.done ? ' 约 ' + duration((Date.now() - started.current) / 1000 / progress.done * (progress.total - progress.done)) : ' 耗时估算中'}</span>
        <button disabled={stopping || !currentTask.current} onClick={() => {
          if (!currentTask.current) return
          cancelled.current = true
          cancelTask(currentTask.current)
          setStopping(true)
          setStatus('正在等待 AE 返回并清理')
        }}>{stopping ? '取消中…' : '取消分析'}</button></>}
      {!progress && <span className="status-note">RGBA · 8 bit</span>}
    </footer>

    {confirmAll && <div className="modal-backdrop"><section role="dialog" aria-modal="true" aria-labelledby="confirm-title" className="confirm"
      onKeyDown={e => {
        if (e.key === 'Escape') dismissConfirm()
        if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === allCancel.current ? allSubmit.current : allCancel.current)?.focus() }
      }}>
      <h2 id="confirm-title">确认本次分析</h2>
      <p>{snapshot?.name} · {snapshot?.width} × {snapshot?.height} · {snapshot?.time.toFixed(3)} s</p>
      <p>对 {candidates.length} 个候选图层逐一消融，基础渲染 <strong>{total} 帧</strong>（含基准帧）。动态表达式对照可能增加至 {2 * candidates.length + 4} 次渲染。</p>
      <p className="estimate">{snapshot && estimate(snapshot, candidates.length, timings.current.get(timingKey) ?? [])}</p>
      <div className="dialog-actions"><button ref={allCancel} onClick={dismissConfirm}>返回</button><button data-testid="confirm-analysis" ref={allSubmit} className="primary" onClick={() => void run()}>确认分析</button></div>
    </section></div>}
  </main>
}

export default App
