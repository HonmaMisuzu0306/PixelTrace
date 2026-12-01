// Re-evaluate this file from the test panel until pending becomes false.
(function () {
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "number" || typeof v === "boolean") return String(v);
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g, function(c) {
            return c === '"' || c === "\\" ? "\\" + c : "\\u" + ("000"+c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        var list = [], k;
        if (v instanceof Array) {
            for (k = 0; k < v.length; k++) list.push(json(v[k]));
            return "[" + list.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) list.push(json(k) + ":" + json(v[k]));
        return "{" + list.join(",") + "}";
    }
    var run = $.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!run) return json({ok:false,error:"Missing acceptance environment."});
    var dir = new Folder(run), marker = new File(dir.fullName + "/launch.marker"), token;
    if (!marker.exists || !app.project.file || app.project.file.fsName !== new File(dir.fullName + "/fixture.aep").fsName)
        return json({ok:false,error:"Not the launcher's active fixture."});
    if (!marker.open("r")) return json({ok:false,error:"Missing launch token."});
    try { token = marker.read(); } finally { marker.close(); }
    var s = $.global.PixelTraceCEAsyncProbe;
    if (!token || (s && (s.token !== token || s.run !== dir.fsName))) return json({ok:false,error:"Wrong probe owner."});
    var out = new Folder(dir.fullName + "/async"), report = new File(dir.fullName + "/async.json");
    var q = app.project.renderQueue;
    if (!s) {
        if (out.exists || report.exists) return json({ok:false,error:"Async probe evidence already exists."});
        s = {token:token,run:dir.fsName,started:(new Date()).getTime(),copy:null,item:null,layer:null,
            original:null,result:{ok:false,methodType:typeof q.renderAsync,aeVersion:app.version,time:0.48,polls:0,states:[]}};
        $.global.PixelTraceCEAsyncProbe = s;
    }
    var r = s.result;
    function start() {
        if (q.numItems || q.rendering) throw Error("Expected an empty, inactive fixture queue.");
        if (typeof q.renderAsync !== "function") throw Error("RenderQueue.renderAsync is unavailable.");
        var source = null, i, candidate;
        for (i = 1; i <= app.project.numItems; i++) {
            candidate = app.project.item(i);
            if (candidate instanceof CompItem && candidate.name === "PixelTrace verification") {
                if (source) throw Error("Ambiguous fixture composition.");
                source = candidate;
            }
        }
        if (!source || source.numLayers !== 5) throw Error("Unexpected fixture composition.");
        s.original = source.layer("Shape");
        if (!s.original || !s.original.enabled) throw Error("Unexpected shape fixture state.");
        if (!out.create()) throw Error("Cannot create private evidence directory.");
        s.copy = source.duplicate();
        s.copy.name = "__PIXELTRACE_TMP__async_probe";
        s.copy.resolutionFactor = [1,1];
        s.layer = s.copy.layer("Shape");
        if (s.original.id === s.layer.id || s.layer.containingComp.id !== s.copy.id) throw Error("Unsafe duplicate mapping.");
        s.savedEnabled = s.layer.enabled;
        s.layer.enabled = false;
        s.item = q.items.add(s.copy);
        if (s.item.numOutputModules !== 1) throw Error("Unexpected extra output module.");
        var names = s.item.outputModule(1).templates, chosen = null;
        for (i = 0; i < names.length; i++) if (names[i] === "_HIDDEN X-Factor 8") chosen = names[i];
        if (!chosen) throw Error("The reference 8-bit module is absent from this test machine.");
        s.item.outputModule(1).applyTemplate(chosen);
        var om = s.item.outputModule(1);
        var settings = om.getSettings(GetSettingsFormat.STRING);
        if (settings["Format"] !== "PNG Sequence" || settings["Channels"] !== "RGB + Alpha" ||
                settings["Color"] !== "Straight (Unmatted)") throw Error("Unexpected fixture PNG settings.");
        om.postRenderAction = PostRenderAction.NONE;
        s.item.outputModule(1).file = new File(out.fullName + "/Shape_[#####].png");
        s.item.timeSpanStart = 0.48;
        s.item.timeSpanDuration = s.copy.frameDuration;
        s.item.skipFrames = 0;
        s.item.render = true;
        if (q.numItems !== 1 || q.item(1).comp.id !== s.copy.id || s.item.status !== RQItemStatus.QUEUED)
            throw Error("Private queue item not ready.");
        r.template = chosen;
        r.queuedBeforeCall = String(s.item.status);
        var called = (new Date()).getTime(), returned = q.renderAsync();
        r.callMs = (new Date()).getTime() - called;
        r.returnType = typeof returned;
        r.returnValue = String(returned);
    }
    function completeFile(file) {
        if (file.alias || !file.exists || file.length < 45) return false;
        file.encoding = "BINARY";
        if (!file.open("r")) return false;
        try { return file.seek(-12,2) && file.read(12).substr(4,4) === "IEND"; }
        finally { file.close(); }
    }
    var ended = true, elapsed = (new Date()).getTime() - s.started;
    try {
        if (!r.polls) start();
        r.polls++;
        if (q.numItems !== 1 || q.item(1).comp.id !== s.copy.id) throw Error("Private queue ownership changed.");
        var status = q.item(1).status, files = out.getFiles("Shape_*.png");
        var state = String(status) + "/" + String(q.rendering) + "/" + files.length;
        if (!r.states.length || r.states[r.states.length-1].value !== state)
            r.states.push({elapsedMs:elapsed,value:state});
        if (status === RQItemStatus.DONE && files.length === 1 && completeFile(files[0])) {
            r.file = "async/" + files[0].name;
            r.bytes = files[0].length;
            r.elapsedMs = (new Date()).getTime() - s.started;
            r.ok = true;
        } else if (elapsed >= 15000 || status === RQItemStatus.USER_STOPPED || status === RQItemStatus.ERR_STOPPED) {
            throw Error("No completed single-frame render. State: " + state);
        } else {
            ended = false;
            return json({pending:true,token:token,status:String(status),polls:r.polls});
        }
    } catch (e) { r.error = String(e); }
    finally {
        if (ended) {
            try {
                if (q.rendering && q.numItems === 1 && s.copy && isValid(s.copy) && q.item(1).comp.id === s.copy.id)
                    q.stopRendering();
                if (s.item && isValid(s.item)) s.item.remove();
                if (s.layer && isValid(s.layer)) s.layer.enabled = s.savedEnabled;
                if (s.copy && isValid(s.copy)) s.copy.remove();
                r.cleanupComplete = true;
                r.originalShapeEnabled = s.original && isValid(s.original) ? s.original.enabled : null;
                r.finalQueueCount = q.numItems;
            } catch (cleanupError) { r.ok = false; r.cleanupError = String(cleanupError); }
            $.global.PixelTraceCEAsyncProbe = null;
        }
    }
    var body = json(r);
    report.encoding = "UTF-8";
    if (!report.open("w")) return json({ok:false,error:"Could not write async.json.",result:r});
    try { report.write(body); } finally { report.close(); }
    return body;
})();
