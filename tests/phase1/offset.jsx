// Private, visually distinct adjacent frames for positive and negative display start times.
(function () {
    var directory = $.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!directory) return;
    var dir = new Folder(directory), scratch = new File(dir.fullName + "/fixture.aep");
    var marker = new File(dir.fullName + "/launch.marker");
    function readMarker() {
        if (!marker.exists || !marker.open("r")) throw Error("Missing private launch marker.");
        try { return marker.read(); } finally { marker.close(); }
    }
    var owner = readMarker(), state = null;
    function guard() {
        if (!owner || readMarker() !== owner || !app.project.file || app.project.file.fsName !== scratch.fsName)
            throw Error("Offset fixture requires the same private test project.");
    }
    guard();
    if ($.global.PixelTraceOffset) return;
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g, function(c) {
            return c === '"' || c === "\\" ? "\\" + c : "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        if (typeof v !== "object") return String(v);
        var parts = [], k;
        if (v instanceof Array) {
            for (k = 0; k < v.length; k++) parts.push(json(v[k]));
            return "[" + parts.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) parts.push(json(k) + ":" + json(v[k]));
        return "{" + parts.join(",") + "}";
    }
    function items() {
        var ids = [];
        for (var i = 1; i <= app.project.numItems; i++) ids.push(app.project.item(i).id);
        return ids.sort(function(a,b) { return a-b; }).join(",");
    }
    function rectangle(comp, name, x, y, w, h, color, frame) {
        var l = comp.layers.addShape();
        l.name = name;
        var transform = l.property("ADBE Transform Group");
        transform.property("ADBE Anchor Point").setValue([0,0]);
        transform.property("ADBE Position").setValue([x + w/2,y + h/2]);
        var root = l.property("ADBE Root Vectors Group"), rect = root.addProperty("ADBE Vector Shape - Rect");
        rect.property("ADBE Vector Rect Size").setValue([w,h]);
        rect.property("ADBE Vector Rect Roundness").setValue(0);
        root.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue(color);
        if (frame !== null) {
            l.inPoint = frame * comp.frameDuration;
            l.outPoint = (frame + 1) * comp.frameDuration;
        }
        return l;
    }
    function build(label, start) {
        var c = app.project.items.addComp("PixelTrace offset " + label,64,48,1,0.5,8);
        // Track it before adding shapes so a partially built suite can clean up.
        var scene = state.scenes[label] = {comp:c,targets:[]};
        var white = [1,1,1,1];
        rectangle(c,"Opaque background",0,0,64,48,[0,0,0,1],null);
        rectangle(c,"Frame 2 marker",2,2,6,4,white,2);
        rectangle(c,"Frame 3 marker",54,38,6,4,white,3);
        scene.targets.push(rectangle(c,"Frame 2 target",12,20,8,8,white,2));
        scene.targets.push(rectangle(c,"Frame 3 target",32,12,16,8,white,3));
        c.displayStartTime = start;
        return {id:c.id, displayStartTime:c.displayStartTime, frameDuration:c.frameDuration};
    }
    function setup() {
        if (state || app.project.renderQueue.numItems !== 0) throw Error("Offset suite needs a clean private fixture.");
        state = {scenes:{}, previous:app.project.activeItem, originalItems:items()};
        return {positive:build("positive",6.5), negative:build("negative",-6.5)};
    }
    function select(label, frame) {
        if (!state || !state.scenes.hasOwnProperty(label) || (frame !== 2 && frame !== 3))
            throw Error("Unknown offset test frame.");
        var scene = state.scenes[label], c = scene.comp;
        c.openInViewer();
        c.time = frame * c.frameDuration;
        for (var i = 1; i <= c.numLayers; i++) c.layer(i).selected = false;
        scene.targets[0].selected = true;
        scene.targets[1].selected = true;
        return {id:c.id,time:c.time,activeId:scene.targets[frame-2].id,inactiveId:scene.targets[3-frame].id};
    }
    function cleanup() {
        if (!state) return {itemsRestored:true,queueItems:app.project.renderQueue.numItems};
        var q = app.project.renderQueue, k, c, i;
        for (k in state.scenes) if (state.scenes.hasOwnProperty(k)) {
            c = state.scenes[k].comp;
            if (!isValid(c)) continue;
            for (i = 1; i <= q.numItems; i++) if (q.item(i).comp.id === c.id) throw Error("Offset composition remains queued.");
            if (c.usedIn.length) throw Error("Offset composition is referenced.");
            c.remove();
        }
        if (state.previous && isValid(state.previous) && state.previous instanceof CompItem) state.previous.openInViewer();
        var result = {itemsRestored:items() === state.originalItems,queueItems:q.numItems};
        state = null;
        return result;
    }
    var methods = {setup:setup,select:select,cleanup:cleanup};
    $.global.PixelTraceOffset = {call:function(method,args) {
        try {
            guard();
            if (!methods.hasOwnProperty(method)) throw Error("Unknown offset operation.");
            return json({ok:true,value:methods[method].apply(null,args || [])});
        } catch (e) { return json({ok:false,error:String(e) + " (JSX line " + e.line + ")"}); }
    }};
})();
