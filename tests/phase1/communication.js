// Each round uses the installed panel UI and the normal AE Render Queue.
window.runPixelTraceCommunication = async function (qa) {
  const report = {status:'RUNNING', rounds:[], errors:[]};
  const ids = new Set(), panelIds = new Set();
  const api = method => qa.fixture('PixelTraceCommunication',method);
  const panelDir = qa.path.join(new CSInterface().getSystemPath('userData'),'PixelTrace','traces');
  const hostDir = qa.path.join(await qa.host('Folder.userData.fsName'),'PixelTrace','traces');
  const trace = (p,side) => {
    qa.assert(/^p-[0-9a-f]{24}$/.test(p),'Unrecognized panel trace identity');
    const dir = side === 'panel' ? panelDir : hostDir;
    return qa.fs.readFileSync(qa.path.join(dir,p + '-' + side + '.jsonl'),'utf8')
      .split(/\r?\n/).map(s => s.replace(/^\uFEFF/,'').trim()).filter(Boolean).map(s => JSON.parse(s));
  };
  const save = () => qa.checkpoint('communication',report);
  let reference;
  function pixels(frames) {
    const hashes = frames.map(f => {
      const png = qa.codec.read(qa.fs.readFileSync(f.evidencePath),{checkCRC:true});
      qa.assert(png.width === 64 && png.height === 32 && png.colorType === 6 && png.depth === 8,'Wrong RGBA format');
      return qa.require('crypto').createHash('sha256').update(png.data).digest('hex');
    });
    qa.assert(hashes.length === 3 && new Set(hashes).size === 3,'Baseline and two ablations must be distinct');
    if (reference) qa.assert(reference.every((hash,i) => hash === hashes[i]),'Pixel output changed between rounds');
    reference = hashes;
    return hashes;
  }
  async function round(index, mode) {
    const label = 'comm-' + ('0' + index).slice(-2), row = {index,label,mode,status:'FAIL'};
    report.rounds.push(row);
    let panelId, controlled = false, duplicateReceipt;
    const original = CSInterface.prototype.evalScript;
    CSInterface.prototype.evalScript = function (script, callback) {
      if (!script.startsWith('PixelTrace.call(')) return original.call(this,script,callback);
      const [method,,meta] = JSON.parse('[' + script.slice('PixelTrace.call('.length,-1) + ']');
      if (!meta) return original.call(this,script,callback);
      panelId = meta.panelId;
      if (!controlled && method === 'step' && ['dropCallback','duplicateCallback','redeliver'].includes(mode)) {
        controlled = true;
        return original.call(this,script,raw => {
          if (mode === 'dropCallback') return;
          if (mode === 'redeliver') duplicateReceipt = qa.host(script).then(other => raw === other);
          callback(raw);
          if (mode === 'duplicateCallback') callback(raw);
        });
      }
      return original.call(this,script,callback);
    };
    try {
      const cancel = mode === 'cancelInit' || mode === 'cancelMid';
      const config = {label,expectedLayers:2};
      if (cancel) config.cancelAfter = mode === 'cancelInit' ? 0 : 1;
      else config.verifyFiles = pixels;
      const run = await qa.analyze(config);
      row.analysis = 'analysis-' + label + '.json';
      row.pngFrames = run.frames.length;
      row.cancelAt = run.cancelAt;
      row.pixelHashes = run.verification;
      row.wallMs = run.analysisWallMs;
      qa.assert(run.status === 'PASS',run.error || run.cleanupError || 'Panel job failed');
      const panel = trace(panelId,'panel'), created = panel.filter(e => e.event === 'task.created').pop();
      qa.assert(created && !ids.has(created.taskId),'Missing/duplicate taskId');
      row.panelId = panelId; row.taskId = created.taskId;
      ids.add(row.taskId); panelIds.add(panelId);
      const client = panel.filter(e => e.taskId === row.taskId);
      const server = trace(panelId,'host').filter(e => e.taskId === row.taskId);
      const count = (records,event) => records.filter(e => e.event === event).length;
      const starts = server.filter(e => e.event === 'render.started');
      const ends = server.filter(e => e.event === 'render.ended');
      row.actualRenderCount = starts.length;
      row.hostSteps = server.filter(e => e.event === 'host.started' && e.method === 'step').length;
      row.recovered = count(client,'response.recovered');
      row.ignored = count(client,'callback.ignored');
      row.requestIds = client.filter(e => e.event === 'request.sent').map(e => e.requestId);
      row.taskState = client.find(e => e.event === 'task.end')?.state;
      qa.assert(starts.length === run.frames.length && starts.length === ends.length && starts.length === row.hostSteps &&
        starts.every((s,i) => ends[i].requestId === s.requestId && ends[i].frame === s.frame && ends[i].state === 'returned'),
        'Physical render begin/end or request count differs from actual PNG count');
      qa.assert(new Set(starts.map(s => s.requestId)).size === starts.length &&
        new Set(row.requestIds).size === row.requestIds.length,'Duplicate frame or request');
      for (const id of row.requestIds) {
        qa.assert(client.filter(r => r.requestId === id && r.event === 'promise.resolved').length === 1 &&
          server.filter(r => r.requestId === id && r.event === 'host.returned').length === 1,
          'Request lifecycle incomplete: ' + id);
      }
      qa.assert(!count(client,'host.trace.failed') && row.taskState === (cancel ? 'cancelled' : 'completed'),'Unexpected terminal state');
      if (cancel) {
        qa.assert(count(client,'task.cancel') === 1 && run.cancelClicked,'No cancellation receipt');
        if (mode === 'cancelInit') qa.assert(row.pngFrames === 0 && row.cancelAt === 0,'Initialization cancellation rendered');
        else qa.assert(row.pngFrames >= 1 && row.pngFrames < 3 && row.cancelAt === 1,'Mid-analysis cancel did not stop');
      } else qa.assert(row.pngFrames === 3 && count(client,'analysis.returned') === 1,'Incomplete result');
      if (mode === 'dropCallback') qa.assert(controlled && row.recovered === 1 && count(client,'request.status.received') === 1,
        'No recovery from explicitly dropped step callback');
      else qa.assert(row.recovered === 0,'Unexpected receipt recovery');
      if (mode === 'duplicateCallback') qa.assert(controlled && row.ignored === 1,'Duplicate callback reached the analysis');
      if (mode === 'redeliver') {
        row.identicalReceipt = await duplicateReceipt;
        qa.assert(controlled && row.identicalReceipt,'Redelivery did not return original receipt');
      }
      qa.assert(!run.cleanup.pending && !run.cleanup.residualPaths.length,'Production session or PNG remains');
      row.status = 'PASS';
    } catch (e) { row.error = String(e); report.errors.push(label + ': ' + e); }
    finally { CSInterface.prototype.evalScript = original; save(); }
  }
  try {
    await api('setup');
    const modes = ['normal','cancelInit','recovery','cancelMid','recovery','dropCallback','duplicateCallback','redeliver'];
    for (let n=1;n<=22;n++) await round(n,modes[n-1] || 'normal');
    report.completed = report.rounds.filter(r => r.taskState === 'completed' && r.status === 'PASS').length;
    report.cancelled = report.rounds.filter(r => r.taskState === 'cancelled' && r.status === 'PASS').length;
    qa.assert(report.completed === 20 && report.cancelled === 2 && ids.size === 22,'Expected 20 completions and two controlled cancellations');
  } catch (e) { report.errors.push(String(e)); }
  finally {
    try {
      await api('cleanup');
      for (const file of qa.fs.readdirSync(qa.dir).filter(f => /^opening-\d+\.json$/.test(f))) {
        const opening = JSON.parse(qa.fs.readFileSync(qa.path.join(qa.dir,file),'utf8'));
        panelIds.add(opening.handshake.taskId);
      }
      for (const side of ['host','panel']) {
        const rows = [...panelIds].flatMap(p => trace(p,side).filter(e => ids.has(e.taskId) || e.taskId === p));
        qa.fs.writeFileSync(qa.path.join(qa.dir,'communication-' + side + '.jsonl'),rows.map(e => JSON.stringify(e)).join('\n') + '\n');
      }
    } catch (e) { report.errors.push('Cleanup / trace export: ' + e); }
    report.status = report.errors.length ? 'FAIL' : 'PASS'; save();
  }
  return report;
};
