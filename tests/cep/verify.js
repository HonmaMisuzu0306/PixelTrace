// Loaded only in the test copy of the packaged panel, after the production bundle.
(async function () {
  const cs = new CSInterface();
  const host = expr => new Promise(resolve => cs.evalScript(expr, resolve));
  const dir = await host('$.getenv("PIXELTRACE_CEP_ACCEPTANCE") || ""');
  if (!dir || dir === 'EvalScript error.') return;
  const fs = window.cep_node.require('fs');
  const path = window.cep_node.require('path');
  const file = name => path.join(dir, name);
  if (!fs.existsSync(file('launch.marker'))) return;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const report = {status: 'FAIL', events: [], frames: []};
  // Observe real host responses before the production client removes the files.
  // The original bridge is called unchanged, and the callback receives its exact response.
  const originalEval = CSInterface.prototype.evalScript;
  const names = new Map();
  const codec = window.cep_node.require(cs.getSystemPath('extension') + '/node_modules/pngjs/lib/png-sync.js');
  // Archive only the real fixture's rendered UI. The offline capture utility
  // rasterizes these states at documentation sizes without inventing host data.
  function archiveView(name) {
    const root = document.querySelector('.pt-app'), clone = root.cloneNode(true);
    const live = root.querySelectorAll('input,select,canvas,img'), copies = clone.querySelectorAll('input,select,canvas,img');
    const canvas = [];
    live.forEach((node,i) => {
      const target = copies[i];
      if (node.tagName === 'INPUT') {
        target.setAttribute('value',node.value);
        target.toggleAttribute('checked',node.checked);
      } else if (node.tagName === 'SELECT') {
        [...target.options].forEach((o,j) => o.toggleAttribute('selected',node.options[j].selected));
      } else if (node.tagName === 'CANVAS') {
        canvas.push(node.toDataURL('image/png'));
      } else {
        const asset = node.getAttribute('src');
        if (!/^\.\/brand\/(logo|welcome)\.png$/.test(asset)) throw Error('Unexpected image asset in archive');
        target.src = 'data:image/png;base64,' + fs.readFileSync(path.join(cs.getSystemPath('extension'),asset)).toString('base64');
      }
    });
    const destination = file('views');
    fs.mkdirSync(destination,{recursive:true});
    fs.writeFileSync(path.join(destination,'panel.css'),fs.readFileSync(path.join(cs.getSystemPath('extension'),'panel.css')));
    fs.writeFileSync(path.join(destination,name+'.json'),JSON.stringify({
      capturedAt:new Date().toISOString(), width:innerWidth, height:innerHeight, html:clone.outerHTML, canvas,
    }));
    if (['welcome','workspace','heatmap'].includes(name)) {
      const req=window.cep_node.require, proc=req('process');
      if (proc.env.PIXELTRACE_QA_CAPTURE_SCRIPT && proc.env.PIXELTRACE_QA_CAPTURE_PY) {
        const result=req('child_process').spawnSync(proc.env.PIXELTRACE_QA_CAPTURE_PY,
          ['-B',proc.env.PIXELTRACE_QA_CAPTURE_SCRIPT,dir,name,String(proc.pid),String(innerWidth),String(innerHeight)],
          {timeout:8000,windowsHide:true,encoding:'utf8'});
        if (result.status!==0) fs.writeFileSync(path.join(destination,name+'-native-capture.txt'),
          String(result.error || result.stderr || result.status));
      }
    }
  }
  let capture = {directory:'actual', frames:report.frames};
  let stepCalls = 0;
  CSInterface.prototype.evalScript = function (expr, callback) {
    if (expr.startsWith('PixelTrace.call("step"')) stepCalls++;
    return originalEval.call(this, expr, function (raw) {
      try {
        if (expr.startsWith('PixelTrace.call(')) {
          const reply = JSON.parse(raw);
          if (reply.ok && expr.startsWith('PixelTrace.call("inspect"') && reply.value?.layers?.length === 5 &&
              reply.value.layers.every(layer => layer.selected)) fs.writeFileSync(file('inspect.json'), JSON.stringify(reply.value,null,2));
          if (reply.ok && reply.value?.layers) reply.value.layers.forEach(l => names.set(l.id, l.name));
          if (reply.ok && expr.startsWith('PixelTrace.call("step"')) {
            const r = reply.value;
            const name = r.layerId === null ? 'baseline' : names.get(r.layerId);
            const frameBytes = fs.readFileSync(r.path);
            fs.mkdirSync(file(capture.directory), {recursive:true});
            fs.writeFileSync(file(capture.directory + '/' + name + '.png'), frameBytes);
            const actual = codec.read(frameBytes, {checkCRC:true});
            const expected = codec.read(fs.readFileSync(file('reference/' + name + '.png')), {checkCRC:true});
            capture.frames.push({name,backend:r.backend || 'renderQueue',width:actual.width,height:actual.height,
              identicalRGBA:actual.width === expected.width && actual.height === expected.height && actual.data.equals(expected.data)});
          }
        }
      } catch (e) { report.observerError = String(e); }
      callback(raw);
    });
  };
  const note = text => { report.events.push(text); fs.writeFileSync(file('events.txt'), report.events.join('\n')); };
  async function waitFor(test, label, ms = 18000) {
    const until = Date.now() + ms;
    while (Date.now() < until) { const found = test(); if (found) return found; await sleep(120); }
    throw Error('Timed out: ' + label);
  }
  function check(condition, message) { if (!condition) throw Error(message); }
  function metricsFor(region, threshold) {
    const read = name => codec.read(fs.readFileSync(file(capture.directory + '/' + name + '.png')), {checkCRC:true});
    const before = read('baseline');
    const [left, top, width, height] = region;
    const expected = new Map();
    for (const {name} of capture.frames.filter(frame => frame.name !== 'baseline')) {
      const after = read(name), bins = Array(8).fill(0);
      let changed = 0, sum = 0, peak = 0;
      for (let y = top; y < top + height; y++) {
        for (let x = left; x < left + width; x++) {
          const offset = (y * before.width + x) * 4;
          let maximum = 0;
          for (let channel = 0; channel < 4; channel++) {
            const delta = Math.abs(before.data[offset + channel] - after.data[offset + channel]);
            sum += delta;
            maximum = Math.max(maximum, delta);
          }
          if (maximum > threshold) changed++;
          peak = Math.max(peak, maximum);
          bins[maximum >>> 5]++;
        }
      }
      expected.set(name, {pct:100 * changed / (width * height), mean:sum / (4 * width * height), peak, bins});
    }
    return expected;
  }
  function checkChart(panel, expected, sort) {
    const rows = [...panel.querySelectorAll('.rank-row[data-layer-id]')];
    check(rows.length === expected.size, 'Chart row count disagrees with completed ablations');
    let previous = Infinity, rail;
    const values = {};
    for (const row of rows) {
      const name = row.querySelector('.rank-label strong').textContent;
      const metrics = expected.get(name);
      check(metrics && !Object.hasOwn(values, name) && names.get(Number(row.dataset.layerId)) === name,
        'Duplicate or incorrect chart layer identity: ' + name);
      const pct = metrics.pct;
      const label = pct > 0 && pct < 0.1 ? '<0.1%' : pct > 99.9 && pct < 100 ? '>99.9%' : pct.toFixed(1) + '%';
      const read = field => row.querySelector('[data-metric="' + field + '"]').textContent.trim();
      check(read('ratio') === label && Number(read('mad')) === +metrics.mean.toFixed(2) &&
        Number(read('max')) === metrics.peak, 'Chart numbers differ from real PNGs: ' + name);
      const track = row.querySelector('.impact-track').getBoundingClientRect();
      const bar = row.querySelector('.impact-fill').getBoundingClientRect();
      check(track.width > 0 && track.height > 0 && Math.abs(bar.width - track.width * pct / 100) <= 0.12 &&
        (pct !== 0 || bar.width === 0), 'Wrong bar length: ' + name + ' (' + pct + '%)');
      check(!rail || (Math.abs(rail.left - track.left) < 0.1 && Math.abs(rail.width - track.width) < 0.1),
        'Chart bars must share a zero point and full scale');
      rail = track;
      const score = sort === 'coverage' ? pct : metrics.mean;
      check(score <= previous, 'Chart rows are out of order: ' + sort);
      previous = score;
      values[name] = {label, barPx:bar.width, trackPx:track.width};
    }
    return values;
  }
  async function setThreshold(input, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(value));
    input.dispatchEvent(new Event('input', {bubbles:true}));
    await sleep(110);
  }
  async function openTab(name) {
    const tab = [...document.querySelectorAll('.mobile-tabs button')].find(button => button.textContent.trim() === name);
    if (tab && tab.offsetWidth) { tab.click(); await sleep(110); }
  }
  function checkBins(panel, expected) {
    const bins = [...panel.querySelectorAll('[data-bin]')];
    const total = expected.reduce((sum, value) => sum + value, 0);
    check(bins.length === 8 && bins.every((el, i) => {
      if (+el.dataset.bin !== i || !el.hasAttribute('data-count') || +el.dataset.count !== expected[i]) return false;
      const column = el.getBoundingClientRect(), fill = el.querySelector('i').getBoundingClientRect();
      return column.height > 0 && Math.abs(fill.height - el.clientHeight * expected[i] / total) <= 1 &&
        (expected[i] !== 0 || fill.height === 0);
    }), 'Histogram counts or bar heights differ from real PNG peak deltas');
    return bins.map(el => +el.dataset.count);
  }
  try {
    note('Loaded packaged panel in CEP');
    const fixture = JSON.stringify(file('fixture.aep'));
    const timer = setInterval(async () => {
      if (!fs.existsSync(file('stop'))) return;
      clearInterval(timer);
      const close = '(function(){if(!app.project.file||app.project.file.fsName!==File('+fixture+').fsName)return false;app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);return !app.project.file && app.project.numItems===0;})()';
      if (await host(close) === 'true') fs.writeFileSync(file('closed'),'fixture closed');
      else fs.writeFileSync(file('refused'),'A different project is active');
    }, 200);
    const guarded = '(function(){if(!app.project.file || app.project.file.fsName!==File('+fixture+').fsName) return "Wrong project";for(var i=1;i<=app.project.numItems;i++){var comp=app.project.item(i);if(comp instanceof CompItem && comp.name==="PixelTrace verification" && comp.numLayers===5){comp.openInViewer();for(var j=1;j<=5;j++)comp.layer(j).selected=true;return app.version;}}return "Wrong fixture";})()';
    let ready;
    const openDeadline = Date.now() + 15000;
    do {
      ready = await host(guarded);
      if (ready !== 'Wrong project' && ready !== 'Wrong fixture') break;
      await sleep(250);
    } while (Date.now() < openDeadline);
    if (!/^\d+\./.test(ready)) throw Error('Normal GUI fixture failed its identity check: '+ready);
    fs.writeFileSync(file('ready'), ready);
    const get = id => document.querySelector('[data-testid="' + id + '"]');
    await waitFor(() => get('refresh') && !get('refresh').disabled, 'refresh control');
    get('refresh').click();
    await waitFor(() => get('analyze') && !get('analyze').disabled && document.body.innerText.includes('PixelTrace verification'), 'live composition');
    document.querySelector('.guide-link').click(); await sleep(120);
    archiveView('welcome');
    get('welcome-done').click(); await sleep(100);
    const scope = document.getElementById('scope');
    if (!scope || scope.value !== 'selected') throw Error('Unexpected default analysis scope');
    scope.value = 'all'; scope.dispatchEvent(new Event('change', {bubbles:true}));
    await sleep(100);
    get('analyze').click();
    const confirm = await waitFor(() => document.querySelector('[role=dialog]'), 'all-layers confirmation');
    if (!confirm.textContent.includes('6 帧')) throw Error('Missing render estimate');
    confirm.querySelector('button').click();
    scope.value = 'selected'; scope.dispatchEvent(new Event('change', {bubbles:true}));
    await sleep(100);
    note('Read real composition and selection; confirmed all-layer estimate before render');
    const started = Date.now();
    get('analyze').click();
    await waitFor(() => {
      const error = document.querySelector('[role=alert]');
      if (error) throw Error(error.textContent);
      return get('analysis-done');
    }, 'render, decode and cleanup', 60000);
    if(report.observerError || report.frames.length !== 6 || report.frames.some(f => !f.identicalRGBA)) {
      throw Error(report.observerError || 'Production RGBA samples differ from the six Render Queue references');
    }
    report.panelAnalysisMs = Date.now() - started;
    const ranking = await waitFor(() => get('ranking'), 'influence ranking');
    const preview = document.querySelector('canvas');
    if (!preview || preview.width !== 320 || preview.height !== 180) throw Error('No native-size preview');
    archiveView('workspace');
    // Narrow/floating CEP panels use separate tabs. Make the ranking visible before reading it.
    await openTab('影响排序');
    report.ranking = ranking.textContent;
    const center = [158, 88, 5, 5], full = [0, 0, 320, 180];
    const local = metricsFor(center, 8), global = metricsFor(full, 8);
    const switches = ranking.querySelectorAll('[aria-label="影响范围"] button');
    const threshold = ranking.querySelector('input[type=number]'), sort = ranking.querySelector('#rank-sort');
    check(switches.length === 2 && switches[0].getAttribute('aria-pressed') === 'true' && threshold.value === '8' &&
      sort.value === 'mad', 'Unexpected chart defaults');
    report.chart = {local:checkChart(ranking, local, 'mad')};
    switches[1].click(); await sleep(120);
    report.chart.global = checkChart(ranking, global, 'mad');
    sort.value = 'coverage'; sort.dispatchEvent(new Event('change', {bubbles:true})); await sleep(120);
    report.chart.coverageOrder = Object.keys(checkChart(ranking, global, 'coverage'));
    sort.value = 'mad'; sort.dispatchEvent(new Event('change', {bubbles:true})); await sleep(120);
    checkChart(ranking, global, 'mad');
    const row = [...ranking.querySelectorAll('.rank-row')].find(el => el.querySelector('.rank-label strong').textContent === 'Shape');
    check(row && !row.disabled, 'Shape row not interactive');
    row.click();
    let selected = '';
    for(let i=0;i<20;i++) {
      selected = await host('app.project.activeItem.selectedLayers.length == 1 ? app.project.activeItem.selectedLayers[0].name : ""');
      if(selected === 'Shape') break;
      await sleep(150);
    }
    if (selected !== 'Shape') throw Error('Original Shape was not uniquely selected');
    report.located = selected;
    const histogram = ranking.querySelector('[data-testid="peak-histogram-toggle"]');
    check(histogram && !ranking.querySelector('[data-bin]'), 'Expected a collapsed histogram');
    histogram.click(); await sleep(120);
    report.chart.globalShapeBins = checkBins(ranking, global.get('Shape').bins);
    const interval = ranking.querySelector('[data-bin="5"]');
    interval.click(); await sleep(100);
    check(interval.getAttribute('aria-pressed') === 'true' &&
      ranking.querySelector('.hist-readout').textContent.includes(global.get('Shape').bins[5].toLocaleString() + ' 像素'),
      'Selecting a histogram bin did not reveal its pixel count');
    archiveView('ranking');
    await setThreshold(threshold, 255);
    report.chart.threshold255 = checkChart(ranking, metricsFor(full, 255), 'mad');
    checkBins(ranking, global.get('Shape').bins);
    await setThreshold(threshold, 8);
    checkChart(ranking, global, 'mad');
    switches[0].click(); await sleep(100);
    checkChart(ranking, local, 'mad');
    report.chart.localShapeBins = checkBins(ranking, local.get('Shape').bins);
    histogram.click(); await sleep(100);
    check(stepCalls === 6, 'Chart interactions unexpectedly requested additional AE renders');
    report.chart.interactionRenders = stepCalls - 6;
    report.queueItems = +await host('app.project.renderQueue.numItems');
    if(report.queueItems !== 0) throw Error('Live queue has residual items');
    await openTab('画面');
    const mode = text => Array.from(document.querySelectorAll('[aria-label="预览模式"] button')).find(b => b.textContent === text);
    const imageBox = document.querySelector('.pt-viewer-image').getBoundingClientRect();
    const probePoint = {clientX:imageBox.left+78.5*imageBox.width/320,clientY:imageBox.top+97.5*imageBox.height/180};
    document.querySelector('.pt-viewer-image').dispatchEvent(new PointerEvent('pointermove',{...probePoint,isPrimary:true,bubbles:true,pointerType:'mouse'}));
    await sleep(120);
    check(document.querySelector('.pt-viewer-inspector strong').textContent === '(78, 97)', 'Color probe did not inspect the fixture pixel');
    archiveView('probe');
    const baselineBytes = preview.getContext('2d').getImageData(78,97,1,1).data;
    mode('消融后').click(); await sleep(140);
    const removedBytes = preview.getContext('2d').getImageData(78,97,1,1).data;
    mode('差异图').click(); await sleep(140);
    const diffBytes = preview.getContext('2d').getImageData(78,97,1,1).data;
    const expectedPeak = Math.max(...Array.from(baselineBytes, (x,i) => Math.abs(x - removedBytes[i])));
    if (expectedPeak !== 171 || diffBytes[0] !== expectedPeak || diffBytes[1] !== expectedPeak) throw Error('Canvas difference mismatch: ' + expectedPeak);
    mode('热力叠加').click(); await sleep(140);
    const heat = document.querySelector('[aria-hidden="true"][width="320"]');
    if (!heat || heat.getContext('2d').getImageData(78,97,1,1).data[3] !== expectedPeak) throw Error('Canvas heatmap mismatch');
    archiveView('heatmap');
    mode('对比').click(); await sleep(120);
    const divider = document.querySelector('input[aria-label="对比分割位置"]');
    check(divider, 'Missing comparison control');
    await setThreshold(divider,25);
    const afterCanvas = document.querySelector('canvas[aria-label="消融后的对比画面"]');
    check(afterCanvas && [...afterCanvas.getContext('2d').getImageData(78,97,1,1).data].every((v,i)=>v===removedBytes[i]),
      'Comparison pixels do not match the measured ablation');
    archiveView('comparison');
    report.canvas = {baseline:Array.from(baselineBytes), ablated:Array.from(removedBytes), peak:expectedPeak};
    note('Verified five-layer coverage bars, histogram, thresholds, ROI, sorting, locator and canvases');
    // Locating Shape left it as the only selected layer in the real source comp.
    // The same UI must use the absolute chart scale for a single candidate.
    report.single = {frames:[]};
    capture = {directory:'actual-single', frames:report.single.frames};
    const analyzeButton = await waitFor(() => !get('analyze').disabled && get('analyze'), 'single layer analysis');
    analyzeButton.click();
    await waitFor(() => {
      const alert = document.querySelector('[role=alert]');
      if (alert) throw Error(alert.textContent);
      return capture.frames.length === 2 && get('analysis-done');
    }, 'single layer chart', 60000);
    check(!report.observerError && capture.frames.every(f => f.identicalRGBA) && capture.frames[1].name === 'Shape',
      'Single layer baseline or ablation differs from the reference');
    await openTab('影响排序');
    ranking.querySelectorAll('[aria-label="影响范围"] button')[1].click(); await sleep(120);
    report.single.chart = checkChart(ranking, metricsFor(full, 8), 'mad');
    check(stepCalls === 8, 'Expected six batch frames and two single-layer frames');
    note('Verified a single layer retains the same 0–100% scale');
    if (window.verifyPixelTraceProduct) {
      capture = {directory:'actual-product-subset',frames:[]};
      await window.verifyPixelTraceProduct({get,host,dir,fs,path,report,waitFor,sleep,subsetFrames:capture.frames});
    }
    report.status = 'PASS';
  } catch (error) { report.error = String(error); }
  finally {
    report.panelText = document.body.innerText.slice(0,6000);
    fs.writeFileSync(file('cep.part'), JSON.stringify(report,null,2));
    fs.renameSync(file('cep.part'), file('cep.json'));
  }
})()
