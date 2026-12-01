// Runs inside the ordinary packaged CEP panel's QA copy, against AE render PNGs.
window.runPixelTraceReliability = async function (qa) {
  const api = (method, args = []) => qa.fixture('PixelTraceReliability', method, args);
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const check = qa.assert;
  const sha = bytes => qa.require('crypto').createHash('sha256').update(bytes).digest('hex');
  const scratch = qa.path.join(qa.dir, 'fixture.aep');
  const tempDir = await qa.host('Folder.temp.fsName');
  const dirs = () => qa.fs.readdirSync(tempDir).filter(n => /^__PIXELTRACE_TMP__\d+_\d+$/.test(n)).sort();
  const report = {status:'RUNNING', rounds:[], cases:{}, errors:[], scratchHashBefore:sha(qa.fs.readFileSync(scratch))};
  const inventoryBefore = await api('inventory');
  const diskBefore = dirs();
  let fixture, reference;
  const save = () => qa.checkpoint('reliability', report);

  function inspectFrames(frames) {
    check(frames.length === 3 && frames[0].layerId === null && frames[1].layerId === fixture.visible &&
      frames[2].layerId === fixture.occluded, 'Expected baseline, visible layer, then occluded layer.');
    const images = frames.map(f => {
      const image = qa.codec.read(qa.fs.readFileSync(f.evidencePath), {checkCRC:true});
      check(image.width === 320 && image.height === 180 && image.colorType === 6 && image.depth === 8, 'Expected native RGBA8.');
      return image.data;
    });
    const hashes = images.map(sha);
    check(hashes[0] === hashes[2] && hashes[0] !== hashes[1], 'Occluded layer or visible layer has unexpected pixels.');
    if (reference) check(eq(hashes, reference), 'Repeated render differs from initial RGBA hashes.');
    let changed = 0, peak = 0, sum = 0, wrongFootprint = 0;
    const [full, removed] = images;
    for (let y = 0; y < 180; y++) for (let x = 0; x < 320; x++) {
      const start = (y*320 + x)*4;
      let local = 0;
      for (let c = 0; c < 4; c++) {
        const delta = Math.abs(full[start+c] - removed[start+c]);
        local = Math.max(local,delta);
        sum += delta;
      }
      peak = Math.max(peak,local);
      if (local > 8) changed++;
      const inside = x >= 128 && x < 192 && y >= 66 && y < 114;
      if (inside ? local <= 8 : local !== 0) wrongFootprint++;
    }
    check(changed === 64 * 48 && wrongFootprint === 0, 'Visible removal changed an unexpected footprint.');
    reference = hashes;
    const center = (90*320 + 160)*4;
    return {hashes,changed,peak,mean:sum/(320*180*4),wrongFootprint,
      baselineCenter:Array.from(full.slice(center,center+4)),ablatedCenter:Array.from(removed.slice(center,center+4))};
  }

  async function analyze(label, options = {}) {
    const before = await api('snapshot'), disk = dirs();
    const row = {label,status:'FAIL',errors:[]};
    try {
      const result = await qa.analyze({label,expectedLayers:2,...options,
        ...(options.expectedError ? {} : {verifyFiles:frames => { row.pixels = inspectFrames(frames); }})});
      row.analysis = result;
      check(result.status === 'PASS', result.error || 'Panel analysis failed.');
      if (options.expectedError) {
        if (options.cancelAfter) {
          const n = result.frames.length;
          check(result.cancelClicked && n >= options.cancelAfter && n <= options.cancelAfter + 1 && n < 3,
            'Cancellation failed to stop after the current in-flight render.');
        } else check(result.frames.length === 0, 'Rejected job rendered a frame.');
      } else {
        check(row.pixels, 'Missing pixel verification.');
        const r = result.ranking;
        check(r.length === 2 && r[0].id === fixture.visible && r[1].id === fixture.occluded &&
          Number(r[0].mean) === +row.pixels.mean.toFixed(2) && Number(r[0].percent) === +(100*row.pixels.changed/(320*180)).toFixed(1) &&
          Number(r[0].peak) === row.pixels.peak && Number(r[1].percent) === 0 && Number(r[1].mean) === 0 && Number(r[1].peak) === 0,
          'Panel global coverage/mean/peak disagrees with the actual RGBA pixels.');
        const observed = (result.progress || []).map(s => Number(s.done));
        row.progressSequence = observed.filter((value,i) => i === 0 || value !== observed[i-1]);
        check(eq(row.progressSequence,[0,1,2,3]) && result.progress.every(s => Number(s.total) === 3 &&
          s.text === '完成 ' + s.done + '/3 · 剩余 ' + (3 - s.done)),
          'Progress did not present 0/3, 1/3, 2/3 and 3/3 in order.');
      }
    } catch (e) { row.errors.push(String(e)); }
    try {
      const after = await api('snapshot');
      row.sourceAndQueueMatch = eq(before,after);
      row.queueAfter = after.queue;
      row.tempItemsAfter = after.tempItems;
      row.newTempDirs = dirs().filter(n => !disk.includes(n));
      row.pending = await qa.fixture('PixelTrace','pending',[]);
      row.sourcePathResidue = (row.analysis?.frames || []).map(f => f.sourcePath).filter(p =>
        p && (qa.fs.existsSync(p) || qa.fs.existsSync(qa.path.dirname(p))));
      check(row.sourceAndQueueMatch && !row.tempItemsAfter.length && !row.newTempDirs.length &&
        !row.pending && !row.sourcePathResidue.length, 'Source / queue / temporary resource check failed.');
    } catch (e) { row.errors.push(String(e)); }
    if (!row.errors.length) row.status = 'PASS';
    else report.errors.push(label + ': ' + row.errors.join(' | '));
    return row;
  }

  async function tab(text) {
    const button = Array.from(document.querySelectorAll('.mobile-tabs button')).find(el => el.textContent.trim() === text);
    if (button && button.offsetWidth) { button.click(); await qa.sleep(70); }
  }
  const buttonAt = (selector, text) => Array.from(document.querySelectorAll(selector)).find(el => el.textContent.trim() === text);
  async function replay(row) {
    check(row?.pixels && row.analysis?.status === 'PASS', 'No complete analysis available for UX check.');
    const calls = qa.stepCount();
    await tab('图层');
    const layers = Array.from(document.querySelectorAll('.layer-row')).map(el => ({
      name:el.querySelector('.layer-name').textContent, state:el.querySelector('.row-state').textContent, disabled:el.disabled,
    }));
    const absent = layers.find(l => l.name === 'Reliability unselected'), zero = layers.find(l => l.name === 'Reliability occluded');
    check(absent?.disabled && absent.state === '未分析' && !zero?.disabled && zero.state === '已分析', 'Unanalyzed and measured-zero states are not distinct.');
    await tab('影响排序');
    check(!document.querySelector('.rank-row[data-layer-id="' + fixture.unselected + '"]') &&
      Number.parseFloat(document.querySelector('.rank-row[data-layer-id="' + fixture.occluded + '"] [data-metric=ratio]').textContent) === 0,
      'Unanalyzed/zero ranking mismatch.');
    await tab('图层');
    const visibleLayer = Array.from(document.querySelectorAll('.layer-row')).find(el => el.querySelector('.layer-name').textContent === 'Reliability visible');
    visibleLayer.click();
    await tab('画面'); await qa.sleep(80);
    const mode = text => buttonAt('[aria-label="预览模式"] button', text);
    const preview = document.querySelector('.pt-viewer-image canvas');
    const sample = () => Array.from(preview.getContext('2d').getImageData(160,90,1,1).data);
    const samples = [];
    for (const name of ['原图','消融后','差异图','热力叠加','原图']) {
      mode(name).click(); await qa.sleep(75);
      const readout = {name,rgba:sample()};
      if (name === '热力叠加') {
        const overlay = document.querySelector('.pt-viewer-image canvas[aria-hidden=true]');
        readout.heatAlpha = overlay.getContext('2d').getImageData(160,90,1,1).data[3];
      }
      samples.push(readout);
    }
    const p = row.pixels;
    check(eq(samples[0].rgba,p.baselineCenter) && eq(samples[1].rgba,p.ablatedCenter) &&
      eq(samples[2].rgba,[p.peak,p.peak,p.peak,255]) && samples[3].heatAlpha === p.peak &&
      eq(samples[4].rgba,p.baselineCenter), 'Repeated preview did not match captured pixels.');
    const radius = document.querySelector('[aria-label="探针半径"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(radius,'0');
    radius.dispatchEvent(new Event('input',{bubbles:true}));
    await qa.sleep(80);
    await tab('影响排序');
    buttonAt('[aria-label="影响范围"] button','局部区域').click(); await qa.sleep(80);
    const detail = document.querySelector('.impact-detail p').textContent;
    const local = document.querySelector('.rank-row[data-layer-id="' + fixture.visible + '"] [data-metric=ratio]').textContent;
    check(local === '100.0%' && /1\s*\/\s*1\s*像素/.test(detail), 'Single-pixel local replay did not update.');
    buttonAt('[aria-label="影响范围"] button','全画面').click(); await qa.sleep(80);
    const global = document.querySelector('.rank-row[data-layer-id="' + fixture.visible + '"] [data-metric=ratio]').textContent;
    const extraSteps = qa.stepCount() - calls;
    check(global === '5.3%' && extraSteps === 0, 'Revisiting results rendered additional frames or changed coverage.');
    return {layers,zeroRanked:true,unselectedRanked:false,samples,local,global,detail,additionalRenders:extraSteps};
  }

  async function test(label,fn) {
    try { report.cases[label] = {status:'PASS',...await fn()}; }
    catch (e) { report.cases[label] = {status:'FAIL',error:String(e)}; report.errors.push(label + ': ' + String(e)); }
    await save();
  }
  async function expressionGuard() {
    const invoke = (mode,source) => api('expressionCase',source === undefined ? [mode] : [mode,source]);
    const cases = [
      ['effect','100-effect("PixelTrace QA zero")(1)',true],
      ['textSelector','false ? text.animator("A").selector("S").amount : value',true],
      ['thisCompLayer','thisComp.layer("Reliability unselected").transform.opacity',true],
      ['thisCompName','false ? thisComp.name.length : value',false],
      ['thisCompId','false ? thisComp.id : value',false],
      ['otherComp','false ? comp("PixelTrace reliability").width : value',false],
      ['random','false ? random(0,100) : value',true],
      ['gaussRandom','false ? gaussRandom(0,100) : value',true],
      ['wiggle','false ? wiggle(4,5) : value',true],
      ['seedRandom','false ? seedRandom(4,true) : value',true],
    ];
    const row = {status:'FAIL',cases:[],errors:[]};
    try {
      await invoke('open');
      for (const [name,source,allow] of cases) {
        const entry = {name,source,expected:allow?'render':'block',status:'FAIL'};
        row.cases.push(entry);
        try {
          entry.before = await invoke('set',source);
          check(entry.before.enabled && !entry.before.error && entry.before.evaluated === 100 && entry.before.source === source,
            'Native AE expression was not active, valid and evaluating to 100');
          const options = allow ? {} : {expectedError:/表达式依赖合成身份、跨合成引用.*Reliability visible/};
          entry.panel = await analyze('reliability.expression.' + name,options);
          entry.after = await invoke('read');
          check(eq(entry.before,entry.after), 'Panel modified the original expression');
          check(entry.panel.status === 'PASS',entry.panel.errors.join(' | '));
          if (allow) check(entry.panel.analysis.warnings.some(w => w.includes('合成使用表达式')),
            'Panel did not report the active expression');
          if (['random','gaussRandom','wiggle','seedRandom'].includes(name))
            check(entry.panel.analysis.warnings.some(w => w.includes('按当前帧条件验证')), 'Missing conditional pixel checks');
          entry.status = 'PASS';
        } catch (e) { entry.error = String(e); row.errors.push(name + ': ' + e); }
        qa.checkpoint('expression-guard-evidence',row);
      }
    } catch (e) { row.errors.push(String(e)); }
    finally {
      try {
        row.afterCleanup = await invoke('close');
        check(!row.afterCleanup.enabled && !row.afterCleanup.sliderPresent && !row.afterCleanup.source &&
          !row.afterCleanup.error && row.afterCleanup.evaluated === 100, 'Expression fixture cleanup failed');
      } catch (e) { row.errors.push('Cleanup: ' + e); }
    }
    row.status = row.errors.length ? 'FAIL':'PASS';
    if (row.errors.length) report.errors.push('expressionGuard: ' + row.errors.join(' | '));
    qa.checkpoint('expression-guard-evidence',row);
    return row;
  }
  async function completedQueue(controlRun) {
    const folder = qa.path.join(qa.dir,'reliability-done-queue');
    const held = qa.path.join(folder,'held-history.png');
    const row = {status:'FAIL',errors:[],folder};
    const record = () => qa.checkpoint('completed-queue-evidence',row);
    const evidence = file => {
      check(qa.path.dirname(file) === folder, 'Unexpected native test target');
      if (!qa.fs.existsSync(file)) return null;
      const stat = qa.fs.lstatSync(file);
      check(stat.isFile() && !stat.isSymbolicLink(), 'Unexpected native test file type');
      return {sha256:sha(qa.fs.readFileSync(file)),mtimeMs:stat.mtimeMs,bytes:stat.size};
    };
    const observe = async () => ({history:await api('doneQueue',['inspect']),
      originalPath:row.nativeHistory.file,original:evidence(row.nativeHistory.file),held:evidence(held)});
    let ownedFolder = false;
    try {
      const template = controlRun?.analysis?.frames[0]?.template;
      check(typeof template === 'string' && template.length, 'No native PNG template from clean-queue control');
      qa.fs.mkdirSync(folder);
      ownedFolder = true;
      row.nativeHistory = await api('doneQueue',['history',template]);
      const file = row.nativeHistory.file;
      row.before = {history:row.nativeHistory.history,path:file,output:evidence(file)};
      check(row.before.history.isDone && row.before.output?.bytes > 0, 'Historical native output did not finish');
      check(!qa.fs.existsSync(held), 'Held output already exists');
      qa.fs.renameSync(file,held);
      row.heldBefore = await observe();
      check(!row.heldBefore.original && eq(row.before.output,row.heldBefore.held), 'Failed to protect historical output');
      record();
      row.secondNative = await api('doneQueue',['control',template]);
      row.secondNative.outputEvidence = evidence(row.secondNative.file);
      row.afterNative = await observe();
      check(row.secondNative.native.isDone && row.secondNative.outputEvidence?.bytes > 0 &&
        eq(row.before.history,row.afterNative.history) && eq(row.before.output,row.afterNative.held) &&
        !row.afterNative.original, 'Native second job changed the completed entry or recreated its target');
      record();
      row.panel = await analyze('reliability.completedQueue');
      row.afterPanel = await observe();
      check(eq(row.before.history,row.afterPanel.history) && eq(row.before.output,row.afterPanel.held) &&
        !row.afterPanel.original, 'Product analysis changed completed entry/output or recreated its target');
      check(row.panel.status === 'PASS', row.panel.errors.join(' | '));
    } catch (e) { row.errors.push(String(e)); }
    finally {
      try {
        row.queueAfterRemoval = await api('doneQueue',['remove']);
        check(row.queueAfterRemoval.length === 0, 'Native queue fixture remained');
        if (ownedFolder) {
          const names = qa.fs.readdirSync(folder);
          check(names.every(n => /^(?:held-history|(?:history|control)_\d+)\.png$/i.test(n) &&
            evidence(qa.path.join(folder,n))), 'Unknown entry retained in native output folder');
          for (const n of names) qa.fs.unlinkSync(qa.path.join(folder,n));
          qa.fs.rmdirSync(folder);
          row.outputFolderRemoved = !qa.fs.existsSync(folder);
        }
      } catch (e) { row.errors.push('Cleanup: ' + e); }
      if (row.errors.length) report.errors.push('completedQueue: ' + row.errors.join(' | '));
      else row.status = 'PASS';
      record();
    }
    return row;
  }
  try {
    fixture = await api('setup');
    report.fixture = fixture;
    report.initial = await api('snapshot');
    if (await qa.host('$.getenv("PIXELTRACE_QA_EXPRESSIONS_ONLY") || ""') === '1') {
      report.scope = 'expressionGuardOnly';
      await test('expressionGuard',expressionGuard);
      return report;
    }
    if (await qa.host('$.getenv("PIXELTRACE_QA_DONE_ONLY") || ""') === '1') {
      report.scope = 'completedQueueOnly';
      await test('cleanQueueControl',() => analyze('reliability.cleanQueueControl'));
      await test('completedQueue',() => completedQueue(report.cases.cleanQueueControl));
      return report;
    }
    qa.stage('reliability.baseline.idle'); await qa.sleep(1400);
    for (let n=1;n<=10;n++) {
      const label = 'reliability.round' + String(n).padStart(2,'0');
      const row = await analyze(label);
      report.rounds.push(row);
      qa.stage(label + '.idle');
      await qa.sleep(1400);
      await save();
    }
    await test('resultReplay',() => replay(report.rounds[report.rounds.length-1]));
    await test('cancel',() => analyze('reliability.cancel',{cancelAfter:1,expectedError:/取消/}));
    await test('afterCancel',() => analyze('reliability.afterCancel'));
    await test('existingQueue',async () => {
      const armed = await api('queue',['create']);
      try {
        const blocked = await analyze('reliability.queued',{expectedError:/渲染队列.*任务/});
        const disabled = await api('queue',['disable']);
        const accepted = await analyze('reliability.disabledQueue');
        const actualOutput = armed[0].outputs[0];
        const producedFile = qa.fs.existsSync(actualOutput) || qa.fs.readdirSync(qa.dir).some(n => n.startsWith('reliability-queue-sentinel.'));
        check(!producedFile && blocked.status === 'PASS' && accepted.status === 'PASS', 'Queue sentinel protection failed.');
        return {armed,blocked,disabled,accepted,producedFile};
      } finally { await api('queue',['remove']); }
    });
    await test('completedQueue',() => completedQueue(report.rounds[0]));
    await test('expressionGuard',expressionGuard);
    await test('unsupportedProxy',async () => {
      await api('proxy',[true]);
      try { return await analyze('reliability.proxy',{expectedError:/代理/}); }
      finally { await api('proxy',[false]); }
    });
    await test('finalRecovery',() => analyze('reliability.finalRecovery'));
  } catch (e) { report.errors.push(String(e)); }
  finally {
    try {
      const after = await api('cleanup');
      report.fixtureRemoved = eq(after,inventoryBefore);
      report.residualDirs = dirs().filter(n => !diskBefore.includes(n));
      report.scratchHashAfter = sha(qa.fs.readFileSync(scratch));
      check(report.fixtureRemoved && !report.residualDirs.length && report.scratchHashAfter === report.scratchHashBefore,
        'Final fixture cleanup or scratch file integrity failed.');
    } catch (e) { report.errors.push(String(e)); }
    report.status = report.errors.length ? 'FAIL' : 'PASS';
    await save();
  }
  return report;
};
