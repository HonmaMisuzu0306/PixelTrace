// Invoked only in the Phase 1 runner's private scratch project. All created
// layers are shapes: they produce no footage items or external dependencies.
(function () {
    var dir = new Folder($.getenv("PIXELTRACE_CEP_ACCEPTANCE"));
    var marker = new File(dir.fullName + "/launch.marker");
    var scratch = new File(dir.fullName + "/fixture.aep");
    var sentinelStem = "reliability-queue-sentinel";
    var output = new File(dir.fullName + "/" + sentinelStem + ".avi"), assignedOutput = null;
    var comp = null, visible = null, backing = null, occluded = null, queued = null, previous = null;
    var historyFolder = new Folder(dir.fullName + "/reliability-done-queue");
    var history = null, control = null;
    var testSlider = null;
    function fail(reason) { throw new Error(reason); }
    function token() {
        if (!marker.exists || !marker.open("r")) fail("Private test marker missing.");
        try { return marker.read(); } finally { marker.close(); }
    }
    var owner = token();
    function guard() {
        if (!owner || token() !== owner || !app.project.file || app.project.file.fsName !== scratch.fsName)
            fail("Private test project identity changed.");
    }
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "boolean" || typeof v === "number") return String(v);
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g, function (c) {
            return c === '"' || c === "\\" ? "\\" + c : "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        var items = [], k;
        if (v instanceof Array) {
            for (k = 0; k < v.length; k++) items.push(json(v[k]));
            return "[" + items.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) items.push(json(k) + ":" + json(v[k]));
        return "{" + items.join(",") + "}";
    }
    function shape(name, size, color) {
        var layer = comp.layers.addShape();
        layer.name = name;
        layer.property("ADBE Transform Group").property("ADBE Anchor Point").setValue([0,0]);
        layer.property("ADBE Transform Group").property("ADBE Position").setValue([160,90]);
        var root = layer.property("ADBE Root Vectors Group");
        var rect = root.addProperty("ADBE Vector Shape - Rect");
        rect.property("ADBE Vector Rect Size").setValue(size);
        rect.property("ADBE Vector Rect Roundness").setValue(0);
        root.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue(color);
        return layer;
    }
    function inventory() {
        var a = [], tmp = [], i;
        for (i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            a.push(item.id);
            if (item.name.indexOf("__PIXELTRACE_TMP__") === 0) tmp.push(item.id);
        }
        var queue = [], q = app.project.renderQueue;
        for (i = 1; i <= q.numItems; i++) {
            var entry = q.item(i), outputs = [], j;
            for (j = 1; j <= entry.numOutputModules; j++) {
                var f = entry.outputModule(j).file;
                outputs.push(f ? f.fsName : null);
            }
            queue.push({compId:entry.comp.id,status:String(entry.status),render:entry.render,
                start:entry.timeSpanStart,duration:entry.timeSpanDuration,outputs:outputs});
        }
        return {items:a,tempItems:tmp,queue:queue,file:app.project.file.fsName};
    }
    function snapshot() {
        var state = inventory(), layers = [], i, layer, root, transform;
        if (!comp || !isValid(comp)) fail("Test composition is unavailable.");
        for (i = 1; i <= comp.numLayers; i++) {
            layer = comp.layer(i);
            root = layer.property("ADBE Root Vectors Group");
            transform = layer.property("ADBE Transform Group");
            layers.push({id:layer.id,name:layer.name,index:i,enabled:layer.enabled,selected:layer.selected,
                inPoint:layer.inPoint,outPoint:layer.outPoint,solo:layer.solo,locked:layer.locked,
                position:transform.property("ADBE Position").value,opacity:transform.property("ADBE Opacity").value,
                rect:root.property("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").value,
                fill:root.property("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").value});
        }
        state.comp = {id:comp.id, time:comp.time, useProxy:comp.useProxy, layers:layers};
        return state;
    }
    function select() {
        comp.openInViewer();
        for (var i = 1; i <= comp.numLayers; i++) comp.layer(i).selected = false;
        visible.selected = true;
        occluded.selected = true;
        if (app.project.activeItem !== comp && (!app.project.activeItem || app.project.activeItem.id !== comp.id))
            fail("Unable to focus the private test composition.");
    }
    function setup() {
        if (comp || dir.getFiles(sentinelStem + "*").length) fail("Reliability fixture already exists.");
        previous = app.project.activeItem;
        comp = app.project.items.addComp("PixelTrace reliability",320,180,1,1,25);
        comp.time = 0.4;
        occluded = shape("Reliability occluded",[64,48],[1,0,0,1]);
        backing = shape("Reliability unselected",[320,180],[0,0,1,1]);
        visible = shape("Reliability visible",[64,48],[0,1,0,1]);
        select();
        return {name:comp.name,width:comp.width,height:comp.height,visible:visible.id,
            unselected:backing.id,occluded:occluded.id,sentinelPath:output.fsName};
    }
    function guardSentinel() {
        if (!queued || !isValid(queued) || !comp || queued.comp.id !== comp.id || !assignedOutput ||
                !queued.outputModule(1).file || queued.outputModule(1).file.fsName !== assignedOutput.fsName)
            fail("Sentinel queue item identity changed.");
    }
    function queue(mode) {
        if (mode === "create") {
            if (queued || app.project.renderQueue.numItems !== 0 || dir.getFiles(sentinelStem + "*").length) fail("Queue was not empty.");
            queued = app.project.renderQueue.items.add(comp);
            queued.outputModule(1).file = output;
            // The user's default output module can enforce its own extension.
            // Read AE's resolved target once and pin that file for later checks.
            assignedOutput = queued.outputModule(1).file;
            if (!assignedOutput || assignedOutput.parent.fsName !== dir.fsName ||
                    !/^reliability-queue-sentinel(?:_\[#+\])?\.[a-z0-9]+$/i.test(assignedOutput.name) || assignedOutput.exists) {
                queued.remove();
                queued = null;
                fail("AE did not retain this run's private sentinel target.");
            }
            queued.timeSpanStart = comp.time;
            queued.timeSpanDuration = comp.frameDuration;
            queued.render = true;
            guardSentinel();
            if (queued.status !== RQItemStatus.QUEUED || !queued.render) fail("Sentinel wasn't queued.");
        } else {
            guardSentinel();
            if (mode === "disable") queued.render = false;
            else if (mode === "remove") { queued.remove(); queued = null; assignedOutput = null; }
            else fail("Unknown test queue operation.");
        }
        select();
        return inventory().queue;
    }
    function proxy(on) {
        if (on) comp.setProxyWithSolid([0.7,0.2,0.7],"Reliability proxy",320,180,1);
        else comp.setProxyToNone();
        if (comp.useProxy !== on) fail("Proxy did not reach requested state.");
        select();
        return comp.useProxy;
    }
    function expressionCase(mode,source) {
        var opacity = visible.property("ADBE Transform Group").property("ADBE Opacity");
        var effects = visible.property("ADBE Effect Parade"), name = "PixelTrace QA zero";
        if (mode === "open") {
            if (testSlider || opacity.expression || effects.property(name)) fail("Expected a clean expression fixture.");
            testSlider = effects.addProperty("ADBE Slider Control");
            testSlider.name = name;
            testSlider.property(1).setValue(0);
        } else if (mode === "set") {
            if (!testSlider || !isValid(testSlider) || !source) fail("Expression fixture is unavailable.");
            opacity.expression = source;
            if (!opacity.expressionEnabled || opacity.expressionError) fail("Invalid expression: " + opacity.expressionError);
            select();
        } else if (mode === "close") {
            opacity.expression = "";
            if (testSlider && isValid(testSlider)) testSlider.remove();
            testSlider = null;
        } else if (mode !== "read") fail("Unknown expression operation.");
        return {source:opacity.expression,enabled:opacity.expressionEnabled,error:opacity.expressionError,
            evaluated:opacity.valueAtTime(comp.time,false),sliderPresent:!!effects.property(name)};
    }
    function historyRow(item) {
        var om = item.outputModule(1);
        return {compId:item.comp.id,status:String(item.status),statusValue:Number(item.status),
            isDone:item.status === RQItemStatus.DONE, render:item.render,output:om.file.fsName,
            start:item.timeSpanStart,duration:item.timeSpanDuration,elapsedSeconds:item.elapsedSeconds};
    }
    function removeHistoryItems() {
        var items = [control,history];
        for (var i=0;i<items.length;i++) if (items[i] && isValid(items[i])) {
            if (!comp || items[i].comp.id !== comp.id) fail("Private queue item identity changed.");
            items[i].remove();
        }
        control = null;
        history = null;
    }
    function doneQueue(mode,template) {
        var q=app.project.renderQueue;
        if (mode === "remove") {
            removeHistoryItems();
            return inventory().queue;
        }
        if (mode === "inspect") {
            if (!history || q.numItems !== 1 || q.item(1).comp.id !== comp.id) fail("History item unavailable.");
            return historyRow(q.item(1));
        }
        var first = mode === "history";
        if ((!first && mode !== "control") || !template || !historyFolder.exists ||
                q.numItems !== (first ? 0 : 1) || (first ? !!history : !history || !isValid(history) ||
                q.item(1).comp.id !== comp.id || q.item(1).status !== RQItemStatus.DONE ||
                q.item(1).outputModule(1).file.fsName !== history.outputModule(1).file.fsName))
            fail("Unsafe native DONE queue setup.");
        var stem=first?"history":"control", pattern = new File(historyFolder.fullName + "/" + stem + "_[#####].png");
        if (historyFolder.getFiles(stem + "_*.png").length) fail("Private output already exists.");
        var item = q.items.add(comp);
        if (first) history=item; else control=item;
        if (item.numOutputModules !== 1) fail("Unexpected native output module count.");
        item.outputModule(1).applyTemplate(template);
        item.outputModule(1).postRenderAction = PostRenderAction.NONE;
        item.outputModule(1).file = pattern;
        if (item.outputModule(1).file.fsName !== pattern.fsName) fail("Unexpected native output target.");
        item.logType=LogType.ERRORS_ONLY;
        item.skipFrames=0;
        item.timeSpanStart=comp.time;
        item.timeSpanDuration=comp.frameDuration;
        item.render=true;
        if (item.status !== RQItemStatus.QUEUED || q.numItems !== (first?1:2)) fail("Native test item was not queued.");
        q.render();
        var files=historyFolder.getFiles(stem + "_*.png");
        if (files.length !== 1 || !files[0].length || item.status !== RQItemStatus.DONE)
            fail("Expected one native PNG and a completed task.");
        var row={doneEnum:String(RQItemStatus.DONE),doneEnumValue:Number(RQItemStatus.DONE),
            "native":historyRow(item),history:historyRow(q.item(1)),file:files[0].fsName};
        if (!first) {control.remove(); control=null;}
        select();
        return row;
    }
    function cleanup() {
        removeHistoryItems();
        if (queued && isValid(queued)) { guardSentinel(); queued.remove(); }
        queued = null;
        if (comp && isValid(comp)) {
            if (comp.usedIn.length) fail("Another comp references the test comp.");
            var q=app.project.renderQueue;
            for (var i=1;i<=q.numItems;i++) if(q.item(i).comp.id===comp.id) fail("Another task references the test comp.");
            comp.remove();
        }
        comp = null;
        if (previous && isValid(previous) && previous instanceof CompItem) previous.openInViewer();
        return inventory();
    }
    var api = {setup:setup,inventory:inventory,snapshot:snapshot,queue:queue,proxy:proxy,
        doneQueue:doneQueue,expressionCase:expressionCase,cleanup:cleanup};
    $.global.PixelTraceReliability = {call:function(method,args) {
        try {
            guard();
            if (!api.hasOwnProperty(method)) fail("Unknown reliability operation.");
            return json({ok:true,value:api[method].apply(null,args || [])});
        } catch (e) { return json({ok:false,error:String(e),line:e.line}); }
    }};
})();
