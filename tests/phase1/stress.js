// The scratch project always contains all 50 candidates. Only timeline selection changes.
window.runPixelTraceStress = async function (qa) {
  const WIDTH = 3840, HEIGHT = 2160, PIXELS = WIDTH * HEIGHT;
  const host = (method, args = []) => qa.fixture('PixelTraceStress', method, args);
  const crypto = qa.require('crypto');
  const digest = data => crypto.createHash('sha256').update(data).digest('hex');
  const report = { status:'FAIL', cases:{}, errors:[] };
  const prior = new Map();
  const check = qa.assert;
  const archive = qa.path.join(qa.dir, 'stress-frames');

  function decode(frame) {
    const bytes = qa.fs.readFileSync(frame.evidencePath);
    const image = qa.codec.read(bytes, {checkCRC:true});
    check(image.width === WIDTH && image.height === HEIGHT && image.depth === 8 && image.colorType === 6,
      'Stress output is not native-size RGBA8');
    return image.data;
  }

  // Native Buffer.compare verifies all outside bytes, including alpha. Only the
  // rectangle needs a per-channel numerical scan. No extra frame-sized masks.
  function verifyTarget(base, removed, layer) {
    if (layer.occluded) {
      check(base.equals(removed), layer.name + ': covered candidate affected the image');
      return {changed:0,overThreshold:0,mean:0,percent:0,peak:0,bounds:null,outsideExact:true};
    }
    const stride = WIDTH * 4;
    const first = layer.y * stride, last = (layer.y + layer.height) * stride;
    function same(start,end) { return base.compare(removed,start,end,start,end) === 0; }
    check(same(0,first) && same(last,base.length), layer.name + ': changes above/below expected rectangle');
    let changed = 0, overThreshold = 0, peak = 0, sum = 0;
    for (let y = layer.y; y < layer.y + layer.height; y++) {
      const line = y * stride, start = line + layer.x * 4, end = start + layer.width * 4;
      check(same(line,start) && same(end,line+stride), layer.name + ': change outside rectangle in row ' + y);
      for (let k = start; k < end; k += 4) {
        const r = Math.abs(base[k] - removed[k]), g = Math.abs(base[k+1] - removed[k+1]);
        const b = Math.abs(base[k+2] - removed[k+2]), a = Math.abs(base[k+3] - removed[k+3]);
        const maximum = Math.max(r,g,b,a);
        if (maximum > 0) changed++;
        if (maximum > 8) overThreshold++;
        peak = Math.max(peak,maximum);
        sum += r+g+b+a;
      }
    }
    check(changed === layer.width * layer.height && overThreshold === changed, layer.name + ': incomplete footprint');
    return {changed,overThreshold,mean:sum/(4*PIXELS),percent:100*overThreshold/PIXELS,peak,
      bounds:[layer.x,layer.y,layer.x+layer.width,layer.y+layer.height],outsideExact:true};
  }

  function compareHash(key,data) {
    const hash = digest(data);
    check(!prior.has(key) || prior.get(key) === hash, 'Repeated ablation differs for ' + key);
    prior.set(key,hash);
    return hash;
  }

  async function verifyFiles(frames,metadata,count,keepFiles) {
    check(frames.length === count+1 && frames[0].layerId === null, 'Incorrect number of stress frames');
    const layers = new Map(metadata.layers.map(layer => [layer.id,layer]));
    const base = decode(frames[0]), checks = [];
    const baseHash = compareHash('baseline',base);
    if (keepFiles) {
      qa.fs.mkdirSync(archive);
      qa.fs.copyFileSync(frames[0].evidencePath,qa.path.join(archive,'baseline.png'),qa.fs.constants.COPYFILE_EXCL);
    }
    for (let i = 1; i < frames.length; i++) {
      const frame = frames[i], layer = layers.get(frame.layerId);
      check(layer, 'Wrong or duplicate target identity at frame ' + i);
      layers.delete(frame.layerId);
      const data = decode(frame);
      const metrics = verifyTarget(base,data,layer);
      const sha256 = compareHash(layer.name,data);
      checks.push({id:layer.id,index:layer.index,name:layer.name,sha256,...metrics});
      if (keepFiles) qa.fs.copyFileSync(frame.evidencePath,qa.path.join(archive,layer.name+'.png'),qa.fs.constants.COPYFILE_EXCL);
      // Release the previous decoded image and allow CEP to service other tasks.
      if (i % 5 === 0) await qa.sleep(0);
    }
    check(layers.size === 0, 'Stress frame set is incomplete.');
    return {width:WIDTH,height:HEIGHT,threshold:8,baselineSHA256:baseHash,checks};
  }

  function verifyRanking(ranking,verification) {
    const expected = verification.checks.slice().sort((a,b) => b.mean - a.mean || a.index-b.index);
    check(Array.isArray(ranking) && ranking.length === expected.length, 'Incorrect stress ranking length');
    expected.forEach((entry,i) => {
      const ui = ranking[i];
      check(Number(ui.id) === entry.id && ui.name === entry.name && ui.mean === +entry.mean.toFixed(2)
        && ui.peak === entry.peak && ui.percent === +entry.percent.toFixed(1), 'Wrong stress UI ranking/metrics: ' + entry.name);
    });
  }
  try {
    report.fixture = await host('setup');
    const repeatValue = await qa.host('$.getenv("PIXELTRACE_STRESS_REPEATS") || "1"');
    const repeats = Number(repeatValue);
    check(repeats === 1 || repeats === 3, 'Expected one or three real stress repeats, got: ' + repeatValue);
    report.repeats = repeats;
    const cases = [];
    for (let round=1; round<=repeats; round++) {
      for (const count of [10,30,50]) cases.push({round,count});
    }
    for (const {round,count} of cases) {
      const label = 'stress-' + count + (round === 1 ? '' : '-r' + round);
      const section = report.cases[label] = {status:'FAIL',candidateCount:count,round};
      try {
        const info = await host('select',[count]);
        section.targets = info.layers;
        check(info.compId === report.fixture.compId && info.width === WIDTH && info.height === HEIGHT
          && info.layers.length === count && info.layers.filter(l => l.occluded).length === 1, 'Wrong 4K fixture metadata');
        const before = await host('snapshot');
        let pixels;
        const row = await qa.analyze({label,expectedLayers:count,verifyFiles:async frames => {
          pixels = await verifyFiles(frames,info,count,round === 1 && count === 50);
          return pixels;
        }});
        section.run = row;
        const after = await host('snapshot');
        section.sourceStateUnchanged = JSON.stringify(before) === JSON.stringify(after);
        check(section.sourceStateUnchanged && after.queueCount === 0, 'Stress session changed its source or queue');
        check(row.status === 'PASS', row.error || 'Stress panel analysis failed');
        check(pixels, 'No independent stress pixel evidence');
        verifyRanking(row.ranking,pixels);
        section.rankingMatchesRGBA = true;
        section.baselineHostMs = row.frames[0].hostRoundTripMs;
        const times = row.frames.slice(1).map(f => f.hostRoundTripMs);
        check(times.every(t => Number.isFinite(t) && t > 0), 'Missing observed host timing');
        section.ablationHostMs = {
          mean:times.reduce((a,b) => a+b,0)/times.length, min:Math.min(...times),max:Math.max(...times)
        };
        section.status = 'PASS';
      } catch (e) {
        section.error = String(e);
        report.errors.push(label + ': ' + section.error);
      }
      qa.checkpoint('stress',report);
    }
    qa.stage('stress.export');
    report.exportedFixture = await host('saveFixture');
    const saved = qa.path.join(qa.dir,'PixelTrace-4K-50.aep');
    check(qa.fs.statSync(saved).size > 0, 'Independent 4K stress project not saved');
    report.exportedFixture.sha256 = digest(qa.fs.readFileSync(saved));
  } catch (e) { report.errors.push(String(e)); }
  finally {
    qa.stage('stress.cleanup');
    try {
      report.cleanup = await host('cleanup');
      const c = report.cleanup;
      check(c.remaining === 0 && c.warnings.length === 0 && c.queueCount === 0 &&
        c.originalItemsUnchanged && c.returnedToPrivate, 'Stress fixture cleanup failed');
    } catch (e) { report.errors.push('cleanup: '+String(e)); }
    report.status = report.errors.length ? 'FAIL' : 'PASS';
    qa.checkpoint('stress',report);
  }
  return report;
};
