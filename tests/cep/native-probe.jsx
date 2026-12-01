// Run via $.evalFile from the temporary CEP QA panel in the isolated fixture.
(function () {
    var result = {ok:false, frames:[], settings:{}};
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "boolean" || typeof v === "number") return String(v);
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g, function(c) {
            return c === '"' || c === "\\" ? "\\" + c : "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        var parts = [], k;
        if (v instanceof Array) {
            for (k = 0; k < v.length; k++) parts.push(json(v[k]));
            return "[" + parts.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) parts.push(json(k) + ":" + json(v[k]));
        return "{" + parts.join(",") + "}";
    }
    var run = $.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!run) return json({ok:false,error:"Missing acceptance environment."});
    var dir = new Folder(run);
    if (!new File(dir.fullName + "/launch.marker").exists || !app.project.file ||
        app.project.file.fsName !== new File(dir.fullName + "/fixture.aep").fsName)
        return json({ok:false,error:"Not the launcher's isolated fixture."});
    var report = new File(dir.fullName + "/native.json"), out = new Folder(dir.fullName + "/native");
    var session = $.global.PixelTraceCENativeProbe;
    var names = ["baseline","Effect","Adjustment","Text","Shape","Background"];
    if (session && session.run !== dir.fsName) return json({ok:false,error:"Mismatched probe owner."});
    if (!session) {
        if (report.exists || out.exists) return json({ok:false,error:"Native evidence already exists."});
        session = {run:dir.fsName,result:result,copy:null,index:0,frame:null,layer:null};
        $.global.PixelTraceCENativeProbe = session;
    }
    result = session.result;

    function start() {
        var c = null, i, item;
        for (i = 1; i <= app.project.numItems; i++) {
            item = app.project.item(i);
            if (item instanceof CompItem && item.name === "PixelTrace verification") {
                if (c) throw Error("Ambiguous reference composition.");
                c = item;
            }
        }
        if (!c || c.numLayers !== 5) throw Error("Expected the five-layer reference composition.");
        for (i = 1; i < names.length; i++) {
            if (c.layer(i).name !== names[i]) throw Error("Unexpected fixture layer " + i);
        }
        result.version = app.version;
        result.time = 0.48;
        var keys = ["bitsPerChannel","workingSpace","linearizeWorkingSpace","linearBlending",
            "colorManagementSystem","ocioConfigurationFile","workingGamma","compensateForSceneReferredProfiles"];
        for (i = 0; i < keys.length; i++) {
            try {
                var v = app.project[keys[i]];
                result.settings[keys[i]] = {type:typeof v, raw:String(v)};
            } catch (readError) { result.settings[keys[i]] = {error:String(readError)}; }
        }
        if (!out.create()) throw Error("Could not create the private evidence directory.");
        session.copy = c.duplicate();
        session.copy.name = "__PIXELTRACE_TMP__native_probe";
        session.copy.resolutionFactor = [1, 1];
        result.methodType = typeof session.copy.saveFrameToPng;
        if (result.methodType !== "function") throw Error("The native method is unavailable.");
    }

    function pngClosed(f) {
        if (!f.exists || f.length < 45) return false;
        f.encoding = "BINARY";
        if (!f.open("r")) return false;
        try {
            if (!f.seek(-12,2)) return false;
            var tail = f.read(12);
            return tail.length === 12 && tail.substr(4,4) === "IEND";
        } finally { f.close(); }
    }
    function restoreLayer() {
        if (session.layer && isValid(session.layer)) session.layer.enabled = session.enabled;
        session.layer = null;
    }
    var ended = true;
    try {
        if (!session.copy) start();
        if (!isValid(session.copy)) throw Error("Private fixture duplicate no longer exists.");
        if (!session.frame) {
            var i = session.index;
            var f = new File(out.fullName + "/" + names[i] + ".png");
            if (f.exists) throw Error("Refusing to overwrite " + f.fsName);
            var row = {name:names[i],file:"native/" + names[i] + ".png",polls:0};
            result.frames.push(row);
            session.frame = {file:f,row:row,started:(new Date()).getTime()};
            if (i) {
                session.layer = session.copy.layer(i);
                session.enabled = session.layer.enabled;
                session.layer.enabled = false;
            }
            session.copy.saveFrameToPng(0.48,f);
            row.callMs = (new Date()).getTime() - session.frame.started;
            row.existsOnReturn = f.exists;
        }
        var frame = session.frame;
        frame.row.polls++;
        if (pngClosed(frame.file)) {
            frame.row.bytes = frame.file.length;
            frame.row.readyMs = (new Date()).getTime() - frame.started;
            restoreLayer();
            session.index++;
            session.frame = null;
        } else if ((new Date()).getTime() - frame.started > 15000) {
            throw Error("No complete PNG within 15 seconds across CEP calls: " + frame.row.file);
        }
        if (session.index < names.length) {
            ended = false;
            return json({pending:true,completed:session.index,frame:names[session.index]});
        }
        result.ok = true;
    } catch (e) { result.error = e.toString(); }
    finally {
        if (ended) {
            try { restoreLayer(); } catch (restoreError) { result.ok = false; result.restoreError = String(restoreError); }
            try {
                if (session.copy && isValid(session.copy)) session.copy.remove();
                result.copyRemoved = true;
            } catch (cleanupError) { result.ok = false; result.cleanupError = String(cleanupError); }
            $.global.PixelTraceCENativeProbe = null;
        }
    }
    var body = json(result);
    report.encoding = "UTF-8";
    if (!report.open("w")) return json({ok:false,error:"Cannot write native.json",result:result});
    try { report.write(body); } finally { report.close(); }
    return body;
})();
