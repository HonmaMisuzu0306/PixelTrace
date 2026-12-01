// Entry point for the isolated (-m) AE instance started by phase0_run.py.
// The process-specific environment guard deliberately rejects normal File > Scripts use.
(function () {
    var runPath = $.getenv("PIXELTRACE_PHASE0_RUN");
    if (!runPath) return;
    var run = Folder(runPath);
    var root = File($.fileName).parent.parent;
    if (!run.exists || !File(run.fsName + "/launch.marker").exists) return;

    function quote(value) {
        return '"' + String(value).replace(/["\\\x00-\x1f]/g, function (c) {
            if (c === '"') return '\\"';
            if (c === "\\") return "\\\\";
            return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
    }
    function json(value) {
        if (value === null || value === undefined) return "null";
        if (typeof value === "string") return quote(value);
        if (typeof value === "number" || typeof value === "boolean") return String(value);
        var parts = [], k;
        if (value instanceof Array) {
            for (k = 0; k < value.length; k++) parts.push(json(value[k]));
            return "[" + parts.join(",") + "]";
        }
        for (k in value) if (value.hasOwnProperty(k)) parts.push(quote(k) + ":" + json(value[k]));
        return "{" + parts.join(",") + "}";
    }
    function report(name, value) {
        var f = File(run.fsName + "/" + name + ".part");
        f.encoding = "UTF-8";
        if (!f.open("w")) throw Error("Cannot write " + f.fsName);
        try { f.write(json(value)); } finally { f.close(); }
        if (!f.rename(name + ".json")) throw Error("Cannot publish " + name);
    }
    function addFixture() {
        var comp = app.project.items.addComp("PixelTrace verification", 320, 180, 1, 2, 25);
        comp.layers.addSolid([0.10, 0.18, 0.32], "Background", 320, 180, 1);
        var shape = comp.layers.addShape();
        shape.name = "Shape";
        var group = shape.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
        var contents = group.property("ADBE Vectors Group");
        contents.addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([62, 48]);
        contents.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue([0.1, 0.85, 0.35, 1]);
        shape.transform.position.setValue([78, 97]);
        var text = comp.layers.addText("PT");
        text.name = "Text";
        var style = text.property("ADBE Text Properties").property("ADBE Text Document");
        var doc = style.value;
        doc.fontSize = 25;
        doc.fillColor = [1, 1, 1];
        style.setValue(doc);
        var bounds = text.sourceRectAtTime(0, false);
        text.transform.anchorPoint.setValue([bounds.left, bounds.top]);
        text.transform.position.setValue([140, 122]);
        var adjustment = comp.layers.addSolid([1, 1, 1], "Adjustment", 320, 180, 1);
        adjustment.adjustmentLayer = true;
        var maskShape = new Shape();
        maskShape.vertices = [[192, 20], [288, 20], [288, 68], [192, 68]];
        maskShape.closed = true;
        adjustment.property("ADBE Mask Parade").addProperty("ADBE Mask Atom").property("ADBE Mask Shape").setValue(maskShape);
        adjustment.property("ADBE Effect Parade").addProperty("ADBE Invert");
        var fx = comp.layers.addSolid([1, 1, 1], "Effect", 38, 32, 1);
        fx.property("ADBE Effect Parade").addProperty("ADBE Fill").property("ADBE Fill-0002").setValue([0.9, 0.1, 0.45, 1]);
        fx.transform.position.setValue([242, 120]);
        comp.time = 0.48;
        comp.openInViewer();
        for (var i = 1; i <= comp.numLayers; i++) comp.layer(i).selected = true;
        return comp;
    }
    function err(e) { return {message: String(e), line: e.line, file: String(e.fileName || "")}; }
    try {
        // Never open, save or close a pre-existing document even if AE restores one on startup.
        if (!app.project || app.project.file || app.project.numItems || app.project.renderQueue.numItems) {
            throw Error("The isolated instance did not start with an empty, unsaved project.");
        }
        if (File(run.fsName + "/fixture.aep").exists) throw Error("Fixture already exists.");
        var fixture = addFixture();
        app.project.save(File(run.fsName + "/fixture.aep"));
        var rq = app.project.renderQueue.items.add(fixture);
        var inspection;
        try {
            var om = rq.outputModule(1);
            inspection = {templates: om.templates, renderSettings: rq.templates, pngTemplates: []};
            for (var i = 0; i < om.templates.length; i++) {
                var template = om.templates[i];
                if (template.indexOf("PNG") >= 0 || template.indexOf("Png") >= 0) {
                    om.applyTemplate(template);
                    inspection.pngTemplates.push({template: template, settings: om.getSettings(GetSettingsFormat.STRING)});
                }
            }
        } finally { rq.remove(); }
        $.global.PixelTraceProbe = {root:root, run:run, fixture:fixture, report:report};
        report("ready", {version:app.version, build:app.buildNumber, os:$.os, language:app.isoLanguage,
            fixtureId:fixture.id, fixtureLayers:fixture.numLayers, queue:inspection});
        try {
            $.evalFile(File(root.fsName + "/host/extendscript/pixeltrace.jsx"));
            $.evalFile(File(root.fsName + "/scripts/phase0_suite.jsx"));
            report("phase", $.global.PixelTraceProbe.execute("phase"));
            if ($.getenv("PIXELTRACE_BENCHMARK") === "1") {
                report("benchmark", $.global.PixelTraceProbe.execute("benchmark"));
            }
        } catch (directError) {
            report("phase_error", err(directError));
        } finally {
            if (app.project.file && app.project.file.fsName === File(run.fsName + "/fixture.aep").fsName) {
                app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
                report("stopped", {fixtureClosed:true});
                app.quit();
            } else report("stop_refused", {reason:"Fixture no longer active"});
        }
    } catch (e) { report("startup_error", err(e)); }
})();
