import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { differenceImage, probeRegion, type Region } from '../features/difference-engine'
import { decodePNG, type Analysis } from './session'
import { profileSync } from './profile'
import './viewer.css'

interface ViewerProps {
  analysis: Analysis
  activeId: number
  region: Region
  onRegion: (region: Region) => void
}

type Point = { x: number; y: number }
type Mode = 'baseline' | 'ablated' | 'difference' | 'heatmap' | 'compare'
const modes: [Mode, string][] = [
  ['baseline', '原图'], ['ablated', '消融后'], ['difference', '差异图'], ['heatmap', '热力叠加'], ['compare', '对比'],
]

function clip(region: Region, width: number, height: number): Region {
  const x = Math.max(0, region.x), y = Math.max(0, region.y)
  return {
    x, y,
    width: Math.min(width, region.x + region.width) - x,
    height: Math.min(height, region.y + region.height) - y,
  }
}

function rectangle(a: Point, b: Point): Region {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x) + 1, height: Math.abs(a.y - b.y) + 1,
  }
}

export function Viewer({ analysis, activeId, region, onRegion }: ViewerProps) {
  const { baseline, results } = analysis
  const { width, height } = baseline
  const active = results.find(r => r.layer.id === activeId)
  const [mode, setMode] = useState<Mode>('baseline')
  const [radius, setRadius] = useState(2)
  const [opacity, setOpacity] = useState(80)
  const [split, setSplit] = useState(50)
  const [pixel, setPixel] = useState<Point | null>(null)
  const [hover, setHover] = useState<Point | null>(null)
  const [box, setBox] = useState<Region | null>(null)
  const [error, setError] = useState('')
  const [available, setAvailable] = useState({ width: 0, height: 0 })
  const viewport = useRef<HTMLDivElement>(null)
  const mainCanvas = useRef<HTMLCanvasElement>(null)
  const heatCanvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ origin: Point; clientX: number; clientY: number; id: number } | null>(null)
  const ratio = width * (analysis.snapshot.pixelAspect || 1) / height
  const displayWidth = Math.min(available.width, available.height * ratio)
  const shown = clip(box ?? region, width, height)
  const sensor = hover ?? pixel ?? {
    x: Math.floor(shown.x + (shown.width - 1) / 2),
    y: Math.floor(shown.y + (shown.height - 1) / 2),
  }
  const offset = (sensor.y * width + sensor.x) * 4
  const rgba = baseline.data.subarray(offset, offset + 4)

  useEffect(() => {
    setPixel(null)
    setHover(null)
    setBox(null)
    drag.current = null
  }, [analysis])

  useEffect(() => {
    const node = viewport.current
    if (!node) return
    const resize = () => setAvailable({ width: node.clientWidth, height: node.clientHeight })
    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    function draw(canvas: HTMLCanvasElement | null, data: Uint8Array | Uint8ClampedArray) {
      const ctx = canvas?.getContext('2d')
      if (!ctx) throw Error('此面板无法创建 Canvas 2D 预览。')
      const image = profileSync('display', () => ctx.createImageData(width, height))
      profileSync('pixelCopy', () => image.data.set(data))
      profileSync('display', () => ctx.putImageData(image, 0, 0))
    }
    try {
      if (mode !== 'baseline' && !active) throw Error('请先在影响排序中选择图层。')
      if (mode === 'ablated' && active) draw(mainCanvas.current, decodePNG(active.png).data)
      else if (mode === 'difference' && active) draw(mainCanvas.current, differenceImage(active.map, 'difference'))
      else draw(mainCanvas.current, baseline.data)
      if (mode === 'heatmap' && active) draw(heatCanvas.current, differenceImage(active.map, 'heatmap'))
      if (mode === 'compare' && active) draw(heatCanvas.current, decodePNG(active.png).data)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [active, baseline, height, mode, width])

  function position(e: PointerEvent<HTMLDivElement>): Point {
    const b = e.currentTarget.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(width - 1, Math.floor((e.clientX - b.left) * width / b.width))),
      y: Math.max(0, Math.min(height - 1, Math.floor((e.clientY - b.top) * height / b.height))),
    }
  }

  function pointerDown(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0) return
    const origin = position(e)
    drag.current = { origin, id: e.pointerId, clientX: e.clientX, clientY: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
    setHover(origin)
  }
  function isDrag(e: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    return start && Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) >= 3
  }
  function pointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary) return
    const point = position(e)
    setHover(point)
    if (drag.current && drag.current.id === e.pointerId) {
      setBox(isDrag(e) ? rectangle(drag.current.origin, point) : null)
    }
  }
  function pointerUp(e: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (!start || start.id !== e.pointerId) return
    const point = position(e)
    if (isDrag(e)) {
      setPixel(null)
      onRegion(rectangle(start.origin, point))
    } else {
      setPixel(point)
      onRegion(clip(probeRegion(point.x, point.y, radius), width, height))
    }
    drag.current = null
    setBox(null)
    e.currentTarget.releasePointerCapture(e.pointerId)
  }
  function changeRadius(value: number) {
    setRadius(value)
    const p = pixel ?? {
      x: Math.floor(shown.x + (shown.width - 1) / 2),
      y: Math.floor(shown.y + (shown.height - 1) / 2),
    }
    setPixel(p)
    onRegion(clip(probeRegion(p.x, p.y, value), width, height))
  }

  return <section className="pt-viewer" aria-label="合成画面预览">
    <div className="pt-viewer-tools">
      <div className="pt-viewer-modes" role="group" aria-label="预览模式">
        {modes.map(([id, label]) => <button type="button" key={id} aria-pressed={mode === id}
          disabled={!active && id !== 'baseline'} onClick={() => setMode(id)}>{label}</button>)}
      </div>
      {mode === 'heatmap' && <label className="pt-viewer-opacity">不透明度
        <input type="range" aria-label="热力图不透明度" min="0" max="100" value={opacity}
          onChange={e => setOpacity(Number(e.target.value))} />
        <output>{opacity}%</output>
      </label>}
      {mode === 'compare' && <label className="pt-viewer-opacity">原图 / 消融后
        <input type="range" aria-label="对比分割位置" min="0" max="100" value={split} onChange={e => setSplit(Number(e.target.value))} />
        <output>{split}%</output></label>}
    </div>
    <div className="pt-viewer-area" ref={viewport}>
      <div className="pt-viewer-image" style={{ width: displayWidth, height: displayWidth / ratio }}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
        onLostPointerCapture={() => { drag.current = null; setBox(null) }}
        onPointerLeave={() => setHover(null)} title="点击采样像素，拖动框选区域">
        <canvas ref={mainCanvas} width={width} height={height} aria-label="合成像素预览" />
        {mode === 'heatmap' && <canvas ref={heatCanvas} width={width} height={height}
          style={{ opacity: opacity / 100 }} aria-hidden="true" />}
        {mode === 'compare' && <><canvas ref={heatCanvas} width={width} height={height}
          style={{clipPath:'inset(0 0 0 ' + split + '%)'}} aria-label="消融后的对比画面" />
          <span className="compare-divider" style={{left:split + '%'}} aria-hidden="true" /></>}
        <div className="pt-viewer-roi" aria-hidden="true" style={{
          left: shown.x / width * 100 + '%', top: shown.y / height * 100 + '%',
          width: shown.width / width * 100 + '%', height: shown.height / height * 100 + '%',
        }} />
      </div>
      {error && <p className="pt-viewer-error" role="alert">{error}</p>}
    </div>
    <div className="pt-viewer-inspector">
      <span>原图像素 <strong>({sensor.x}, {sensor.y})</strong></span>
      <span className="pt-viewer-rgba">
        <i aria-hidden="true" style={{ backgroundColor: 'rgba(' + [rgba[0], rgba[1], rgba[2], rgba[3] / 255].join(',') + ')' }} />
        RGBA <strong>{Array.from(rgba).join(' · ')}</strong>
      </span>
      <label>探针半径 <input aria-label="探针半径" type="number" min="0" max="128" step="1" value={radius}
        onChange={e => {
          const value = e.target.valueAsNumber
          if (Number.isSafeInteger(value) && value >= 0 && value <= 128) changeRadius(value)
        }} /> px</label>
      <span>选区 <strong>{shown.width} × {shown.height}</strong> px</span>
    </div>
  </section>
}
