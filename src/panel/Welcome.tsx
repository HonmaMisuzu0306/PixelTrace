import type { Snapshot } from './session'
import { connectedHost } from './bridge'
import { connectionLabels, type Connection } from './workbench'

interface Props {
  connection: Connection
  snapshot: Snapshot | null
  orphan: boolean
  onDone: () => void
}

export function Welcome({ connection, snapshot, orphan, onDone }: Props) {
  const host = connection === 'connected'
  const project = snapshot ?? (host ? connectedHost() : {})
  const checks = [
    [host ? 'ok' : 'wait', 'After Effects', host ? '已检测到宿主' : connectionLabels[connection]],
    [host ? 'ok' : 'wait', 'CEP 通信', host ? '握手成功' : '请从 AE 的「窗口 → 扩展」打开面板'],
    [snapshot ? 'ok' : 'wait', '活动合成', snapshot?.name || '双击合成并激活时间轴'],
    [project.saved ? 'ok' : 'wait', '工程文件', project.saved ? project.projectName : project.saved === false ? '建议先保存工程，以便在历史中识别' : '连接 AE 后读取工程状态'],
    [snapshot && !orphan && !snapshot.renderIssue ? 'ok' : 'wait', '渲染准备', orphan ? '请先清理中断的会话' : snapshot?.renderIssue ||
      (snapshot ? '队列可用，输出模板在首次渲染时核验' : '读取合成后检查队列')],
  ]
  return <section className="welcome" aria-labelledby="welcome-title">
    <div className="welcome-intro"><img src="./brand/welcome.png" alt="" />
      <p className="product-kind" lang="en">A Visual Debugger for After Effects.</p>
      <h2 id="welcome-title">从画面出发，<br />追溯每一层的影响。</h2>
      <p>PixelTrace 逐层关闭副本中的图层并渲染同一帧，在你点选的像素或区域里比较实际变化。</p>
    </div>
    <div className="welcome-body">
      <h3>第一次分析</h3>
      <ol><li>打开 AE 工程，双击目标合成。</li><li>在时间轴选中图层，停在要检查的那一帧。</li>
        <li>回到面板点击刷新，确认分析范围。</li><li>点击「开始分析」，点取像素或拖动框选区域。</li>
        <li>点击排名中的图层，定位到 AE 原时间轴。</li></ol>
      <details className="environment" open><summary>启动环境检查</summary>
        <dl>{checks.map(([state, title, detail]) => <div key={title}>
          <dt><i className={'check-dot ' + state} />{title}</dt><dd>{detail}</dd></div>)}</dl>
      </details>
      <button type="button" onClick={onDone} data-testid="welcome-done">进入工作台 →</button>
    </div>
  </section>
}
