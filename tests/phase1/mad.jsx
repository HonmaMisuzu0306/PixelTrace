// Only loaded into the private QA extension. All editable items come from an imported copy.
(function () {
    var path = $.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!path) return;
    var root = Folder(path), marker = File(root.fullName + "/launch.marker");
    var shell = File(root.fullName + "/fixture.aep"), imported = null, prior = null, originalItems=null;
    var comps = {}, importedQueue=null, archivedQueue=null, importedFile=null, surveyQueue=null, expressionChecks=[], originalSettings=null, settingsKeys=["bitsPerChannel","workingSpace","linearizeWorkingSpace","linearBlending","compensateForSceneReferredProfiles","expressionEngine","gpuAccelType"],
        featureGroups = ["ADBE Transform Group","ADBE Effect Parade","ADBE Mask Parade",
        "ADBE Root Vectors Group","ADBE Text Properties","ADBE Time Remapping","ADBE Material Options Group"],
        diagnosticGroups=featureGroups.concat(["ADBE MTrackers","ADBE Audio Group","ADBE Camera Options Group",
        "ADBE Light Options Group","ADBE Layer Styles","ADBE Layer Overrides","ADBE Extrsn Options Group"]);
    function fail(msg) { throw Error(msg); }
    function record(event) {
        var f=File(root.fullName+"/mad-host.jsonl");
        f.encoding="UTF-8";
        if(!f.open("a")) fail("Cannot append independent host checkpoint");
        try { f.writeln(json({at:new Date().getTime(),event:event,project:app.project.file?app.project.file.fsName:null})); }
        finally { f.close(); }
    }
    function guard() {
        if (!marker.exists || !app.project.file || shell.fsName !== app.project.file.fsName)
            fail("Not the owned Phase 1 shell");
    }
    function json(x) {
        if (x === undefined || x === null) return "null";
        if (typeof x === "string") return '"' + x.replace(/["\\\x00-\x1f\u2028\u2029]/g,function(c) {
            return c==='"' || c==='\\' ? '\\'+c : '\\u'+("000"+c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        if (typeof x === "number" || typeof x === "boolean") return String(x);
        var p=[],k;
        if (x instanceof Array) { for(k=0;k<x.length;k++) p.push(json(x[k])); return "["+p.join(",")+"]"; }
        for(k in x) if(x.hasOwnProperty(k)) p.push(json(k)+":"+json(x[k]));
        return "{"+p.join(",")+"}";
    }
    function valid(o) { return o && isValid(o); }
    function queueState() {
        var q=app.project.renderQueue, rows=[];
        for(var i=1;i<=q.numItems;i++){
            var item=q.item(i),files=[];
            for(var j=1;j<=item.numOutputModules;j++){var f=item.outputModule(j).file;files.push(f?f.fsName:null);}
            rows.push({compId:item.comp.id,comp:item.comp.name,render:!!item.render,status:String(item.status),
                timeStart:item.timeSpanStart,timeDuration:item.timeSpanDuration,files:files});
        }
        return rows;
    }
    function sameQueueLayout(a,b) {
        if(a.length!==b.length) return false;
        for(var i=0;i<a.length;i++) {
            if(a[i].compId!==b[i].compId || a[i].timeStart!==b[i].timeStart || a[i].timeDuration!==b[i].timeDuration ||
                json(a[i].files)!==json(b[i].files)) return false;
        }
        return true;
    }
    function isolateQueue(enabled) {
        guard();var q=app.project.renderQueue,now=queueState(),i;
        if(!importedQueue || !sameQueueLayout(now,importedQueue) || q.rendering) fail("Unexpected private imported queue layout");
        for(i=0;i<now.length;i++){
            if(!comps[now[i].compId] || originalItems[now[i].compId]) fail("Queue item outside the imported private MAD folder");
            if(q.item(i+1).status===RQItemStatus.DONE)continue;
            if(q.item(i+1).render!==Boolean(enabled&&importedQueue[i].render))q.item(i+1).render=Boolean(enabled&&importedQueue[i].render);
        }
        var after=queueState();if(!sameQueueLayout(now,after)) fail("Imported queue paths or times changed");
        if(enabled && json(after)!==json(importedQueue)) fail("Could not restore imported queue status");
        for(i=0;i<after.length;i++) if(!enabled && after[i].render && q.item(i+1).status!==RQItemStatus.DONE) fail("Imported queue item is still enabled");
        return after;
    }
    function settings(){
        var s={};
        for(var i=0;i<settingsKeys.length;i++){var k=settingsKeys[i],v=app.project[k]; if(v!==undefined) s[k]=v;}
        return s;
    }
    function describeSettings(s){
        var out={};for(var k in s) if(s.hasOwnProperty(k)) out[k]=k==="gpuAccelType"?String(s[k]):s[k];
        return out;
    }
    function applySettings(s){
        for(var i=0;i<settingsKeys.length;i++){var k=settingsKeys[i];if(s.hasOwnProperty(k)&&String(app.project[k])!==String(s[k])) app.project[k]=s[k];}
        for(i=0;i<settingsKeys.length;i++){k=settingsKeys[i]; if(s.hasOwnProperty(k)&&String(app.project[k])!==String(s[k])) fail("Could not match MAD project setting: "+k);}
    }
    function expressionSummary(p) {
        var text=String(p.expression||""), token=/\bthisComp\s*\.\s*(name|id)\b|\bcomp\s*\(|\b(random|gaussRandom|wiggle|seedRandom)\s*\(/.exec(text);
        return {enabled:p.expressionEnabled,chars:text.length,guardToken:token?token[0]:null,
            excerpt:text.length<=180?text:token?text.substr(Math.max(0,token.index-25),80):null};
    }
    function diagnose(compId,compName,layerName,propName) {
        guard();var visited={},output=[];
        function visit(p,route,c,l) {
            if(!p)return;
            if(p.propertyType!==PropertyType.PROPERTY){
                for(var k=1;k<=p.numProperties;k++)visit(p.property(k),route.concat([k]),c,l);
                return;
            }
            if(p.name!==propName||!p.canSetExpression||!p.expressionEnabled)return;
            var row={id:expressionChecks.length,comp:c.name,width:c.width,height:c.height,numLayers:c.numLayers,
                layer:l.name,layerIndex:l.index,property:p.name,matchName:p.matchName,route:route,imported:expressionSummary(p)};
            expressionChecks.push({record:row,text:String(p.expression)});output.push(row);
        }
        function walk(c) {
            if(visited[c.id])return;visited[c.id]=true;
            for(var i=1;i<=c.numLayers;i++){
                var l=c.layer(i);
                if(c.name===compName&&l.name===layerName)
                    for(var g=0;g<diagnosticGroups.length;g++)visit(l.property(diagnosticGroups[g]),[diagnosticGroups[g]],c,l);
                if(l.source instanceof CompItem)walk(l.source);
            }
        }
        var c=comps[compId];if(!valid(c))fail("Not an imported comp");
        walk(c);return output;
    }
    function compareExpressions() {
        var output=[];
        for(var n=0;n<expressionChecks.length;n++){
            var check=expressionChecks[n],r=check.record,matches=[];
            for(var i=1;i<=app.project.numItems;i++){
                var c=app.project.item(i);
                if(!(c instanceof CompItem)||c.name!==r.comp||c.width!==r.width||c.height!==r.height||c.numLayers!==r.numLayers)continue;
                var l=c.layer(r.layerIndex);if(l.name!==r.layer)continue;
                var p=l;
                for(var k=0;k<r.route.length&&p;k++)p=p.property(r.route[k]);
                if(!p||p.name!==r.property||p.matchName!==r.matchName||!p.canSetExpression)continue;
                matches.push({original:expressionSummary(p),textIdentical:String(p.expression)===check.text});
            }
            output.push({diagnosticId:r.id,matchCount:matches.length,detail:matches.length===1?matches[0]:null});
        }
        return output;
    }
    function survey(file,compare) {
        if(app.project.renderQueue.numItems) fail("Cannot leave a nonempty QA render queue");
        record("survey.closeShell.begin");
        app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
        record("survey.closeShell.end");
        var loaded=null;
        try {
            record("survey.openCopy.begin");
            loaded=app.open(file);
            record("survey.openCopy.end");
            // AE opens older files as a converted, unsaved Project. The exact
            // Project returned by this synchronous open belongs to the staged copy.
            if(!loaded || !loaded.numItems || loaded.numItems!==app.project.numItems ||
                loaded.item(1).id!==app.project.item(1).id ||
                (app.project.file && app.project.file.fsName!==file.fsName)) fail("AE did not open the private MAD copy");
            var rows=queueState(),i;
            var sources=0,missing=0,cs=[];
            for(i=1;i<=app.project.numItems;i++){
                var a=app.project.item(i);
                if(a instanceof CompItem)cs.push({name:a.name,width:a.width,height:a.height,renderer:a.renderer,displayStartTime:a.displayStartTime});
                if(a instanceof FootageItem&&a.file){sources++;if(a.footageMissing)missing++;}
            }
            return {values:settings(),queue:rows,footage:sources,missing:missing,comps:cs,convertedUnsaved:!loaded.file,
                expressionComparison:compare?compareExpressions():[]};
        } finally {
            if(app.project.file && app.project.file.fsName!==file.fsName) fail("Unexpected active project during MAD survey");
            record("survey.closeCopy.begin");
            if(loaded) loaded.close(CloseOptions.DO_NOT_SAVE_CHANGES);
            else if(app.project.file || !app.project.numItems) app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
            else fail("Unexpected unsaved project was left untouched");
            record("survey.closeCopy.end");
            app.open(shell);guard();record("survey.reopenShell.end");
        }
    }
    // Count known problematic constructs only to order test scenes. Actual
    // acceptance always comes from the production guard and a real render.
    function propFlags(p, result, profile) {
        if (!p) return;
        if (p.propertyType === PropertyType.PROPERTY) {
            if (p.numKeys > 0) result.keys = true;
            if (p.canSetExpression && p.expressionEnabled) {
                result.expression = true; profile.total++;
                var s=String(p.expression),rules=[/\bthisComp\s*\.\s*name\b/,/\bthisComp\s*\.\s*id\b/,
                    /\bcomp\s*\(/,/\brandom\s*\(/,/\bgaussRandom\s*\(/,/\bwiggle\s*\(/,/\bseedRandom\s*\(/];
                for(var r=0;r<rules.length;r++){var m=rules[r].exec(s);if(m){profile.risk=m[0];break;}}
            }
            return;
        }
        for(var n=1; n<=p.numProperties; n++) propFlags(p.property(n),result,profile);
    }
    function depth(c, cache) {
        if (cache[c.id] !== undefined) return cache[c.id];
        cache[c.id]=0;
        var best=0;
        for (var i=1;i<=c.numLayers;i++) {
            var s=c.layer(i).source;
            if(s instanceof CompItem) best=Math.max(best,1+depth(s,cache));
        }
        cache[c.id]=best; return best;
    }
    function info(l, cache) {
        var s=l.source, fs=s && s instanceof FootageItem && s.file ? s.file.fsName : null;
        var flags={}, fx=[], allEffects=[],effect=l.property("ADBE Effect Parade"), masks=l.property("ADBE Mask Parade");
        if(l.adjustmentLayer) flags.adjustment=true;
        if(l.blendingMode !== undefined && l.blendingMode !== BlendingMode.NORMAL) flags.blend=true;
        if(masks && masks.numProperties>0) flags.mask=true;
        if(fs && /(?:[\\\/](?:bg|背景)[\\\/]|[\\\/]bg\d)/i.test(fs)) flags.background=true;
        if(fs && /(?:[\\\/]立绘[\\\/]|[\\\/]st[-_])/i.test(fs) && s.mainSource.hasAlpha) flags.characterAlpha=true;
        var levels=s instanceof CompItem ? 1+depth(s,cache) : 0;
        if(levels>=2) flags.multiPrecomp=true;
        if (effect) for(var j=1;j<=effect.numProperties;j++) {
            var f=effect.property(j);
            allEffects.push(f.matchName);
            if (!f.enabled) continue;
            fx.push(f.matchName);
            if(/glow|辉光|发光/i.test(f.matchName+" "+f.name)) flags.glow=true;
            if(/blur|模糊/i.test(f.matchName+" "+f.name)) flags.blur=true;
        }
        var profile={total:0,risk:null};
        for(var g=0;g<diagnosticGroups.length;g++) propFlags(l.property(diagnosticGroups[g]),flags,profile);
        return {id:l.id,index:l.index,name:l.name,features:flags,effects:fx,allEffects:allEffects,
            sourceCompId:s instanceof CompItem?s.id:null,expressionProfile:profile,sourceFile:fs,depth:levels,
            blend:String(l.blendingMode),masks:masks ? masks.numProperties : 0,enabled:!!l.enabled,
            eligible:!!l.enabled && !l.guideLayer && !!l.hasVideo && !l.nullLayer && !(l instanceof CameraLayer) && !(l instanceof LightLayer),
            start:Math.min(l.inPoint,l.outPoint),end:Math.max(l.inPoint,l.outPoint)};
    }
    function load(filePath, files) {
        guard(); if (imported) fail("Already imported");
        var file=File(filePath), safePrefix=Folder(root.fullName+"/mad-copies").fsName.toLowerCase()+"\\";
        if (!file.exists || file.fsName.toLowerCase().indexOf(safePrefix)!==0) fail("Unsafe MAD copy");
        if(File(root.fullName+"/native-ready").exists) {
            var result=[],issues=[],count=0,cacheNative={},knownNative={},unknownNative={},reg=app.effects;
            for(var r=0;r<reg.length;r++)knownNative[reg[r].matchName]=true;
            for(var n=1;n<=app.project.numItems;n++) {
                var entry=app.project.item(n);
                if(entry instanceof FootageItem && entry.file) {
                    count++;
                    if(entry.footageMissing || entry.file.fsName.toLowerCase().indexOf(file.parent.fsName.toLowerCase()+"\\")!==0)
                        issues.push({id:entry.id,name:entry.name,path:entry.file.fsName});
                }
                if(!(entry instanceof CompItem))continue;
                comps[entry.id]=entry;
                var layers=[];
                for(var m=1;m<=entry.numLayers;m++){
                    var layer=info(entry.layer(m),cacheNative);layers.push(layer);
                    for(var f=0;f<layer.allEffects.length;f++)if(!knownNative[layer.allEffects[f]])unknownNative[layer.allEffects[f]]=true;
                }
                result.push({id:entry.id,name:entry.name,width:entry.width,height:entry.height,duration:entry.duration,
                    displayStartTime:entry.displayStartTime,frameDuration:entry.frameDuration,depth:depth(entry,cacheNative),layers:layers});
            }
            var unknownList=[];for(var key in unknownNative)if(unknownNative.hasOwnProperty(key))unknownList.push(key);
            importedQueue=queueState();surveyQueue=importedQueue;originalItems={};
            var disabledNative=isolateQueue(false);
            return {comps:result,relinked:[],unresolved:issues,unregisteredEffects:unknownList,importedQueueBefore:importedQueue,
                importedQueueDisabled:disabledNative,isolation:"temporarily unchecked only the native disposable copy queue",doneEnum:String(RQItemStatus.DONE),
                originalEnvironment:{settings:describeSettings(settings()),queue:surveyQueue,footage:count,missingFootage:issues.length},
                effectiveSettings:describeSettings(settings()),projectBits:app.project.bitsPerChannel,
                workingSpace:app.project.workingSpace,queueCount:importedQueue.length};
        }
        app.beginSuppressDialogs();
        var fix=[],missing=[],out=[],cache={},original;
        try {
            original=survey(file); importedFile=file; surveyQueue=original.queue;
            prior=app.project.activeItem; originalItems={};
            for (var i=1;i<=app.project.numItems;i++) originalItems[app.project.item(i).id]=true;
            originalSettings=settings();applySettings(original.values);
            record("load.import.begin");
            imported=app.project.importFile(new ImportOptions(file));
            record("load.import.end");
            if (!(imported instanceof FolderItem)) fail("Import did not produce a project folder");
            var byName={};
            for(i=0;i<files.length;i++){
                var ff=File(files[i]),key=decodeURI(ff.name).toLowerCase();
                if(!byName[key]) byName[key]=[];
                byName[key].push(ff);
            }
            for(i=1;i<=app.project.numItems;i++){
                var it=app.project.item(i);
                if(originalItems[it.id] || !(it instanceof FootageItem) || !it.file) continue;
                var input=it.file,choices=byName[decodeURI(input.name).toLowerCase()] || [],local=false;
                for(var k=0;k<choices.length;k++) if(input.fsName.toLowerCase()===choices[k].fsName.toLowerCase()) local=true;
                // A plain replace can flatten PSD sublayers or an image sequence.
                // Those sources must already resolve into the intact collection.
                var layered=/\.(psd|psb|ai|pdf)$/i.test(input.name);
                var sequence=!it.mainSource.isStill && /\.(png|tif|tiff|exr|jpg|jpeg|dpx|tga)$/i.test(input.name);
                if((!local || it.footageMissing) && choices.length===1 && !layered && !sequence) {
                    it.replace(choices[0]);
                    fix.push({id:it.id,name:it.name});
                }
                if(it.footageMissing || !it.file || it.file.fsName.toLowerCase().indexOf(file.parent.fsName.toLowerCase()+"\\")!==0)
                    missing.push({id:it.id,name:it.name});
            }
            for(i=1;i<=app.project.numItems;i++) {
                var c=app.project.item(i);
                if(originalItems[c.id] || !(c instanceof CompItem)) continue;
                comps[c.id]=c;
                var arr=[];
                for(var j=1;j<=c.numLayers;j++) arr.push(info(c.layer(j),cache));
                out.push({id:c.id,name:c.name,width:c.width,height:c.height,duration:c.duration,displayStartTime:c.displayStartTime,
                    frameDuration:c.frameDuration,depth:depth(c,cache),layers:arr});
            }
        } finally { app.endSuppressDialogs(false); }
        var known={},missingEffects={},registry=app.effects;
        for(i=0;i<registry.length;i++)known[registry[i].matchName]=true;
        for(i=0;i<out.length;i++)for(var j=0;j<out[i].layers.length;j++)for(var k=0;k<out[i].layers[j].allEffects.length;k++){
            var fxName=out[i].layers[j].allEffects[k];if(!known[fxName])missingEffects[fxName]=true;
        }
        var unknown=[];for(var fxKey in missingEffects)if(missingEffects.hasOwnProperty(fxKey))unknown.push(fxKey);
        importedQueue=queueState();
        var beforeQueue=importedQueue,completed=beforeQueue.length>0;
        for(i=0;i<beforeQueue.length;i++) {
            if(!comps[beforeQueue[i].compId]||originalItems[beforeQueue[i].compId]||app.project.renderQueue.rendering)
                fail("Cannot isolate queue outside imported private folder");
            if(app.project.renderQueue.item(i+1).status!==RQItemStatus.DONE) completed=false;
        }
        if(completed){
            // Historical items expose a read-only render switch. Remove only
            // these imported copies; the original queue survives in the staged AEP.
            archivedQueue=beforeQueue;
            for(i=beforeQueue.length;i>0;i--) app.project.renderQueue.item(i).remove();
            importedQueue=queueState();
            if(importedQueue.length) fail("Completed private import queue was not isolated");
        }
        var isolated=isolateQueue(false);
        return {comps:out,relinked:fix,unresolved:missing,unregisteredEffects:unknown,importedItemCount:app.project.numItems,
            importedQueueBefore:beforeQueue,importedQueueDisabled:isolated,doneEnum:String(RQItemStatus.DONE),
            isolation:completed ? "removed imported DONE items; staged AEP queue retained" : "temporarily disabled imported queue",
            originalEnvironment:{settings:describeSettings(original.values),queue:original.queue,footage:original.footage,
                missingFootage:original.missing,comps:original.comps,convertedUnsaved:original.convertedUnsaved},effectiveSettings:describeSettings(settings()),
            projectBits:app.project.bitsPerChannel,workingSpace:app.project.workingSpace,queueCount:app.project.renderQueue.numItems};
    }
    function select(compId,frame,ids) {
        guard(); var c=comps[compId]; if(!valid(c)) fail("Not an imported comp");
        c.openInViewer(); c.time=frame*c.frameDuration;
        for(var i=1;i<=c.numLayers;i++) c.layer(i).selected=false;
        for(var j=0;j<ids.length;j++) {
            var found=false; for(i=1;i<=c.numLayers;i++) if(c.layer(i).id===ids[j]) {c.layer(i).selected=true;found=true;break;}
            if(!found) fail("Selected layer disappeared");
        }
        return {comp:c.id,time:c.time,displayStartTime:c.displayStartTime,displayTime:c.displayStartTime+c.time};
    }
    function flags(id) {
        var c=comps[id],rows=[]; if(!valid(c)) fail("Not our comp");
        for(var i=1;i<=c.numLayers;i++){var l=c.layer(i); rows.push([l.id,l.index,l.name,!!l.enabled,!!l.solo,!!l.locked,!!l.selected,l.source?l.source.id:null]);}
        return {comp:c.id,time:c.time,layers:rows,queueCount:app.project.renderQueue.numItems};
    }
    function reference(id,template,caseId) {
        guard(); var c=comps[id],q=app.project.renderQueue;
        if(!valid(c)||typeof template!=="string"||!template||!/^[0-9]+$/.test(String(caseId))) fail("Invalid direct reference request");
        var priorQueue=queueState();
        if(q.rendering||!importedQueue||!sameQueueLayout(priorQueue,importedQueue)) fail("Unexpected direct-render queue state");
        for(var i=0;i<priorQueue.length;i++){
            var state=q.item(i+1).status;
            if(state===RQItemStatus.DONE)continue;
            if(priorQueue[i].render||!comps[priorQueue[i].compId]||state===RQItemStatus.QUEUED||
                state===RQItemStatus.RENDERING||state===RQItemStatus.WILL_CONTINUE) fail("Unrelated active queue item");
        }
        var folder=Folder(root.fullName+"/mad-reference-"+caseId);
        if(folder.exists || !folder.create()) fail("Reference folder unavailable");
        var item=null, start=c.workAreaStart, duration=c.workAreaDuration, offset=c.displayStartTime!==0;
        try {
            if(offset) {
                c.workAreaStart=0; c.workAreaDuration=c.duration;
                c.workAreaStart=c.time; c.workAreaDuration=c.frameDuration;
            }
            item=q.items.add(c);
            if(item.numOutputModules!==1) fail("Direct reference requires one private output module");
            item.outputModule(1).applyTemplate(template);
            item.outputModule(1).postRenderAction=PostRenderAction.NONE;
            var req={"Resolution":"Full","Quality":"Current Settings","Effects":"Current Settings","Proxy Use":"Current Settings",
                "Solo Switches":"Current Settings","Guide Layers":"All Off","Color Depth":"Current Settings","Motion Blur":"Current Settings",
                "Frame Blending":"Current Settings","Field Render":"Off","3:2 Pulldown":"Off","Frame Rate":"Use comp's frame rate"};
            var actual=item.getSettings(GetSettingsFormat.STRING),changes={},any=false;
            for(var k in req) if(req.hasOwnProperty(k) && actual[k]!==req[k]) {changes[k]=req[k];any=true;}
            if(any) item.setSettings(changes);
            var span={relativeTime:c.time,displayStartTime:c.displayStartTime,displayTime:c.displayStartTime+c.time,
                requestedDuration:c.frameDuration};
            if(c.time<0||c.time>=c.duration)fail("Reference frame outside original composition");
            if(offset) {
                if(item.getSettings(GetSettingsFormat.STRING)["Time Span"]!=="Work Area Only")
                    item.setSettings({"Time Span":"Work Area Only"});
            } else { item.timeSpanStart=c.time; item.timeSpanDuration=c.frameDuration; }
            span.readBackStart=item.timeSpanStart;span.readBackDuration=item.timeSpanDuration;
            var eps=c.frameDuration/1000;
            if(Math.abs(span.readBackStart-c.time)>eps||Math.abs(span.readBackDuration-span.requestedDuration)>eps)
                fail("Native reference queue time span differs from the relative playhead");
            item.outputModule(1).file=File(folder.fullName+"/source_[#####].png"); item.render=true;
            q.render();
            var png=folder.getFiles("*.png");
            if(png.length!==1 || !png[0].length) fail("Expected exactly one direct reference PNG");
            var sequence=/^source_(-?\d+)\.png$/i.exec(png[0].name);
            span.sequenceFrame=sequence?Number(sequence[1]):null;
            span.expectedFrame=c.displayStartFrame+Math.round(c.time/c.frameDuration);
            if(span.sequenceFrame!==span.expectedFrame) fail("Native PNG sequence index differs from the requested timeline frame");
            return {path:png[0].fsName,span:span};
        } finally {
            if(valid(item)) item.remove();
            if(offset) {
                c.workAreaStart=0; c.workAreaDuration=c.duration; c.workAreaStart=start; c.workAreaDuration=duration;
                if(Math.abs(c.workAreaStart-start)>0.00001||Math.abs(c.workAreaDuration-duration)>0.00001)
                    fail("Could not restore the imported source work area");
            }
        }
    }
    function cleanup(){
        guard();
        if(File(root.fullName+"/native-ready").exists) {
            if(importedQueue)isolateQueue(true);
            if(!surveyQueue || json(queueState())!==json(surveyQueue))fail("Native project queue changed");
            return {remainingItems:[],queueCount:surveyQueue.length,originalQueueUnchanged:true,started:true,nativeProject:true};
        }
        if(!originalItems) return {remainingItems:[],queueCount:app.project.renderQueue.numItems,started:false};
        var restored=importedQueue ? isolateQueue(true) : [];
        if(valid(imported)) imported.remove();
        importedQueue=null;
        imported=null; comps={};
        if(originalSettings) {applySettings(originalSettings);originalSettings=null;}
        if(valid(prior) && prior instanceof CompItem) prior.openInViewer();
        var remains=[]; for(var i=1;i<=app.project.numItems;i++) if(!originalItems[app.project.item(i).id]) remains.push(app.project.item(i).name);
        originalItems=null;
        var reopenedQueue=null,comparison=[];
        if((archivedQueue||expressionChecks.length) && !remains.length && app.project.renderQueue.numItems===0) {
            app.beginSuppressDialogs();
            try {var reopened=survey(importedFile,true);reopenedQueue=reopened.queue;comparison=reopened.expressionComparison;}
            finally {app.endSuppressDialogs(false);}
            if(json(reopenedQueue)!==json(surveyQueue)) fail("Reopened staged AEP queue changed");
        }
        archivedQueue=null; importedFile=null; surveyQueue=null;expressionChecks=[];
        return {remainingItems:remains,queueCount:app.project.renderQueue.numItems,started:true,restoredImportedQueue:restored,
            reopenedCopyQueue:reopenedQueue,originalExpressionComparison:comparison};
    }
    var api={load:load,select:select,flags:flags,reference:reference,diagnose:diagnose,cleanup:cleanup};
    $.global.PixelTraceMad={call:function(name,args){
        try {guard(); if(!api.hasOwnProperty(name)) fail("Unknown MAD fixture operation");return json({ok:true,value:api[name].apply(null,args||[])});}
        catch(e){return json({ok:false,error:String(e)+" line "+e.line});}
    }};
})();
