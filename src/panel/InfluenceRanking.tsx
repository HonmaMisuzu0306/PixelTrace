import { useMemo, useState } from 'react'
import { statisticsAtThreshold, summarizeRegion, type Region } from '../features/difference-engine'
import type { Analysis } from './session'
import { profileSync } from './profile'
import './ranking.css'

function percent(ratio: number) {
  const value = ratio * 100
  if (value > 0 && value < 0.1) return '<0.1%'
  if (value > 99.9 && value < 100) return '>99.9%'
  return value.toFixed(1) + '%'
}

function PeakHistogram({ counts, total }: { counts: Uint32Array; total: number }) {
  const [selected, setSelected] = useState(0)
  const bins = useMemo(() => {
    const grouped = Array<number>(8).fill(0)
    counts.forEach((count, peak) => { grouped[peak >>> 5] += count })
    return grouped
  }, [counts])
  const range = (bin: number) => (bin * 32) + '–' + (bin * 32 + 31)
  return <div className="peak-histogram">
    <div className="hist-heading"><span>最大通道差</span><span>像素占比</span></div>
    <div className="hist-plot">
      <div className="hist-y" aria-hidden="true"><span>100%</span><span>0</span></div>
      <div className="hist-bins" role="group" aria-label="最大通道差分布，八个等宽区间">
        {bins.map((count, bin) => {
          const text = range(bin) + '，' + count.toLocaleString() + ' 像素，' + percent(count / total)
          return <button key={bin} type="button" data-bin={bin} data-count={count} title={text}
            aria-label={text} aria-pressed={selected === bin} onClick={() => setSelected(bin)}>
            <i aria-hidden="true" style={{ height: count / total * 100 + '%' }} />
          </button>
        })}
      </div>
    </div>
    <div className="hist-x" aria-hidden="true"><span>0</span><span>128</span><span>255</span></div>
    <div className="hist-readout"><strong>{range(selected)}</strong><span>{bins[selected].toLocaleString()} 像素 · {percent(bins[selected] / total)}</span></div>
  </div>
}

interface Props {
  analysis: Analysis | null
  region: Region
  global: boolean
  onGlobal: (whole: boolean) => void
  activeId: number
  busy: boolean
  onReveal: (id: number) => void
  threshold: number
  onThreshold: (threshold: number) => void
  sortBy: 'mad'|'coverage'
  onSort: (sortBy: 'mad'|'coverage') => void
  unavailable: string[]
  failedLabel: string
}

export function InfluenceRanking({ analysis, region, global, onGlobal, activeId, busy, onReveal,
  threshold, onThreshold, sortBy, onSort, unavailable, failedLabel }: Props) {
  const [showHistogram, setShowHistogram] = useState(false)
  const roi = global ? undefined : region
  const summaries = useMemo(() => profileSync('region', () => analysis?.results.map(({ layer, map }) => ({
    layer, summary: summarizeRegion(map, roi),
  })) ?? []), [analysis, roi])
  const ranking = useMemo(() => profileSync('ranking', () => summaries.map(({ layer, summary }) => ({
    layer, peakCounts: summary.peakCounts, ...statisticsAtThreshold(summary, threshold),
  })).sort((a, b) => (sortBy === 'coverage' ? b.changedPixels - a.changedPixels : 0)
    || b.meanAbsoluteDifference - a.meanAbsoluteDifference || a.layer.index - b.layer.index)), [summaries, threshold, sortBy])
  const active = ranking.find(row => row.layer.id === activeId)

  return <aside className="pane ranking-pane" data-testid="ranking">
    <div className="pane-title"><h2><i className="pane-symbol symbol-chart" aria-hidden="true" />影响排序</h2><span className="pane-en">Influence Ranking</span></div>
    <div className="ranking-controls">
      <div className="segmented" role="group" aria-label="影响范围">
        <button aria-pressed={!global} className={!global ? 'chosen' : ''} onClick={() => onGlobal(false)}>局部区域</button>
        <button aria-pressed={global} className={global ? 'chosen' : ''} onClick={() => onGlobal(true)}>全画面</button>
      </div>
      <label className="threshold">变化阈值 <input type="number" min="0" max="255" step="1" value={threshold}
        onChange={e => onThreshold(Math.min(255, Math.max(0, Math.round(Number(e.target.value) || 0))))} /></label>
    </div>
    {analysis && <div className="impact-chart-head">
      <div className="impact-chart-title"><strong title="当前范围内，任一 RGBA 通道差大于阈值的像素占比">变化像素占比</strong>
        <select id="rank-sort" aria-label="排序依据" value={sortBy} onChange={e => onSort(e.target.value as 'mad'|'coverage')}>
          <option value="mad">按平均差异</option><option value="coverage">按变化占比</option>
        </select></div>
    </div>}
    <div className="ranking-list">
      {analysis && <div className="impact-scale" aria-hidden="true"><div className="impact-ruler"><span>0</span><span>50</span><span>100%</span></div></div>}
      {ranking.map(row => <button key={row.layer.id} data-layer-id={row.layer.id}
        className={'rank-row ' + (row.layer.id === activeId ? 'active' : '')} aria-pressed={row.layer.id === activeId}
        title={'在 AE 中定位「' + row.layer.name + '」 · ' + row.changedPixels.toLocaleString() + ' / ' + row.pixelCount.toLocaleString() + ' 像素变化'}
        disabled={busy} onClick={() => onReveal(row.layer.id)}>
        <span className="rank-label"><span className="index">#{row.layer.index}</span><strong>{row.layer.name}</strong>
          {row.maximumDifference === 0 && <small className="zero-label">零影响</small>}
          <span className="locate-glyph" aria-hidden="true">↗</span></span>
        <span className="impact-band">
          <span className="impact-track" aria-hidden="true"><span className="impact-fill" style={{ width: row.changedPixelRatio * 100 + '%' }} /></span>
          <span className="impact-value" data-metric="ratio" aria-label={'变化像素占比 ' + percent(row.changedPixelRatio)}>{percent(row.changedPixelRatio)}</span>
        </span>
        <span className="impact-stats"><span>平均差异 <b data-metric="mad">{row.meanAbsoluteDifference.toFixed(2)}</b></span>
          <span>最大值 <b data-metric="max">{row.maximumDifference}</b></span></span>
      </button>)}
      {!analysis && (unavailable.length ? <div className="unranked"><p>{failedLabel}，本轮没有可核验的排名。</p>
        <ul>{unavailable.map((name,i) => <li key={i}>{name}</li>)}</ul></div>
        : <p className="rank-empty">分析完成后，这里会按影响大小排列图层。点击图层可定位到 AE。</p>)}
    </div>
    {active && <div className="result-detail impact-detail">
      <div className="impact-detail-title"><strong title={active.layer.name}>{active.layer.name}</strong>
        <button className="hist-toggle" data-testid="peak-histogram-toggle" aria-expanded={showHistogram}
          onClick={() => setShowHistogram(!showHistogram)}>差异直方图 <span aria-hidden="true">{showHistogram ? '▴' : '▾'}</span></button></div>
      <p>{global ? '全画面' : '当前选区'} · {active.changedPixels.toLocaleString()} / {active.pixelCount.toLocaleString()} 像素变化</p>
      {showHistogram && <PeakHistogram counts={active.peakCounts} total={active.pixelCount} />}
    </div>}
  </aside>
}
