/* Run the actual selected production layers of a collected, private MAD project copy. */
window.runPixelTraceMad = async function (qa) {
  const {fs,path,dir,codec} = qa;
  const crypto=qa.require('crypto'), call=(name,...args)=>qa.fixture('PixelTraceMad',name,args);
  const types=['characterAlpha','background','adjustment','glow','blur','blend','mask','multiPrecomp','expression','keys'];
  const report={status:'FAIL',projects:[],criteria:'Nonzero marginal change after disabling a source layer carrying the feature; individual effects and expressions are not isolated.'};
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  function hashFile(p){
    const h=crypto.createHash('sha256'), buf=qa.require('buffer').Buffer.alloc(1024*1024), fd=fs.openSync(p,'r');
    try {for(let n;(n=fs.readSync(fd,buf,0,buf.length,null))>0;)h.update(buf.subarray(0,n));}
    finally{fs.closeSync(fd);}
    return h.digest('hex');
  }
  const rgbaHash=data=>crypto.createHash('sha256').update(data).digest('hex');
  function privatePath(root,child) {
    const rel=path.relative(root,child);
    return !!rel && !rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel);
  }
  function stageSources(input,ownedFiles,ownedDirs) {
    const src=path.dirname(input.original),dst=path.dirname(input.copy);
    qa.assert(privatePath(path.join(dir,'mad-copies'),input.copy),'MAD copy must be inside private run');
    qa.assert(hashFile(input.copy)===input.sha256 && hashFile(input.original)===input.sha256,'AEP copy mismatch');
    const folders=['(素材)','(Footage)','(素材文件)'].filter(x=>fs.existsSync(path.join(src,x)));
    qa.assert(folders.length===1,'Expected an AE Collect Files project with a footage folder');
    const files=[];
    function copyDirectory(sub) {
      const from=path.join(src,sub),to=path.join(dst,sub);
      qa.assert(fs.lstatSync(from).isDirectory() && !fs.existsSync(to),'Unsupported linked or existing destination: '+sub);
      fs.mkdirSync(to); ownedDirs.push(to);
      for(const entry of fs.readdirSync(from,{withFileTypes:true})){
        const rel=path.join(sub,entry.name);
        if(entry.isDirectory()){copyDirectory(rel); continue;}
        qa.assert(entry.isFile(),'Linked media cannot be staged');
        const original=path.join(src,rel),copy=path.join(dst,rel);
        const hash=hashFile(original);
        fs.copyFileSync(original,copy,fs.constants.COPYFILE_EXCL);
        ownedFiles.push(copy);
        qa.assert(hashFile(copy)===hash,'Collected media copy hash mismatch');
        files.push({rel,original,copy,sha256:hash,bytes:fs.statSync(copy).size});
      }
    }
    copyDirectory(folders[0]);
    return files;
  }
  function bestScene(comps,profiles,seen,blocked,visits,covered,previousLayers,first) {
    let best;
    const weight=k=>covered.has(k)?1:['multiPrecomp','expression','blend'].includes(k)?22:15;
    for(const c of comps){
      if(blocked.has(c.id)||c.width*c.height>3840*2160||c.duration<=0) continue;
      const frames=new Set([0,Math.floor(c.duration*.5/c.frameDuration)]);
      const length=Math.ceil(c.duration/c.frameDuration);
      for(const l of c.layers) if(l.eligible){
        const lo=Math.max(0,l.start),hi=Math.min(c.duration,l.end);
        if(hi>lo) frames.add(Math.min(length-1,Math.floor(((lo+hi)/2)/c.frameDuration)));
      }
      for(const frame of frames){
        const time=frame*c.frameDuration;
        let available=c.layers.filter(l=>l.eligible&&l.start<=time&&l.end>time);
        const chosen=[],features=new Set();
        for(let n=0;n<5&&available.length;n++){
          const score=l=>Object.keys(l.features).filter(k=>!features.has(k)).reduce((s,k)=>s+weight(k),0);
          available.sort((a,b)=>score(b)-score(a)||(previousLayers.get(a.id)||0)-(previousLayers.get(b.id)||0)||a.index-b.index);
          const pick=available.shift();
          if(chosen.length && !score(pick)) break;
          chosen.push(pick);Object.keys(pick.features).forEach(k=>features.add(k));
        }
        const key=c.id+'-'+frame;
        if(!chosen.length || seen.has(key)) continue;
        if(covered.size&&!Array.from(features).some(k=>!covered.has(k)))continue;
        const profile=profiles.get(c.id);
        const risk=(!first&&(profile.riskSources.length||profile.unregistered.length))?110:0;
        const repeated=chosen.reduce((sum,l)=>sum+(previousLayers.get(l.id)||0),0);
        const value=Array.from(features).reduce((s,k)=>s+weight(k),0)+.04*chosen.length-risk-4*(visits.get(c.id)||0)-2*repeated;
        if(!best || value>best.value) best={comp:c,frame,chosen,value,key};
      }
    }
    return best;
  }
  function scanRGBA(before,after){
    qa.assert(before.width===after.width&&before.height===after.height&&after.depth===8&&after.colorType===6,'Invalid ablation frame dimensions or format');
    let sum=0,changed=0,nonzero=0,peak=0;
    for(let i=0;i<before.data.length;i+=4){
      const dr=Math.abs(before.data[i]-after.data[i]),dg=Math.abs(before.data[i+1]-after.data[i+1]);
      const db=Math.abs(before.data[i+2]-after.data[i+2]),da=Math.abs(before.data[i+3]-after.data[i+3]);
      const p=Math.max(dr,dg,db,da); sum+=dr+dg+db+da; peak=Math.max(peak,p);
      if(p>8) changed++;if(p) nonzero++;
    }
    return {mean:sum/before.data.length,changed,nonzero,peak,percent:100*changed/(before.width*before.height),rgbaSHA256:rgbaHash(after.data)};
  }
  const displayPercent=v=>v>0&&v<.1?'<0.1%':v>99.9&&v<100?'>99.9%':v.toFixed(1)+'%';
  function verifyRanks(ranking,selected,stats) {
    qa.assert(ranking.length===selected.length,'Unexpected number of MAD ranking rows');
    for(const l of selected){
      const ui=ranking.find(x=>Number(x.id)===l.id),m=stats[l.id];
      qa.assert(ui&&m&&Number(ui.mean)===Number(m.mean.toFixed(2))&&Number(ui.peak)===m.peak,'MAD/peak mismatch for '+l.name);
      qa.assert(ui.ratioText===displayPercent(m.percent),'Coverage label mismatch for '+l.name);
    }
  }
  function dependencyEffects(comp,all,unregistered) {
    const seen=new Set(),missing=[],riskSources=[];
    function visit(c){
      if(seen.has(c.id))return;
      seen.add(c.id);
      for(const l of c.layers){
        if(l.expressionProfile.risk)riskSources.push({comp:c.name,layer:l.name,token:l.expressionProfile.risk});
        for(const effect of l.allEffects)if(unregistered.includes(effect))missing.push({comp:c.name,layer:l.name,effect});
        if(l.sourceCompId!=null){const sub=all.get(l.sourceCompId);qa.assert(sub,'Missing imported composition dependency');visit(sub);}
      }
    }
    visit(comp);return {comps:seen.size,unregistered:missing,riskSources};
  }
  const inputs=JSON.parse(fs.readFileSync(path.join(dir,'mad-inputs.json'),'utf8').replace(/^\uFEFF/,''));
  for(const [projectIndex,input] of inputs.entries()){
    const out={title:path.basename(input.original),sourceSHA256:input.sha256,sourceBytes:input.bytes,
      cases:[],coverage:{},errors:[]};
    report.projects.push(out);
    const ownedFiles=[],ownedDirs=[],seen=new Set(),blocked=new Set(),visits=new Map(),covered=new Set(),previousLayers=new Map();
    let sources=[],manifestWritten=false,entered=false,inventory;
    try{
      qa.stage('mad.prepare.'+projectIndex);
      const native=fs.existsSync(path.join(dir,'native-ready'));
      sources=native?JSON.parse(fs.readFileSync(path.join(dir,'mad-media-'+projectIndex+'.json'),'utf8')):stageSources(input,ownedFiles,ownedDirs);
      qa.checkpoint('mad-media-'+projectIndex,sources);
      manifestWritten=true;
      out.sourceMedia={count:sources.length,bytes:sources.reduce((s,f)=>s+f.bytes,0),
        manifestSHA256:rgbaHash(sources.map(f=>f.rel+' '+f.sha256).sort().join('\n'))};
      entered=true;
      qa.stage('mad.hostLoad.'+projectIndex);
      inventory=await call('load',input.copy,sources.map(f=>f.copy));
      out.relinked=inventory.relinked;out.unresolved=inventory.unresolved;
      out.originalEnvironment=inventory.originalEnvironment;out.effectiveSettings=inventory.effectiveSettings;
      out.unregisteredEffects=inventory.unregisteredEffects;
      out.privateQueueBefore=inventory.importedQueueBefore;out.privateQueueIsolated=inventory.importedQueueDisabled;
      out.queueIsolation={method:inventory.isolation,doneEnum:inventory.doneEnum};
      out.shell={depth:inventory.projectBits,workingSpace:inventory.workingSpace,queue:inventory.queueCount};
      out.compositions=inventory.comps.map(c=>({name:c.name,width:c.width,height:c.height,layers:c.layers.length,displayStartTime:c.displayStartTime,
        features:Array.from(new Set(c.layers.flatMap(l=>Object.keys(l.features))))}));
      qa.checkpoint('mad-inventory-'+projectIndex,out);
      qa.assert(!inventory.unresolved.length,'Missing source or an asset still points outside the private media collection');
      const compById=new Map(inventory.comps.map(c=>[c.id,c]));
      const profiles=new Map(inventory.comps.map(c=>[c.id,dependencyEffects(c,compById,inventory.unregisteredEffects)]));
      out.preflightInventory=inventory.comps.map(c=>({comp:c.name,recursiveComps:profiles.get(c.id).comps,
        riskSources:profiles.get(c.id).riskSources,unregistered:profiles.get(c.id).unregistered}));
      qa.checkpoint('mad-inventory-'+projectIndex,out);
      const targetFile=path.join(dir,'mad-historical-targets.json');
      const knownRig = input.sha256==='90bf9e613a6b6101e09aad72d55b873f337786852a30085ef5460f2bad084b84';
      const targets=knownRig?[
        ['缎带右上',0,[5],['缎带右上']],['seethrough_output2',0,[1],['呆毛']],
        ['seethrough_output 2',0,[1],['front hair']],['缎带右上',12,[5],['缎带右上']]
      ]:fs.existsSync(targetFile)?JSON.parse(fs.readFileSync(targetFile,'utf8'))[input.sha256]||[]:[];
      for(let n=0;n<(inventory.comps.length>18?18:7);n++){
        if(n>=Math.max(2,targets.length) && types.every(k=>covered.has(k))) break;
        let pick;
        if(n<targets.length) {
          const [name,frame,indices,names]=targets[n], matches=inventory.comps.filter(c=>c.name===name);
          qa.assert(matches.length===1,'Missing or ambiguous historical composition '+name);
          const comp=matches[0],chosen=indices.map(idx=>comp.layers.find(l=>l.index===idx));
          qa.assert(chosen.every((layer,i)=>layer && layer.name===names[i]),'Historical layer identity mismatch in '+name);
          pick={comp,chosen,frame,key:comp.id+'-'+frame};
        } else pick=bestScene(inventory.comps,profiles,seen,blocked,visits,covered,previousLayers,n===0);
        if(!pick) break;
        if(n>=Math.max(3,targets.length) && !pick.chosen.some(l=>Object.keys(l.features).some(k=>!covered.has(k))) && covered.size) break;
        seen.add(pick.key);visits.set(pick.comp.id,1+(visits.get(pick.comp.id)||0));
        for(const l of pick.chosen)previousLayers.set(l.id,1+(previousLayers.get(l.id)||0));
        const relativeTime=pick.frame*pick.comp.frameDuration;
        const row={comp:pick.comp.name,id:pick.comp.id,frame:pick.frame,width:pick.comp.width,height:pick.comp.height,
          relativeTime,displayStartTime:pick.comp.displayStartTime,expectedQueueTime:pick.comp.displayStartTime+relativeTime,
          layers:pick.chosen.map(l=>({id:l.id,name:l.name,index:l.index,features:Object.keys(l.features),effects:l.effects,
            nestedDepth:l.depth,masks:l.masks,blend:l.blend})),status:'FAIL',stats:{},
          dependencyEffects:profiles.get(pick.comp.id)};
        out.cases.push(row);
        try{
          row.selection=await call('select',pick.comp.id,pick.frame,pick.chosen.map(l=>l.id));
          qa.assert(Math.abs(row.selection.time-relativeTime)<pick.comp.frameDuration/1000,'AE playhead did not reach requested frame');
          qa.checkpoint('mad-current-'+projectIndex,row);
          const flags=await call('flags',pick.comp.id);
          let template;
          const result=await qa.analyze({label:'mad-'+projectIndex+'-'+(n+1),expectedLayers:pick.chosen.length,verifyFiles:async frames=>{
            qa.assert(frames.length===pick.chosen.length+1 && frames[0].layerId==null,'Incomplete MAD render sequence');
            const base=codec.read(fs.readFileSync(frames[0].evidencePath),{checkCRC:true});
            qa.assert(base.width===row.width&&base.height===row.height&&base.colorType===6&&base.depth===8,'Invalid MAD baseline');
            template=frames[0].template;
            row.baselineRGBA=rgbaHash(base.data);
            fs.copyFileSync(frames[0].evidencePath,path.join(dir,'mad-case-'+n+'-baseline.png'),fs.constants.COPYFILE_EXCL);
            for(const f of frames.slice(1)){
              qa.assert(pick.chosen.some(l=>l.id===f.layerId)&&!row.stats[f.layerId],'Unexpected MAD layer mapping');
              row.stats[f.layerId]=scanRGBA(base,codec.read(fs.readFileSync(f.evidencePath),{checkCRC:true}));
            }
          }});
          row.run=result;row.sourceStateUnchanged=same(flags,await call('flags',pick.comp.id));
          qa.assert(row.sourceStateUnchanged,'Source layers or render queue changed during ablation');
          qa.assert(result.status==='PASS',result.error||'Real panel analysis failed');
          verifyRanks(result.ranking,pick.chosen,row.stats);
          qa.assert(!row.dependencyEffects.unregistered.length,'Unregistered effects in composition dependencies: '+JSON.stringify(row.dependencyEffects.unregistered));
          qa.assert(template,'Missing host output template for independent baseline check');
          const caseId=100*projectIndex+n;
          const ref=await call('reference',pick.comp.id,template,caseId);
          row.directReferenceSpan=ref.span;
          const refDir=path.join(dir,'mad-reference-'+caseId);
          qa.assert(path.dirname(path.resolve(ref.path))===path.resolve(refDir),'Unexpected reference output');
          try {
            qa.assert(Math.abs(ref.span.displayTime-row.expectedQueueTime)<pick.comp.frameDuration/1000 &&
              ref.span.sequenceFrame===ref.span.expectedFrame,
              'Direct reference did not use the requested composition display frame');
            const original=codec.read(fs.readFileSync(ref.path),{checkCRC:true});
            row.directSourceRGBA=rgbaHash(original.data);
            fs.copyFileSync(ref.path,path.join(dir,'mad-case-'+n+'-direct.png'),fs.constants.COPYFILE_EXCL);
            qa.assert(original.width===row.width&&original.height===row.height&&row.directSourceRGBA===row.baselineRGBA,
              'Direct original composition render differs from duplicated baseline');
          } finally {fs.unlinkSync(ref.path); fs.rmdirSync(refDir);}
          for(const l of pick.chosen){
            if(!row.stats[l.id].nonzero) continue;
            for(const type of Object.keys(l.features)){
              if(type==='characterAlpha'){
                const png=codec.read(fs.readFileSync(l.sourceFile),{checkCRC:true});
                let someTransparent=false,someVisible=false;
                for(let i=3;i<png.data.length&&!(someTransparent&&someVisible);i+=4){if(png.data[i]<255)someTransparent=true;if(png.data[i]>0)someVisible=true;}
                if(!someTransparent||!someVisible) continue;
                row.transparentAssetEvidence={layerId:l.id,file:path.basename(l.sourceFile),someTransparent,someVisible};
              }
              covered.add(type);
            }
          }
          const repeat=await call('reference',pick.comp.id,template,caseId+1000);
          try {
            row.repeatRGBA=rgbaHash(codec.read(fs.readFileSync(repeat.path),{checkCRC:true}).data);
            fs.copyFileSync(repeat.path,path.join(dir,'mad-case-'+n+'-repeat.png'),fs.constants.COPYFILE_EXCL);
            qa.assert(row.repeatRGBA===row.baselineRGBA,'Repeated native source render differs from production baseline');
          } finally { fs.unlinkSync(repeat.path);fs.rmdirSync(path.dirname(repeat.path)); }
          row.status='PASS';
        }catch(e){
          row.error=String(e);
          if(row.run && row.run.panelError && /表达式|缺失|队列|代理|暂不支持/.test(row.run.panelError))blocked.add(pick.comp.id);
          const bridgeError=row.run && row.run.bridge.find(b=>!b.ok && b.method==='begin');
          const location=bridgeError && /无法验证副本与原图一致：(.+?) \/ (.+?) \/ (.+)$/.exec(bridgeError.error);
          if(location)try{row.expressionDiagnostic=await call('diagnose',pick.comp.id,...location.slice(1));}
          catch(err){row.expressionDiagnosticError=String(err);}
        }
        qa.checkpoint('mad-progress',report);
      }
    }catch(e){out.errors.push(String(e));qa.checkpoint('mad-error-'+projectIndex,out);}
    finally{
      if(entered)try{out.cleanup=await call('cleanup');qa.assert(!out.cleanup.remainingItems.length&&(!out.cleanup.started||!out.cleanup.queueCount||out.cleanup.originalQueueUnchanged),'MAD cleanup mismatch');}
      catch(e){out.errors.push(String(e));}
      if(manifestWritten)out.privateMediaCleanup='delegated until owned AE process exit; see runner evidence';
      else{
        // Staging failed before any AE call. No directory is removed recursively.
        const errors=[];
        for(const copy of ownedFiles){
          try{qa.assert(privatePath(path.dirname(input.copy),copy),'Unexpected partial media path');fs.unlinkSync(copy);}
          catch(e){errors.push(String(e));}
        }
        for(const folder of ownedDirs.reverse()){
          try{qa.assert(privatePath(path.dirname(input.copy),folder),'Unexpected partial media folder');fs.rmdirSync(folder);}
          catch(e){errors.push(String(e));}
        }
        out.partialStagingCleanup={files:ownedFiles.length,directories:ownedDirs.length,errors};
        if(errors.length)out.errors.push('Partial staging cleanup failed: '+errors.join('; '));
      }
      try{
        out.protection={aepOriginal:hashFile(input.original)===input.sha256,copyUnchanged:hashFile(input.copy)===input.sha256,
          allMediaOriginals:sources.length>0&&sources.every(f=>hashFile(f.original)===f.sha256)};
        qa.assert(Object.values(out.protection).every(Boolean),'Source protection hash mismatch');
      }catch(e){out.errors.push(String(e));}
    }
    for(const k of types){
      const exists=inventory&&inventory.comps.some(c=>c.layers.some(l=>l.features[k]));
      out.coverage[k]=covered.has(k)?'PASS':!inventory?'NOT_INSPECTED':!exists?'NOT_FOUND':out.cases.some(c=>c.layers.some(l=>l.features.includes(k)))?'ATTEMPTED_NOT_CONFIRMED':'NOT_RENDERED';
    }
    out.status=out.errors.length||!out.cases.some(c=>c.status==='PASS')?'FAIL':out.cases.some(c=>c.status==='FAIL')||covered.size<types.length?'PARTIAL':'PASS';
    qa.checkpoint('mad-progress',report);
  }
  report.status=report.projects.length && report.projects.every(p=>p.status==='PASS')?'PASS':
    report.projects.some(p=>p.status!=='FAIL')?'PARTIAL':'FAIL';
  return report;
};
