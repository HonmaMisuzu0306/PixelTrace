// Runs only in the disposable acceptance project. All PNGs stay in its evidence folder.
(function () {
    var root = new Folder($.getenv("PIXELTRACE_CEP_ACCEPTANCE"));
    var shell = new File(root.fullName + "/fixture.aep"), marker = new File(root.fullName + "/launch.marker");
    function guard() {
        if (!marker.exists || !app.project.file || app.project.file.fsName !== shell.fsName ||
                app.project.renderQueue.numItems !== 0) throw Error("Requires private shell with an empty render queue");
    }
    guard();
    if ($.global.PixelTraceDynamic) return;
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g,function(c) {
            return c === '"' || c === "\\" ? "\\"+c : "\\u"+("000"+c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        if (typeof v !== "object") return String(v);
        var a=[],k;
        if (v instanceof Array) {for(k=0;k<v.length;k++)a.push(json(v[k]));return "["+a.join(",")+"]";}
        for(k in v)if(v.hasOwnProperty(k))a.push(json(k)+":"+json(v[k]));
        return "{"+a.join(",")+"}";
    }
    var scene = null, copy = null, nested = null, previous, template = null;
    function bar(comp,name,position,color) {
        var l=comp.layers.addShape(); l.name=name;
        l.transform.position.setValue(position);
        var root=l.property("ADBE Root Vectors Group"),rect=root.addProperty("ADBE Vector Shape - Rect");
        rect.property("ADBE Vector Rect Size").setValue([34,8]);
        root.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue(color);
        return l;
    }
    var expressions = {
        emptyWiggle:"wiggle()", wiggle:"wiggle(3,65)", nestedWiggle:"wiggle(3,65)", maskedWiggle:"wiggle(3,65)", valueWiggle:"value + wiggle()",
        valueWiggleArgs:"value + wiggle(3,40)", time:"time * 85",
        valueAtTime:"valueAtTime(time - 0.125)", random:"random(-85,85)", maskedRandom:"random(-85,85)",
        seeded:"seedRandom(47,true); random(-85,85)",
        dependency:'thisComp.layer("Driver").active ? thisComp.layer("Driver").transform.rotation : 90',
        dependentWiggle:"wiggle(3,65)",
        missing:'thisComp.layer("Missing driver").transform.rotation', invalid:"value +"
    };
    function covered(key) {return key==="maskedWiggle" || key==="maskedRandom";}
    function setup(key) {
        if (scene || !expressions.hasOwnProperty(key)) throw Error("Invalid dynamic test selection");
        previous=app.project.activeItem;
        scene=app.project.items.addComp("PixelTrace dynamic "+key,128,80,1,1,12);
        if (key==="nestedWiggle") nested=app.project.items.addComp("Shared dynamic footage",128,80,1,1,12);
        var driver=bar(nested || scene,"Driver",[28,40],[1,0,0]), follower=bar(scene,"Follower",[92,40],[0,1,0]);
        if (nested) scene.layers.add(nested).name="Driver";
        if (covered(key)) {
            var cover=bar(scene,"Cover",[28,40],[0,0,1]);
            cover.property("ADBE Root Vectors Group").property(1).property("ADBE Vector Rect Size").setValue([52,52]);
        }
        driver.transform.rotation.setValueAtTime(0,15);
        driver.transform.rotation.setValueAtTime(0.75,70);
        var target=(key==="dependency"?follower:driver).transform.rotation, assignError=null;
        try { target.expression=expressions[key]; } catch(e) { assignError=String(e); }
        if (key==="dependentWiggle")
            follower.transform.rotation.expression='var d=thisComp.layer("Driver"); d.transform.rotation + (d.active ? 0 : 90)';
        scene.openInViewer();
        var props=read(scene,key,0);
        // Duplicate once and retain the same identities across both sample times.
        copy=scene.duplicate(); copy.name="PixelTrace dynamic private duplicate";
        return {caseId:key,requestedExpression:expressions[key],source:props.text,assignmentError:assignError,sourceId:scene.id,copyId:copy.id,
            dependentExpression:key==="dependentWiggle" ? String(follower.transform.rotation.expression) : null};
    }
    function read(comp,key,t) {
        var l=comp.layer(key==="dependency"?"Follower":"Driver");
        if(key==="nestedWiggle") l=l.source.layer("Driver");
        var prop=l.transform.rotation, value=null, error=null;
        try { value=prop.valueAtTime(t,false); } catch(e) {error=String(e);}
        return {value:value,text:String(prop.expression),enabled:!!prop.expressionEnabled,expressionError:String(prop.expressionError||""),evaluationError:error};
    }
    function render(comp,folder,role,t) {
        var q=app.project.renderQueue, item=q.items.add(comp);
        try {
            var om=item.outputModule(1),names=om.templates;
            if (!template) {
                for(var j=0;j<names.length;j++) {
                    try {
                        item.outputModule(1).applyTemplate(names[j]);
                        var st=item.outputModule(1).getSettings(GetSettingsFormat.STRING);
                        if(String(st["Format"]).toLowerCase().indexOf("png")>=0 && st["Channels"]==="RGB + Alpha" &&
                              st["Color"]==="Straight (Unmatted)" && st["Depth"]==="Millions of Colors+" &&
                              st["Video Output"]==="true" && st["Resize"]==="false" && st["Crop"]==="false") {
                            template=names[j];break;
                        }
                    } catch(ignored) {}
                }
                if(!template)throw Error("No straight RGBA8 PNG template");
            }
            item.outputModule(1).applyTemplate(template);
            item.outputModule(1).file=new File(folder.fullName+"/"+role+"_[#####].png");
            item.outputModule(1).postRenderAction=PostRenderAction.NONE;
            item.setSettings({"Resolution":"Full","Quality":"Current Settings","Effects":"Current Settings","Solo Switches":"Current Settings"});
            item.timeSpanStart=t;item.timeSpanDuration=comp.frameDuration;item.skipFrames=0;item.render=true;
            if(q.numItems!==1 || item.status!==RQItemStatus.QUEUED) throw Error("Unexpected dynamic render queue state");
            q.render();
            var files=folder.getFiles(role+"_*.png");
            if(item.status!==RQItemStatus.DONE || files.length!==1) throw Error("Missing "+role+" PNG");
            return files[0].fsName;
        } finally {if(isValid(item))item.remove();}
    }
    function probe(key,frame) {
        if(!scene || !copy || (frame!==0 && frame!==6) || scene.name!=="PixelTrace dynamic "+key) throw Error("Invalid probe");
        var t=frame*scene.frameDuration, folder=new Folder(root.fullName+"/dynamic-"+key+"-"+frame);
        if(folder.exists || !folder.create())throw Error("Cannot create private expression evidence directory");
        scene.time=t;copy.time=t;
        var report={source:read(scene,key,t),duplicate:read(copy,key,t),frame:frame,time:t,files:{},errors:{}};
        function shot(comp,role) {
            try {report.files[role]=render(comp,folder,role,t);} catch(e){report.errors[role]=String(e);}
        }
        shot(scene,"sourceA");shot(scene,"sourceB");shot(copy,"copyA");shot(copy,"copyB");
        // The original is a synthetic, private fixture. Ground truth is allowed only here.
        function ablated(comp,first,second) {
            var driver=comp.layer(covered(key) ? "Cover" : "Driver");
            driver.enabled=false;
            try {shot(comp,first);shot(comp,second);} finally {driver.enabled=true;}
        }
        ablated(scene,"sourceOffA","sourceOffB");ablated(copy,"copyOffA","copyOffB");
        scene.openInViewer();
        for(var i=1;i<=scene.numLayers;i++)scene.layer(i).selected=false;
        scene.layer(covered(key) ? "Cover" : "Driver").selected=true;
        return report;
    }
    function cleanup() {
        if(copy && isValid(copy))copy.remove();copy=null;
        if(scene && isValid(scene))scene.remove();scene=null;
        if(nested && isValid(nested))nested.remove();nested=null;
        if(previous && isValid(previous) && previous instanceof CompItem)previous.openInViewer();
        return {queueItems:app.project.renderQueue.numItems};
    }
    var methods={setup:setup,probe:probe,cleanup:cleanup};
    $.global.PixelTraceDynamic={call:function(method,args) {
        try {
            guard();if(!methods.hasOwnProperty(method))throw Error("Unknown dynamic operation");
            app.beginSuppressDialogs();
            try{return json({ok:true,value:methods[method].apply(null,args||[])});}
            finally{app.endSuppressDialogs(false);}
        } catch(e){return json({ok:false,error:String(e)+" line "+e.line});}
    }};
})();
