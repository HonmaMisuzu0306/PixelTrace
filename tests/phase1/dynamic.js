window.runPixelTraceDynamic = async function (qa) {
  const report = {status:'RUNNING', cases:{}, errors:[]};
  const invoke = (method,args=[]) => qa.fixture('PixelTraceDynamic',method,args);
  const hash = bytes => qa.require('crypto').createHash('sha256').update(bytes).digest('hex');
  const dependencies = {dependency:'same composition / Driver.rotation and Driver.active',missing:'missing layer / Missing driver',
    nestedWiggle:'shared nested composition',maskedWiggle:'occluding layer / Cover',maskedRandom:'occluding layer / Cover',
    dependentWiggle:'Follower.rotation reads Driver.active and the wiggle-driven Driver.rotation'};
  const filter = await qa.host('$.getenv("PIXELTRACE_QA_DYNAMIC_CASES") || ""');
  const matrix = ['emptyWiggle','wiggle','nestedWiggle','maskedWiggle','valueWiggle','valueWiggleArgs','time','valueAtTime','random','seeded','dependency','missing','invalid','maskedRandom','dependentWiggle'];
  const cases = filter ? filter.split(',') : matrix;
  qa.assert(cases.every(key => matrix.includes(key)) && new Set(cases).size===cases.length,'Invalid dynamic case filter');
  const evidenceOnly = await qa.host('$.getenv("PIXELTRACE_QA_DYNAMIC_NATIVE_ONLY") || ""') === '1';
  report.scope = evidenceOnly ? 'native-only' : 'native-and-panel';
  for (const key of cases) {
    const entry = report.cases[key] = {externalDependency:dependencies[key] || null,frames:[], errors:[]};
    try {
      entry.setup = await invoke('setup',[key]);
      for (const frame of [0,6]) {
        qa.stage('dynamic.'+key+'.'+frame);
        const row = await invoke('probe',[key,frame]);
        entry.frames.push(row);
        const images = {};
        row.rgba = {};
        for (const [role,file] of Object.entries(row.files)) {
          const image = qa.codec.read(qa.fs.readFileSync(file),{checkCRC:true});
          qa.assert(image.width===128 && image.height===80 && image.colorType===6 && image.depth===8,'Invalid native PNG '+role);
          images[role]=image.data;
          row.rgba[role]=hash(image.data);
        }
        qa.assert(Object.keys(row.files).length===8,'Native direct or ablated PNG unavailable: '+JSON.stringify(row.errors));
        const pixels = row.rgba;
        row.evaluates = !entry.setup.assignmentError && row.source.enabled && !row.source.expressionError && !row.source.evaluationError;
        row.sourceRepeat = pixels.sourceA===pixels.sourceB;
        row.copyRepeat = pixels.copyA===pixels.copyB;
        row.sourceEqualsCopy = pixels.sourceA===pixels.copyA;
        row.ablatedRepeat = pixels.copyOffA===pixels.copyOffB && pixels.sourceOffA===pixels.sourceOffB;
        row.ablatedMatchesSource = pixels.copyOffA===pixels.sourceOffA;
        row.dependentPixelsChanged=0;
        for(let y=0;y<80;y++) for(let x=64;x<128;x++) {
          const offset=(y*128+x)*4;
          if (!images.copyA.subarray(offset,offset+4).equals(images.copyOffA.subarray(offset,offset+4))) row.dependentPixelsChanged++;
        }
        if(key==='dependency' || key==='dependentWiggle')
          qa.assert(row.dependentPixelsChanged>0,'Removing Driver did not change the dependent green layer');
        const stable = row.sourceRepeat && row.copyRepeat && row.sourceEqualsCopy && row.ablatedRepeat && row.ablatedMatchesSource;
        row.expectedResult = !row.evaluates ? 'expression error' : stable ? 'render' : 'uncertain';
        if (!evidenceOnly) {
          const selection=await qa.inspect();
          qa.assert(selection.compId===entry.setup.sourceId && Math.abs(selection.time-row.time)<0.00001,
            'The panel was not looking at the original fixture and requested time');
          const mismatch = row.expectedResult==='uncertain', invalid = row.expectedResult==='expression error';
          row.panel = await qa.analyze({label:'dynamic.'+key+'.'+frame,expectedLayers:1,
            expectedError:invalid ? /表达式报错|分析失败/ : mismatch ? /结果不确定/ : undefined,
            verifyFiles:invalid || mismatch ? undefined : frames => {
              const recorded=frames.map(f=>hash(qa.codec.read(qa.fs.readFileSync(f.evidencePath),{checkCRC:true}).data));
              qa.assert(recorded[0]===pixels.sourceA && recorded[1]===pixels.sourceOffA,
                'Panel baseline or ablation differs from independently rendered source');
              return {baselineRGBA:recorded[0],ablatedRGBA:recorded[1]};
            }});
          if(row.panel.status!=='PASS') {
            const issue=key+' frame '+frame+': '+(row.panel.error || row.panel.cleanupError || 'Unexpected panel status');
            entry.errors.push(issue);report.errors.push(issue);
          }
        }
        qa.checkpoint('dynamic',report);
      }
      entry.sourceChangesAcrossTime = entry.frames[0].rgba.sourceA!==entry.frames[1].rgba.sourceA;
      if (['time','valueAtTime','dependency'].includes(key)) qa.assert(entry.sourceChangesAcrossTime,'Expected time-dependent pixels');
    } catch(e){entry.errors.push(String(e));report.errors.push(key+': '+String(e));}
    finally {
      try {entry.cleanup = await invoke('cleanup');qa.assert(entry.cleanup.queueItems===0,'Temporary queue item remained');}
      catch(e){entry.errors.push(String(e));report.errors.push(key+' cleanup: '+String(e));}
      qa.checkpoint('dynamic',report);
    }
  }
  report.status=report.errors.length?'FAIL':'PASS';
  qa.checkpoint('dynamic',report);
  return report;
};
