// Independent pixel oracles include a persistent per-frame marker in the ablated image.
window.runPixelTraceOffset = async function (qa) {
  const report = {status:'FAIL', cases:{}, errors:[]};
  const host = (method, args = []) => qa.fixture('PixelTraceOffset',method,args);
  const check = qa.assert;
  const sha256 = data => qa.require('crypto').createHash('sha256').update(data).digest('hex');
  const origins = {positive:6.5,negative:-6.5};
  const layout = {
    2:{marker:[2,2,6,4],target:[12,20,8,8]},
    3:{marker:[54,38,6,4],target:[32,12,16,8]}
  };
  function contains(rect,x,y) {
    const [left,top,w,h] = rect;
    return x >= left && x < left+w && y >= top && y < top+h;
  }
  function verifyPixels(frame, frameNumber, withTarget) {
    const pic = qa.codec.read(qa.fs.readFileSync(frame.evidencePath), {checkCRC:true});
    check(pic.width === 64 && pic.height === 48 && pic.depth === 8 && pic.colorType === 6, 'Expected 64x48 RGBA8');
    const {marker,target} = layout[frameNumber];
    let whitePixels = 0;
    for (let y = 0; y < pic.height; y++) {
      for (let x = 0; x < pic.width; x++) {
        const value = contains(marker,x,y) || (withTarget && contains(target,x,y)) ? 255 : 0;
        const k = (y*pic.width+x)*4;
        if (pic.data[k] !== value || pic.data[k+1] !== value || pic.data[k+2] !== value || pic.data[k+3] !== 255) {
          throw Error('Relative frame '+frameNumber+(withTarget?' baseline':' ablation')+' at ('+x+','+y+
            ') expected '+[value,value,value,255]+'; received '+Array.from(pic.data.slice(k,k+4)));
        }
        if (value) whitePixels++;
      }
    }
    return {rgbaSHA256:sha256(pic.data),pixelsChecked:pic.width*pic.height,whitePixels};
  }
  try {
    report.fixture = await host('setup');
    for (const label of Object.keys(origins)) {
      const origin = origins[label], comp = report.fixture[label];
      check(comp.displayStartTime === origin && comp.frameDuration === 0.125, 'Host rejected fixture time or frame rate');
      for (const frame of [2,3]) {
        const key = 'offset-'+label+'-'+frame;
        const entry = report.cases[key] = {status:'FAIL',origin,frame,relativeTime:frame/8,displayTime:origin+frame/8,
          marker:layout[frame].marker,target:layout[frame].target};
        try {
          const source = await host('select',[label,frame]);
          const inspect = await qa.inspect();
          check(inspect.compId === comp.id && inspect.compId === source.id && inspect.displayStartTime === origin &&
            inspect.time === frame/8 && source.time === inspect.time, 'Unexpected source playhead or composition');
          const selected = inspect.layers.filter(l => l.selected);
          entry.selected = selected.map(l => ({id:l.id,name:l.name,eligible:l.eligible}));
          check(selected.length === 2 && selected.some(l => l.id === source.activeId && l.eligible) &&
            selected.some(l => l.id === source.inactiveId && !l.eligible), 'Selected candidates do not match the current frame');
          entry.run = await qa.analyze({label:key,expectedLayers:1,verifyFiles:frames => {
            check(frames.length === 2 && frames[0].layerId === null && frames[1].layerId === source.activeId,
              'Wrong native frame sequence or active layer ID');
            return {baseline:verifyPixels(frames[0],frame,true),ablated:verifyPixels(frames[1],frame,false)};
          }});
          check(entry.run.status === 'PASS', entry.run.error || entry.run.cleanupError || 'Panel analysis failed');
          const rank = entry.run.ranking[0], rect = layout[frame].target;
          const fraction = rect[2]*rect[3]/(64*48);
          check(rank.id === source.activeId && rank.name === 'Frame '+frame+' target' && rank.peak === 255 &&
            rank.mean === +(fraction*3*255/4).toFixed(2) && rank.percent === +(100*fraction).toFixed(1),
            'Global ranking did not report the expected candidate and pixel footprint');
          entry.status = 'PASS';
        } catch (e) { entry.error = String(e); report.errors.push(key+': '+entry.error); }
        qa.checkpoint('offset',report);
      }
    }
  } catch (e) { report.errors.push(String(e)); }
  finally {
    try {
      qa.stage('offset.cleanup');
      report.cleanup = await host('cleanup');
      check(report.cleanup.itemsRestored && report.cleanup.queueItems === 0,'Offset suite left project items or queue entries');
    } catch (e) { report.errors.push('cleanup: '+String(e)); }
    report.status = report.errors.length ? 'FAIL' : 'PASS';
    qa.checkpoint('offset',report);
  }
  return report;
};
