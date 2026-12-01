// Test-side observer loaded by the private CEP acceptance installation only.
(async function () {
  const cs = new CSInterface();
  const originalEval = CSInterface.prototype.evalScript;
  const host = expr => new Promise(resolve => originalEval.call(cs, expr, resolve));
  const dir = await host('$.getenv("PIXELTRACE_CEP_ACCEPTANCE") || ""');
  if (!dir || dir === 'EvalScript error.') return;
  const requireNode = window.cep_node.require;
  const fs = requireNode('fs'), path = requireNode('path'), crypto = requireNode('crypto');
  const file = name => path.join(dir, name);
  if (!fs.existsSync(file('launch.marker')) || !fs.existsSync(file('scale'))) return;
  const fixture = JSON.stringify(file('fixture.aep'));
  const atFixture = () => host('Boolean(app.project.file && app.project.file.fsName === File(' + fixture + ').fsName)');
  const stopWatch = setInterval(async () => {
    if (!fs.existsSync(file('stop'))) return;
    clearInterval(stopWatch);
    const close = '(function(){if(!app.project.file || app.project.file.fsName !== File(' + fixture +
      ').fsName)return false; app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); return !app.project.file && app.project.numItems===0;})()';
    try {
      const activePath = await host('app.project.file ? app.project.file.fsName : ""');
      if (activePath && path.resolve(activePath).toLowerCase() === path.resolve(file('PixelTrace-scale.aep')).toLowerCase()) {
        await fixtureApi('cleanup');
      }
      if (await host(close) !== 'true') throw Error('Different active project');
      fs.writeFileSync(file('closed'), 'fixture closed');
    } catch (e) { fs.writeFileSync(file('refused'), String(e)); }
  }, 200);

  const report = { status: 'RUNNING', cases: {}, errors: [], events: [] };
  const get = id => document.querySelector('[data-testid="' + id + '"]');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const now = () => performance.now();
  const round = value => Math.round(value * 100) / 100;
  const sha = data => crypto.createHash('sha256').update(data).digest('hex');
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const stage = text => {
    fs.writeFileSync(file('stage.txt'), text);
    report.events.push({ stage: text, at: new Date().toISOString() });
    fs.writeFileSync(file('events.txt'), report.events.map(e => e.stage).join('\n'));
  };
  const publish = (name, obj) => {
    fs.writeFileSync(file(name + '.part'), JSON.stringify(obj, null, 2));
    fs.renameSync(file(name + '.part'), file(name + '.json'));
  };
  async function waitFor(test, label, ms = 15000) {
    const start = now();
    while (now() - start < ms) {
      const answer = test();
      if (answer) return answer;
      await sleep(30);
    }
    throw Error('Timeout: ' + label);
  }
  async function api(object, method, args = []) {
    const raw = await host(object + '.call(' + JSON.stringify(method) + ',' + JSON.stringify(args) + ')');
    const res = JSON.parse(raw);
    check(res.ok, method + ': ' + res.error);
    return res.value;
  }
  const fixtureApi = (method, args) => api('PixelTraceScale', method, args);
  const runtimeApi = method => api('PixelTrace', method);
  const heartbeat = () => {
    let previous = now(), samples = [];
    const tick = () => { const t = now(); samples.push(Math.max(0, t - previous - 16)); previous = t; };
    const id = setInterval(tick, 16);
    return () => {
      clearInterval(id);
      samples = samples.sort((a, b) => a - b);
      const percentile = p => samples.length ? round(samples[Math.ceil(p * samples.length) - 1]) : null;
      return { intervalMs: 16, samples: samples.length, p95ExcessMs: percentile(0.95),
        maxExcessMs: percentile(1), gapsOver50Ms: samples.filter(n => n > 50).length };
    };
  };

  let codec, originalRead, observed = null, currentFrame = null;
  let leaseDir, leaseNames = [], ownsLeases = false;
  const paths = new Set();
  const workerOutputs = new Map();
  let restoreWorker = () => {};
  function observeWorkers() {
    const proc = requireNode('process');
    const features = report.cepRuntime = {
      versions:{...proc.versions}, arch:proc.arch, userAgent:navigator.userAgent,
      webWorker:typeof window.Worker, decompressionStream:typeof window.DecompressionStream,
      sharedArrayBuffer:typeof window.SharedArrayBuffer, offscreenCanvas:typeof window.OffscreenCanvas,
      nodeWorker:null, observerInstalled:false,
    };
    try {
      features.nodeWorker = typeof requireNode('worker_threads').Worker;
    } catch (e) { features.requireError = String(e); }
    if (features.webWorker !== 'function') return;
    const descriptor = Object.getOwnPropertyDescriptor(window, 'Worker');
    const NativeWorker = window.Worker;
    let proxy;
    proxy = new Proxy(NativeWorker, {
      construct(target, args, newTarget) {
        const ctor = newTarget === proxy ? target : newTarget;
        if (!observed) return Reflect.construct(target, args, ctor);
        let workerURL;
        try { workerURL = new URL(args[0], document.baseURI); }
        catch (_) { return Reflect.construct(target, args, ctor); }
        const namedBlob = workerURL.protocol === 'blob:' && args[1]?.name === 'PixelTrace frame analysis';
        if (!namedBlob && !workerURL.pathname.endsWith('/frame-worker.js')) {
          return Reflect.construct(target, args, ctor);
        }
        const data = observed;
        const trace = {entry:'frame-worker.js', protocol:workerURL.protocol, events:[]};
        data.workers.push(trace);
        const createdAt = now();
        function event(type, detail) {
          const entry = {type, elapsedMs: round(now() - createdAt), ...detail};
          trace.events.push(entry);
          // Keep startup failures available even if the panel subsequently exits.
          try { fs.appendFileSync(file('worker-events.jsonl'), JSON.stringify({case:data.label, ...entry}) + '\n'); }
          catch (e) { data.observerError = String(e); }
        }
        event('construct', {});
        let worker;
        try { worker = Reflect.construct(target, args, ctor); }
        catch (e) { event('constructor-error', {error:String(e)}); throw e; }
        event('constructed', {});
        worker.addEventListener('error', e => event('error', {error:e.message || 'Worker error', line:e.lineno}));
        worker.addEventListener('messageerror', () => event('message-error', {}));
        worker.addEventListener('message', e => {
          const message = e.data;
          if (!message || typeof message !== 'object') return;
          if (message.ready) { event('ready', {}); return; }
          if (message.error) { event('reply-error', {error:String(message.error)}); return; }
          if (!message.frame && !message.map) return;
          const frame = currentFrame;
          if (observed !== data || !frame || workerOutputs.has(frame)) {
            data.observerError = 'Unmatched worker frame response';
            return;
          }
          frame.workerDecodeMs = message.decodeMs;
          frame.workerComputeMs = message.computeMs;
          frame.workerReply = message.frame ? 'baseline' : 'map';
          // Keep one reference to the same result already retained by the
          // product. Hashing and full pixel comparisons run after timing ends.
          workerOutputs.set(frame, message.frame || message.map);
        });
        return worker;
      },
    });
    try {
      Object.defineProperty(window, 'Worker', {value:proxy, writable:true,
        configurable:descriptor ? descriptor.configurable : true, enumerable:descriptor ? descriptor.enumerable : false});
      features.observerInstalled = true;
      restoreWorker = () => {
        if (descriptor) Object.defineProperty(window, 'Worker', descriptor);
        else delete window.Worker;
      };
    } catch (e) { features.observerError = String(e); }
  }
  function startObserving() {
    observeWorkers();
    codec = requireNode(cs.getSystemPath('extension') + '/node_modules/pngjs/lib/png-sync.js');
    originalRead = codec.read;
    codec.read = function (bytes, options) {
      const frame = observed && currentFrame;
      if (!frame) return originalRead.call(this, bytes, options);
      const start = now(), image = originalRead.call(this, bytes, options), end = now();
      frame.mainThreadDecodeMs = round(end - start);
      frame.pngBytes = bytes.length;
      // The continuation following decode includes size checks, buildDifference,
      // cache bookkeeping and React progress scheduling before its next yield.
      Promise.resolve().then(() => { frame.afterDecodeUntilYieldMs = round(now() - end); });
      return image;
    };
    CSInterface.prototype.evalScript = function (expr, callback) {
      const match = /^PixelTrace\.call\("(begin|step|finish)"/.exec(expr);
      if (!observed || !match) return originalEval.call(this, expr, callback);
      const data = observed, method = match[1], start = now();
      return originalEval.call(this, expr, raw => {
        const end = now();
        const timing = { method, hostRoundTripMs: round(end - start) };
        data.bridge.push(timing);
        try {
          const reply = JSON.parse(raw);
          timing.ok = reply.ok;
          if (!reply.ok) timing.error = reply.error;
          if (method === 'step' && reply.ok) {
            const row = reply.value;
            const frame = { ordinal: row.completed, layerId: row.layerId, backend: row.backend,
              hostRoundTripMs: timing.hostRoundTripMs };
            data.frames.push(frame);
            currentFrame = frame;
            const leaf = path.join(leaseDir, data.label + '-' + row.completed + '.png');
            check(!fs.existsSync(leaf), 'Duplicate evidence file');
            paths.add(row.path);
            const capture = now();
            // Same-volume Temp directory: retain only a directory entry. No
            // second image read/decode and no frame bytes copied during timing.
            fs.linkSync(row.path, leaf);
            leaseNames.push(leaf);
            frame.qaHardlinkMs = round(now() - capture);
          } else if (method === 'finish') { currentFrame = null; }
        } catch (e) { data.observerError = String(e); }
        callback(raw);
      });
    };
  }
  function releaseLeases() {
    for (const f of leaseNames) if (fs.existsSync(f)) fs.unlinkSync(f);
    leaseNames = [];
  }
  const at = (data, w, x, y) => Array.from(data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));

  function compareImage(base, removed, target, metadata, sapphire, map) {
    const w = metadata.width, h = metadata.height, n = w * h;
    const endX = target.x + target.width, endY = target.y + target.height;
    let changed = 0, outside = 0, insideUnchanged = 0, overThreshold = 0, sum = 0, peak = 0, wrongColorPixels = 0;
    let left = w, top = h, right = -1, bottom = -1, mismatchedMapPixels = 0;
    const a = base.data, b = removed.data;
    if (map) check(map.width === w && map.height === h && map.blocksPerRow === Math.ceil(w / 128) &&
      map.blocks.length === h * map.blocksPerRow, 'Worker returned invalid difference map dimensions');
    for (let y = 0, i = 0; y < h; y++) {
      const withinY = y >= target.y && y < endY;
      for (let x = 0; x < w; x++, i += 4) {
        const inside = withinY && x >= target.x && x < endX;
        let observedDelta;
        if (map) {
          const block = map.blocks[y * map.blocksPerRow + (x >>> 7)];
          observedDelta = typeof block === 'number' ? block : block[x % 128];
        }
        if (sapphire) {
          if (inside ? (a[i] > 1 || a[i+1] < 254 || a[i+2] < 254 || a[i+3] !== 255 ||
               b[i] < 254 || b[i+1] > 1 || b[i+2] > 1 || b[i+3] !== 255) :
              (a[i+3] !== 0 || b[i+3] !== 0)) wrongColorPixels++;
        }
        if (a[i] === b[i] && a[i+1] === b[i+1] && a[i+2] === b[i+2] && a[i+3] === b[i+3]) {
          if (inside) insideUnchanged++;
          if (map && observedDelta !== 0) mismatchedMapPixels++;
          continue;
        }
        const dr = Math.abs(a[i] - b[i]), dg = Math.abs(a[i+1] - b[i+1]);
        const db = Math.abs(a[i+2] - b[i+2]), da = Math.abs(a[i+3] - b[i+3]);
        const p = Math.max(dr, dg, db, da);
        if (map && observedDelta !== (((dr + dg + db + da) << 8) | p)) mismatchedMapPixels++;
        peak = Math.max(peak, p);
        sum += dr + dg + db + da;
        if (p > 8) overThreshold++;
        changed++;
        if (!inside) outside++;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
    const point = metadata.probes[target.role];
    return { changed, outside, insideUnchanged, wrongColorPixels, mismatchedMapPixels:map ? mismatchedMapPixels : null,
      bounds: changed ? [left,top,right + 1,bottom + 1] : null,
      mean: sum / (4 * n), percentOver8: 100 * overThreshold / n, peak,
      sample: { x: point.x, y: point.y, before: at(a, w, point.x, point.y), after: at(b, w, point.x, point.y) } };
  }

  function localPixelMetrics(base, removed, probe) {
    const {x, y} = probe.mapped;
    const left = Math.max(0, x - probe.radius), right = Math.min(base.width, x + probe.radius + 1);
    const top = Math.max(0, y - probe.radius), bottom = Math.min(base.height, y + probe.radius + 1);
    let sum = 0, changed = 0, peak = 0;
    for (let yy = top; yy < bottom; yy++) {
      for (let xx = left; xx < right; xx++) {
        const offset = (yy * base.width + xx) * 4;
        let pixelPeak = 0;
        for (let c = 0; c < 4; c++) {
          const delta = Math.abs(base.data[offset + c] - removed.data[offset + c]);
          sum += delta;
          pixelPeak = Math.max(pixelPeak, delta);
        }
        peak = Math.max(peak, pixelPeak);
        if (pixelPeak > probe.threshold) changed++;
      }
    }
    const count = (right - left) * (bottom - top);
    return {count, changed, mean:sum / (4 * count), percent:100 * changed / count, peak};
  }

  function verifyFiles(row, info) {
    check(row.frames.length === info.layers.length + 1 && row.frames[0].layerId === null, 'Wrong ablation sequence');
    const read = i => {
      const png = originalRead.call(codec, fs.readFileSync(leaseNames[i]), {checkCRC: true});
      check(png.width === info.width && png.height === info.height && png.depth === 8 && png.colorType === 6, 'Invalid RGBA8 output');
      row.frames[i].rgbaSHA256 = sha(png.data);
      return png;
    };
    const baseline = read(0);
    const background = workerOutputs.get(row.frames[0]);
    if (background) {
      check(background.width === info.width && background.height === info.height &&
        background.data.length === baseline.data.length, 'Worker returned wrong baseline dimensions');
      row.workerBaselineMatches = sha(background.data) === row.frames[0].rgbaSHA256;
      check(row.workerBaselineMatches, 'Worker baseline differs from independent RGBA decode');
    }
    row.pixels = {};
    for (let i = 1; i < row.frames.length; i++) {
      const layer = info.layers.find(l => l.id === row.frames[i].layerId);
      check(layer && !row.pixels[layer.role], 'Unexpected layer identity');
      const removed = read(i);
      row.pixels[layer.role] = compareImage(baseline, removed, layer, info, layer.role === 'sapphire', workerOutputs.get(row.frames[i]));
      for (const probe of row.probeGeometry) {
        const local = localPixelMetrics(baseline, removed, probe);
        const ui = probe.ui.find(entry => entry.name === layer.name);
        probe.independent[layer.role] = local;
        check(ui && ui.mean === +local.mean.toFixed(2) && ui.percent === +local.percent.toFixed(1) && ui.peak === local.peak,
          'Local UI metrics disagree with RGBA at ' + JSON.stringify(probe.mapped) + ': ' + probe.name + ' / ' + layer.role);
      }
    }
    for (const layer of info.layers) {
      const m = row.pixels[layer.role];
      check(m.peak > 8 && !m.outside && !m.insideUnchanged && !m.wrongColorPixels && !m.mismatchedMapPixels,
        'Pixels do not match expected footprint/colors: ' + layer.role + ' ' + JSON.stringify(m));
      const ui = row.globalRanking.find(r => r.name === layer.name);
      check(ui && ui.mean === +m.mean.toFixed(2) && ui.percent === +m.percentOver8.toFixed(1) && ui.peak === m.peak,
        'Global UI metrics disagree with independent RGBA scan: ' + layer.role);
    }
    if (info.key === 'hd' || info.key === 'uhd') {
      const target = info.layers.find(layer => layer.role === 'matte');
      const index = row.frames.findIndex(frame => frame.layerId === target.id);
      check(index > 0, 'Missing representative matte ablation');
      const subdir = path.join('samples', info.key);
      fs.mkdirSync(file(subdir), {recursive:true});
      row.retainedPNGs = {};
      for (const [name, frameIndex] of [['baseline', 0], ['matte', index]]) {
        const relative = path.join(subdir, name + '.png');
        fs.copyFileSync(leaseNames[frameIndex], file(relative), fs.constants.COPYFILE_EXCL);
        row.retainedPNGs[name] = relative;
      }
    }
  }

  function ranking() {
    return Array.from(document.querySelectorAll('.ranking-list .rank-row[data-layer-id]'), button => {
      const read = key => button.querySelector('[data-metric="' + key + '"]').textContent.trim();
      // Preserve the numeric report contract. Every expected nonzero area in
      // this fixture is >= 0.1% and <= 99.9%, or covers the complete probe.
      return { name: button.querySelector('.rank-label strong').textContent, mean: Number(read('mad')),
        percent: Number(read('ratio').replace(/%$/, '')), peak: Number(read('max')) };
    });
  }
  async function verifyViewer(row, info) {
    const image = await waitFor(() => {
      const el = document.querySelector('.pt-viewer-image');
      return el && el.clientWidth && el.clientHeight && el;
    }, 'visible preview');
    const rect = image.getBoundingClientRect();
    row.displayAspect = { expected: info.width * info.pixelAspect / info.height, actual: rect.width / rect.height };
    check(Math.abs(rect.width - rect.height * row.displayAspect.expected) < 2, 'Incorrect display pixel aspect');
    const global = document.querySelectorAll('[aria-label="影响范围"] button');
    global[1].click();
    await waitFor(() => global[1].getAttribute('aria-pressed') === 'true', 'global ranking');
    row.globalRanking = ranking();
    global[0].click();
    await waitFor(() => global[0].getAttribute('aria-pressed') === 'true', 'local ranking');
    row.localProbes = [];
    row.probeGeometry = [];
    for (const [name, p] of Object.entries(info.probes)) {
      const box = image.getBoundingClientRect();
      const clientX = box.left + (p.x + 0.5) * box.width / info.width;
      const clientY = box.top + (p.y + 0.5) * box.height / info.height;
      const probe = {name, requested:{x:p.x,y:p.y}, requestedClient:{clientX,clientY}, independent:{}};
      row.probeGeometry.push(probe);
      // Synthetic pointers have no OS capture handle. Exercise the normal
      // React hit-testing path; a physical mouse/capture test is separate.
      image.setPointerCapture = image.releasePointerCapture = () => {};
      try {
        for (const type of ['pointerdown', 'pointerup']) {
          const event = new PointerEvent(type, {bubbles:true, isPrimary:true, pointerId:1, pointerType:'mouse',
            clientX, clientY, button:0, buttons:type === 'pointerdown' ? 1 : 0});
          probe[type] = {clientX:event.clientX, clientY:event.clientY};
          if (type === 'pointerup') {
            const {left,top,width,height} = image.getBoundingClientRect();
            probe.rect = {left,top,width,height};
            check(width > 0 && height > 0, 'Cannot map pointer into an empty preview');
            probe.mapped = {
              x:Math.max(0, Math.min(info.width - 1, Math.floor((event.clientX - left) * info.width / width))),
              y:Math.max(0, Math.min(info.height - 1, Math.floor((event.clientY - top) * info.height / height))),
            };
          }
          image.dispatchEvent(event);
        }
      } finally { delete image.setPointerCapture; delete image.releasePointerCapture; }
      await sleep(50);
      const rows = ranking();
      probe.ui = rows;
      const inspector = document.querySelector('.pt-viewer-inspector');
      const position = /^\((\d+),\s*(\d+)\)$/.exec(inspector.querySelector('strong').textContent.trim());
      check(position, 'Missing pixel coordinates in inspector');
      probe.inspector = {x:+position[1], y:+position[2]};
      probe.radius = inspector.querySelector('input[aria-label="探针半径"]').valueAsNumber;
      probe.threshold = document.querySelector('.ranking-controls input[type=number]').valueAsNumber;
      check(probe.inspector.x === probe.mapped.x && probe.inspector.y === probe.mapped.y &&
        Number.isSafeInteger(probe.radius) && probe.radius >= 0 && probe.threshold === 8,
        'Inspector disagrees with independently mapped pointer or probe parameters: ' + JSON.stringify(probe));
      const winner = info.layers.find(l => l.id === p.winner);
      row.localProbes.push({name, expectedWinner:winner ? winner.name : null, top:rows[0], scores:rows.map(r => r.mean)});
      check(rows.length === info.layers.length && (p.winner === null ? rows.every(r => r.mean === 0) :
        winner && rows[0].name === winner.name && rows[0].mean > 0 && rows.slice(1).every(r => r.mean === 0)), 'Local UI ranking mismatch: ' + name);
    }
  }

  async function refresh(info) {
    const button = await waitFor(() => get('refresh') && !get('refresh').disabled && get('refresh'), 'refresh available');
    button.click();
    await waitFor(() => get('analyze') && !get('analyze').disabled && !get('analysis-done') &&
      document.querySelector('.comp-context strong').textContent === info.name, 'refreshed ' + info.name);
    check(document.getElementById('scope').value === 'selected', 'Unexpected analysis scope');
  }
  async function runCase(key, label) {
    const row = { label, status:'FAIL', bridge:[], frames:[], workers:[] };
    report.cases[label] = row;
    let before;
    try {
      stage(label + '.prepare');
      const info = await fixtureApi('select', [key]);
      row.fixture = info;
      await refresh(info);
      before = await fixtureApi('snapshot');
      const beat = heartbeat();
      const start = now();
      stage(label + '.analysis');
      observed = row;
      try {
        get('analyze').click();
        const result = await waitFor(() => {
          const alert = document.querySelector('[role=alert]');
          return alert ? {error:alert.textContent} : get('analysis-done') && {ok:true};
        }, 'panel analysis ' + key, 180000);
        if (result.error) {
          row.panelError = result.error;
          row.technicalError = document.querySelector('[role=alert] details pre')?.textContent;
        }
      } finally {
        row.analysisWallMs = round(now() - start);
        row.eventLoop = beat();
        observed = null;
        currentFrame = null;
        const total = field => {
          if (!row.frames.length || row.frames.some(f => typeof f[field] !== 'number')) return null;
          return round(row.frames.reduce((sum, f) => sum + f[field], 0));
        };
        row.timingTotalsMs = {
          stepBridge:total('hostRoundTripMs'), mainThreadDecode:total('mainThreadDecodeMs'),
          afterDecodeUntilYield:total('afterDecodeUntilYieldMs'), qaHardlinks:total('qaHardlinkMs'),
          workerDecode:total('workerDecodeMs'), workerCompute:total('workerComputeMs'),
        };
        row.warnings = Array.from(document.querySelectorAll('.pt-app .notice:not(.error)'), el => el.textContent);
        const count = row.frames.length;
        const replies = row.frames.filter(f => f.workerReply).length;
        row.cpuPath = !count ? 'no frames' : replies === count ? 'web worker' : replies ? 'mixed' :
          row.frames.every(f => typeof f.mainThreadDecodeMs === 'number') ? 'main thread' : 'unobserved';
        stage(label + '.verify');
      }
      check(!row.observerError, row.observerError);
      if (key === 'proxy') {
        check(row.panelError && /代理|proxy/i.test(row.panelError) && row.frames.length === 0, 'Expected proxy rejection before rendering');
      } else {
        check(!row.panelError, row.panelError);
        if (info.width * info.height < 3840 * 2160) {
          check(!row.workers.length && row.cpuPath === 'main thread', 'Unexpected low-resolution processing path');
        } else if (row.cpuPath === 'web worker') {
          check(row.workers.length === 1 && row.frames.every((f, i) =>
            f.workerReply === (i ? 'map' : 'baseline') && Number.isFinite(f.workerDecodeMs) && f.workerDecodeMs >= 0 &&
            Number.isFinite(f.workerComputeMs) && f.workerComputeMs >= 0 && f.mainThreadDecodeMs === undefined),
            'Incomplete per-frame worker measurement or duplicate main-thread decode');
        } else {
          const visibleFallback = row.warnings.some(warning => /后台|线程|worker/i.test(warning));
          const runtimeObserved = report.cepRuntime.observerInstalled || report.cepRuntime.webWorker !== 'function';
          const completeFallback = (row.cpuPath === 'main thread' || row.cpuPath === 'mixed') &&
            row.frames.every(f => typeof f.mainThreadDecodeMs === 'number' ||
              (f.workerReply && Number.isFinite(f.workerDecodeMs) && Number.isFinite(f.workerComputeMs)));
          check(completeFallback && visibleFallback && runtimeObserved,
            'UHD path could not be confirmed or missing explicit fallback warning');
        }
        await verifyViewer(row, info);
        verifyFiles(row, info);
      }
      row.status = 'PASS';
    } catch (e) { row.error = String(e); }
    finally {
      try {
        const after = await fixtureApi('snapshot');
        row.originalStateMatch = !!before && JSON.stringify(before) === JSON.stringify(after);
        row.pending = await runtimeApi('pending');
        row.residualPaths = Array.from(paths).filter(p => fs.existsSync(p) || fs.existsSync(path.dirname(p)));
        if (!row.originalStateMatch || row.pending || row.residualPaths.length || after.queueCount !== 0) {
          throw Error('Original state or cleanup check failed');
        }
      } catch (e) { row.protectionError = String(e); row.status = 'FAIL'; }
      paths.clear();
      workerOutputs.clear();
      releaseLeases();
      if (row.status !== 'PASS') report.errors.push(label + ': ' + [row.error, row.protectionError].filter(Boolean).join('; '));
      stage(label + '.idle');
      publish('scale', report);
    }
  }

  let installed = false;
  try {
    stage('fixture.prepare');
    report.fixtureHashBefore = sha(fs.readFileSync(file('fixture.aep')));
    const waiting = now();
    while (await atFixture() !== 'true') {
      if (now() - waiting >= 15000) throw Error('Private fixture not active within 15s. Current file: ' +
        await host('app.project.file ? app.project.file.fsName : "(unsaved)"'));
      await sleep(250);
    }
    report.fixtureWaitMs = round(now() - waiting);
    fs.writeFileSync(file('ready'), await host('app.version'));
    leaseDir = fs.mkdtempSync(path.join(requireNode('os').tmpdir(), '__PIXELTRACE_TMP__scale-links-'));
    ownsLeases = true;
    const jsx = cs.getSystemPath('extension') + '/scale-fixture.jsx';
    await host('$.evalFile(File(' + JSON.stringify(jsx) + '))');
    installed = true;
    const setup = await fixtureApi('setup');
    report.thirdParty = setup.thirdParty;
    startObserving();
    publish('scale', report);
    const idle = heartbeat(); await sleep(850); report.idleEventLoop = idle();
    for (const key of ['hd', 'uhd', 'par', 'proxy']) await runCase(key, key);
    if (setup.thirdParty.installed) {
      await runCase('sapphire', 'sapphire-1');
      await runCase('sapphire', 'sapphire-2');
      const hashes = label => report.cases[label].frames.map(f => f.rgbaSHA256);
      report.thirdParty.identicalRepeatedRGBA = report.cases['sapphire-1'].status === 'PASS' &&
        report.cases['sapphire-2'].status === 'PASS' && JSON.stringify(hashes('sapphire-1')) === JSON.stringify(hashes('sapphire-2'));
      if (!report.thirdParty.identicalRepeatedRGBA) report.errors.push('Sapphire repeatability was not verified');
    } else report.cases.sapphire = {status:'SKIP', reason:setup.thirdParty.reason};
    stage('fixture.export');
    report.exportedFixture = await fixtureApi('saveFixture');
    const saved = file('PixelTrace-scale.aep');
    check(path.resolve(report.exportedFixture.path).toLowerCase() === path.resolve(saved).toLowerCase() &&
      fs.statSync(saved).size > 0, 'Missing expected scale AEP');
    report.exportedFixture.sha256 = sha(fs.readFileSync(saved));
  } catch (e) { report.errors.push(String(e)); }
  finally {
    restoreWorker();
    if (codec && originalRead) codec.read = originalRead;
    CSInterface.prototype.evalScript = originalEval;
    stage('fixture.cleanup');
    try {
      if (installed) {
        report.cleanup = await fixtureApi('cleanup');
        check(!report.cleanup.remainingItems && !report.cleanup.queueCount && !report.cleanup.warnings.length, 'Fixture cleanup failed');
        report.cleanup.returnedToFixture = await atFixture() === 'true';
        check(report.cleanup.returnedToFixture, 'Did not return to original private fixture');
      }
      releaseLeases();
      if (ownsLeases) fs.rmdirSync(leaseDir);
      report.fixtureHashAfter = sha(fs.readFileSync(file('fixture.aep')));
      if (report.fixtureHashBefore) check(report.fixtureHashBefore === report.fixtureHashAfter, 'Disk fixture changed');
    } catch (e) { report.errors.push(String(e)); }
    report.status = report.errors.length ? 'FAIL' : 'PASS';
    stage('complete');
    publish('scale', report);
    publish('cep', {status:report.status, error:report.errors.join('\n'), cases:Object.keys(report.cases), report:'scale.json'});
  }
})();
