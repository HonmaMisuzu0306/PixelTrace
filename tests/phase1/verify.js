// Loaded only in the private CEP acceptance copy. Production code owns every analysis.
(async function () {
  const cs = new CSInterface();
  const originalEval = CSInterface.prototype.evalScript;
  const host = source => new Promise(resolve => originalEval.call(cs, source, resolve));
  const dir = await host('$.getenv("PIXELTRACE_CEP_ACCEPTANCE") || ""');
  if (!dir || dir === 'EvalScript error.') return;
  const requireNode = window.cep_node.require;
  const fs = requireNode('fs'), path = requireNode('path'), os = requireNode('os');
  const file = name => path.join(dir, name);
  if (!fs.existsSync(file('launch.marker')) || !fs.existsSync(file('phase1.json'))) return;
  const project = JSON.stringify(file('fixture.aep'));
  const owned = 'app.project.file && app.project.file.fsName === File(' + project + ').fsName';
  const stopTimer = setInterval(async () => {
    if (!fs.existsSync(file('stop'))) return;
    clearInterval(stopTimer);
    const closed = await host('(function(){if(!(' + owned + '))return false;app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);return !app.project.file && !app.project.numItems;})()');
    fs.writeFileSync(file(closed === 'true' ? 'closed' : 'refused'), closed === 'true' ? 'fixture closed' : 'Different active project');
  }, 200);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const time = () => performance.now(), round = n => Math.round(n * 100) / 100;
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  const get = name => document.querySelector('[data-testid="' + name + '"]');
  const report = { status:'RUNNING', suites:{}, errors:[] };
  const checkpoint = (name, value) => {
    assert(/^[\w.-]+$/.test(name), 'Unsafe checkpoint filename');
    const target = file(name.endsWith('.json') ? name : name + '.json');
    fs.writeFileSync(target + '.part', JSON.stringify(value, null, 2));
    fs.renameSync(target + '.part', target);
  };
  const stage = name => {
    fs.writeFileSync(file('stage.txt'), name);
    fs.appendFileSync(file('events.txt'), new Date().toISOString() + ' ' + name + '\n');
  };
  const fixture = async (object, method, args = []) => {
    assert(/^\w+$/.test(object), 'Invalid fixture API');
    const raw = await host(object + '.call(' + JSON.stringify(method) + ',' + JSON.stringify(args) + ')');
    let reply;
    try { reply = JSON.parse(raw); }
    catch (error) { throw Error(object + '.' + method + ' returned no valid host response: ' + String(raw).slice(0,200)); }
    assert(reply.ok, object + '.' + method + ' ' + reply.error);
    return reply.value;
  };
  async function waitFor(test, label, ms = 20000) {
    const start = time();
    do {
      const result = await test();
      if (result) return result;
      await sleep(25);
    } while (time() - start < ms);
    throw Error('Timeout: ' + label);
  }
  function heartbeat() {
    let previous = time(), samples = 0, max = 0, over = 0;
    const tick = () => {
      const t = time(), excess = Math.max(0, t - previous - 16);
      previous = t; samples++; max = Math.max(max, excess); if (excess > 50) over++;
    };
    const timer = setInterval(tick, 16);
    return () => {
      clearInterval(timer);
      if (time() - previous >= 16) tick();
      return {intervalMs:16, samples, maxExcessMs:round(max), gapsOver50Ms:over};
    };
  }
  let current = null, stepCount = 0, links, ledgerFd, completedInspections = 0;
  const linkedFrames = new Map();
  function fileIdentity(filePath, info = fs.lstatSync(filePath,{bigint:true})) {
    assert(info.isFile() && !info.isSymbolicLink() && info.ino > 0 && typeof info.birthtimeNs === 'bigint',
      'Invalid QA frame identity');
    return {inode:String(info.ino),birthtimeNs:String(info.birthtimeNs),bytes:String(info.size)};
  }
  const extension = cs.getSystemPath('extension');
  const codec = requireNode(extension + '/node_modules/pngjs/lib/png-sync.js');
  function observe() {
    CSInterface.prototype.evalScript = function (expr, callback) {
      const match = /^PixelTrace\.call\("(inspect|begin|step|finish)"/.exec(expr);
      if (!match) return originalEval.call(this, expr, callback);
      const row = current, method = match[1], start = time();
      if (row && method === 'step' && row.firstStepSentAtMs == null) row.firstStepSentAtMs = start;
      return originalEval.call(this, expr, raw => {
        const elapsed = round(time() - start);
        if (method === 'inspect') completedInspections++;
        try {
          const res = JSON.parse(raw);
          if (method === 'step' && res.ok) stepCount++;
          if (row && method === 'step' && res.ok) {
            const data = res.value, stamp = time();
            const leaf = path.join(links, row.label + '-' + data.completed + '.png');
            const frame = {completed:data.completed, total:data.total, layerId:data.layerId, template:data.template,
              backend:data.backend, sourcePath:data.path, evidencePath:leaf, hostRoundTripMs:elapsed,
              hostMs:res.hostMs, rqRenderMs:data.rqRenderMs, rqStartMs:data.rqStartMs, rqEndMs:data.rqEndMs,
              requestId:res.requestId, taskId:res.taskId};
            row.frames.push(frame);
            // Journal the source's NTFS identity before the link becomes visible.
            // Python can recover this one name even if CEP exits before its finally.
            const stat = fs.lstatSync(data.path,{bigint:true});
            const identity = fileIdentity(data.path,stat);
            frame.fileCreatedNs = String(stat.birthtimeNs);
            frame.fileLastWriteNs = String(stat.mtimeNs);
            fs.appendFileSync(ledgerFd, JSON.stringify({name:path.basename(leaf),...identity}) + '\n');
            fs.linkSync(data.path, leaf);
            linkedFrames.set(leaf,identity);
            frame.qaLinkMs = round(time() - stamp);
            if (/^mad-\d+-\d+$/.test(row.label) && Array.isArray(data.expressionChecks) && data.expressionChecks.length) {
              // Retain the native inputs before the panel sees them. Rejected or uncertain
              // jobs also remove their own temporary directory in production.
              const checks = [{role:'copy',path:data.path},...data.expressionChecks];
              frame.expressionMismatch = data.expressionMismatch || null;
              frame.expressionEvidence = {};
              for (const check of checks) {
                assert(['copy','source','source-repeat','copy-repeat'].includes(check.role) &&
                  path.dirname(check.path) === path.dirname(data.path) &&
                  /^__PIXELTRACE_TMP__frame\d+_-?\d+\.png$/i.test(path.basename(check.path)), 'Unexpected expression reference');
                const filename = row.label+'-frame'+data.completed+'-'+check.role+'.png';
                fs.copyFileSync(check.path,file(filename),fs.constants.COPYFILE_EXCL);
                frame.expressionEvidence[check.role] = filename;
              }
            }
          } else if (row && method !== 'inspect') {
            row.bridge.push({method, ok:res.ok, elapsedMs:elapsed, hostMs:res.hostMs,
              requestId:res.requestId, taskId:res.taskId, error:res.error});
          }
        } catch (error) { if (row) row.observerError = String(error); }
        callback(raw);
      });
    };
  }
  async function analyze({label, expectedLayers, cancelAfter, expectedError, verifyFiles}) {
    assert(/^[\w.-]+$/.test(label) && !current, 'Invalid or overlapping analysis');
    const row = {label, status:'FAIL', frames:[], bridge:[], progress:[], ranking:[], profile:[]};
    const sample = event => row.profile.push({stage:event.detail.stage, ms:event.detail.ms, observedAtMs:time()});
    let watcher;
    try {
      stage(label + '.prepare');
      const refresh = await waitFor(() => get('refresh') && !get('refresh').disabled && get('refresh'), 'refresh control');
      const prev = completedInspections;
      refresh.click();
      await waitFor(() => completedInspections > prev && !get('refresh').disabled && !get('analysis-done'), 'read current composition');
      const alertText = () => document.querySelector('[role="alert"]')?.textContent;
      assert(!alertText(), 'Refresh error: ' + alertText());
      const analyzeButton = get('analyze');
      assert(analyzeButton && !analyzeButton.disabled && document.getElementById('scope').value === 'selected', 'No selected analyzable layer');
      const recordProgress = () => {
        const bar = document.querySelector('.status-bar progress');
        if (!bar) return;
        const done = bar.value, total = bar.max, last = row.progress[row.progress.length - 1];
        if (!last || last.done !== done || last.total !== total) {
          row.progress.push({done,total,text:document.querySelector('.progress-text')?.textContent});
        }
        if (cancelAfter != null && !row.cancelClicked && done >= cancelAfter) {
          const button = document.querySelector('.status-bar button');
          if (button && !button.disabled) { row.cancelClicked = true; row.cancelAt = done; button.click(); }
        }
      };
      watcher = new MutationObserver(recordProgress);
      watcher.observe(document.querySelector('.status-bar'), {childList:true,subtree:true,attributes:true,characterData:true});
      current = row;
      stage(label + '.analysis');
      document.addEventListener('pixeltrace-profile',sample);
      document.documentElement.setAttribute('data-pixeltrace-profile','');
      const beat = heartbeat(), start = time();
      row.clickStartMs = start;
      try {
        analyzeButton.click();
        if (expectedLayers >= 10) {
          const confirm = await waitFor(() => get('confirm-analysis'), 'large analysis confirmation');
          assert(confirm.closest('[role=dialog]').textContent.includes(String(expectedLayers + 1)), 'Missing render estimate');
          confirm.click();
        }
        await waitFor(() => !get('refresh').disabled && (get('analysis-done') || alertText()), 'analysis ' + label, 300000);
      } finally {
        row.analysisWallMs = round(time() - start);
        document.documentElement.removeAttribute('data-pixeltrace-profile');
        document.removeEventListener('pixeltrace-profile',sample);
        row.eventLoop = beat();
        current = null; watcher.disconnect();
        stage(label + '.verify');
      }
      row.panelError = alertText() || null;
      row.warnings = [...document.querySelectorAll('.notice:not(.error)')].map(el => el.textContent);
      row.statusText = document.querySelector('.status-bar [role=status]')?.textContent;
      assert(!row.observerError, row.observerError);
      if (expectedError || cancelAfter != null) {
        const pattern = expectedError || /取消/;
        assert(row.panelError && (typeof pattern === 'string' ? row.panelError.includes(pattern) : pattern.test(row.panelError)), 'Unexpected panel response: ' + row.panelError);
        if (cancelAfter != null) assert(row.cancelClicked, 'Cancel control was not activated');
      } else {
        assert(!row.panelError, row.panelError);
        assert(row.frames.length && row.frames[0].layerId === null &&
          row.frames.every((f,i) => f.completed === i + 1 && f.total === row.frames.length && f.backend === 'renderQueue'), 'Incomplete native render sequence');
        if (expectedLayers != null) assert(row.frames.length === expectedLayers + 1, 'Wrong number of renders');
        const scope = document.querySelectorAll('[aria-label="影响范围"] button');
        scope[1].click();
        await waitFor(() => scope[1].getAttribute('aria-pressed') === 'true','global ranking');
        const threshold = document.querySelector('.ranking-controls input[type=number]');
        assert(+threshold.value === 8, 'Expected default threshold 8');
        row.ranking = [...document.querySelectorAll('.ranking-list .rank-row')].map(el => {
          const read = key => el.querySelector('[data-metric="' + key + '"]').textContent;
          const ratioText = read('ratio');
          return {id:+el.dataset.layerId,name:el.querySelector('.rank-label strong').textContent,mean:+read('mad'),
            percent:parseFloat(ratioText.replace(/[<>]/g,'')),ratioText,peak:+read('max'),
            barPercent:parseFloat(el.querySelector('.impact-fill').style.width)};
        });
        assert(row.ranking.length === row.frames.length - 1, 'Ranking count differs from rendered layers');
      }
      if (verifyFiles) row.verification = await verifyFiles(row.frames);
      row.status = 'PASS';
    } catch (e) { row.error = String(e); }
    finally {
      current = null;
      if (watcher) watcher.disconnect();
      try {
        row.cleanup = {pending:await fixture('PixelTrace','pending'), residualPaths:[]};
        for (const frame of row.frames) {
          if (fs.existsSync(frame.sourcePath) || fs.existsSync(path.dirname(frame.sourcePath))) row.cleanup.residualPaths.push(frame.sourcePath);
          const previous = linkedFrames.get(frame.evidencePath);
          if (previous) {
            assert(JSON.stringify(previous) === JSON.stringify(fileIdentity(frame.evidencePath)), 'QA frame identity changed');
            fs.unlinkSync(frame.evidencePath);
            linkedFrames.delete(frame.evidencePath);
          }
        }
        assert(!row.cleanup.pending && !row.cleanup.residualPaths.length, 'Production session or PNG directory remained');
      } catch (e) { row.cleanupError = String(e); row.status = 'FAIL'; }
      checkpoint('analysis-' + label, row);
      stage(label + '.idle');
    }
    return row;
  }
  let closingForReopen=false;
  try {
    stage('launch.prepare');
    await waitFor(async () => await host('Boolean(' + owned + ')') === 'true','private AEP loaded',30000);
    report.aeVersion = await host('app.version');
    fs.writeFileSync(file('ready'), report.aeVersion);
    if (JSON.parse(fs.readFileSync(file('phase1.json'),'utf8')).includes('communication')) {
      const pid=requireNode('process').pid;
      const connected=await waitFor(()=>get('refresh') && !get('refresh').disabled && get('refresh'),'first panel initialization');
      const cycle=1+fs.readdirSync(dir).filter(s=>/^opening-\d+\.json$/.test(s)).length;
      let handshake;
      CSInterface.prototype.evalScript=function(script,callback){
        return originalEval.call(this,script,raw=>{
          if(/^PixelTrace\.call\("hello"/.test(script))handshake=JSON.parse(raw);
          callback(raw);
        });
      };
      try{
        connected.click();
        await waitFor(()=>handshake && !get('refresh').disabled,'fresh host handshake');
        assert(handshake.ok && handshake.value.protocol===1 && handshake.requestId,'Missing correlated host handshake');
      } finally {CSInterface.prototype.evalScript=originalEval;}
      const opened={pid,at:Date.now(),host:report.aeVersion,handshake};
      checkpoint('opening-'+cycle,opened);
      if(cycle<20) {
        closingForReopen=true;
        window.addEventListener('unload',()=>fs.writeFileSync(file('panel-unload-'+cycle),String(Date.now())));
        setTimeout(()=>cs.closeExtension(),600);
        return;
      }
      checkpoint('panel-reopened',opened);
    }
    const crypto = requireNode('crypto');
    const projectHash = () => crypto.createHash('sha256').update(fs.readFileSync(file('fixture.aep'))).digest('hex');
    report.fixtureBefore = projectHash();
    const configPath = file('frame-links.json');
    await waitFor(() => fs.existsSync(configPath),'runner frame-link directory');
    const linkOwner = JSON.parse(fs.readFileSync(configPath,'utf8'));
    const token = fs.readFileSync(file('launch.marker'),'ascii');
    assert(/^[0-9a-f]{32}$/.test(token) && linkOwner.token === token && linkOwner.session === dir &&
      !path.relative(path.join(os.tmpdir(),'__PIXELTRACE_TMP__phase1-links-' + token),linkOwner.directory),
      'Frame-link directory does not belong to the current run');
    const identity = fs.lstatSync(linkOwner.directory,{bigint:true});
    assert(identity.isDirectory() && !identity.isSymbolicLink() && String(identity.ino) === linkOwner.inode &&
      String(identity.birthtimeNs) === linkOwner.birthtimeNs, 'Runner frame-link directory identity changed');
    links = linkOwner.directory;
    ledgerFd = fs.openSync(file('frame-link-intents.jsonl'),'r+');
    const ledger = fs.fstatSync(ledgerFd,{bigint:true});
    assert(ledger.isFile() && String(ledger.ino) === linkOwner.ledgerInode &&
      String(ledger.birthtimeNs) === linkOwner.ledgerBirthNs && ledger.size === BigInt(0), 'Frame-link journal changed');
    observe();
    const qa = {host,fixture,analyze,codec,dir,fs,path,require:requireNode,stage,sleep,assert,checkpoint,
      inspect:() => fixture('PixelTrace','inspect'),stepCount:()=>stepCount};
    const names = {stress:'runPixelTraceStress', reliability:'runPixelTraceReliability', mad:'runPixelTraceMad', offset:'runPixelTraceOffset', dynamic:'runPixelTraceDynamic', communication:'runPixelTraceCommunication'};
    const suites = JSON.parse(fs.readFileSync(file('phase1.json'),'utf8'));
    for (const suite of suites) {
      stage(suite + '.setup');
      try {
        assert(Object.hasOwnProperty.call(names,suite), 'Unknown test suite');
        const apiName = 'PixelTrace' + suite[0].toUpperCase() + suite.slice(1);
        const source = JSON.stringify(path.join(extension,suite + '.jsx'));
        const loaded = await host('(function(){try{$.evalFile(File(' + source + '));return typeof $.global[' +
          JSON.stringify(apiName) + '] === "object" ? "ready" : "Host fixture did not initialize";}catch(e){return String(e)+" line "+e.line;}})()');
        assert(loaded === 'ready',suite + ' fixture could not load: ' + loaded);
        report.suites[suite] = await window[names[suite]](qa);
        if (report.suites[suite].status !== 'PASS') report.errors.push(suite + ': ' + (report.suites[suite].error || report.suites[suite].status));
      } catch (e) { report.suites[suite] = {status:'FAIL',error:String(e)}; report.errors.push(suite + ': ' + e); }
      checkpoint('validation',report);
      if (await host('Boolean(' + owned + ')') !== 'true') throw Error('Active project changed after suite');
      if (report.suites[suite].status !== 'PASS' && suite !== suites[suites.length - 1]) {
        // Discard only this disposable shell so a failed fixture cannot contaminate the next case.
        const reset = await host('(function(){if(!(' + owned + '))return false;app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);app.open(File(' + project + '));return Boolean(' + owned + ');})()');
        assert(reset === 'true','Could not restore private shell between suites');
        stage(suite + '.fixture-reset');
      }
    }
    report.fixtureAfter = projectHash();
    assert(report.fixtureBefore === report.fixtureAfter,'Private source AEP on disk changed');
  } catch (e) { report.errors.push(String(e)); }
  finally {
    if (closingForReopen) return;
    CSInterface.prototype.evalScript = originalEval;
    if (ledgerFd !== undefined) { try { fs.closeSync(ledgerFd); } catch(e) { report.errors.push('Frame journal close: ' + e); } }
    report.status = report.errors.length ? 'FAIL' : 'PASS';
    stage('complete'); checkpoint('validation',report);
    checkpoint('cep',{status:report.status,error:report.errors.join('\n'), report:'validation.json'});
  }
})();
