// Loaded inside the dedicated phase0_probe.jsx instance only.
PixelTraceProbe.execute = function (command) {
    var probe = this;
    var source = probe.fixture;
    if (!app.project.file || app.project.file.fsName !== File(probe.run.fsName + "/fixture.aep").fsName) {
        throw Error("The fixture project is no longer active.");
    }
    function requireIt(condition, msg) { if (!condition) throw Error(msg); }
    function elapsed() { return new Date().getTime(); }
    function namesAndStates(comp) {
        var rows = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var l = comp.layer(i);
            rows.push([l.id, l.name, l.enabled, l.solo, l.locked, l.selected].join("|"));
        }
        return rows.join("\n");
    }
    function countTemp() {
        var n = 0;
        for (var i = 1; i <= app.project.numItems; i++) {
            if (app.project.item(i).name.indexOf("__PIXELTRACE_TMP__") === 0) n++;
        }
        return n;
    }
    function saveCopy(from, to) {
        if (!File(from).copy(File(probe.run.fsName + "/" + to).fsName)) throw Error("PNG evidence copy failed");
    }
    function render(comp, scope, subdir) {
        var directory = Folder(probe.run.fsName + "/" + subdir);
        requireIt(directory.create() || directory.exists, "Could not create evidence directory");
        var start = elapsed(), session = PixelTrace.begin(comp.id, scope);
        var frames = [], originalPaths = [], stepTimes = [], cleanup, end;
        var inProgressCount = countTemp();
        try {
            for (var i = 0; i < session.total; i++) {
                var tic = elapsed();
                var f = PixelTrace.step(session.token);
                stepTimes.push(elapsed() - tic);
                requireIt(f.completed === i + 1 && f.total === session.total && f.done === (i + 1 === session.total), "Invalid render sequence");
                requireIt(File(f.path).exists && File(f.path).length > 16, "Missing render output");
                var name = i === 0 ? "baseline" : app.project.layerByID(f.layerId).name;
                var rel = subdir + "/" + name + ".png";
                saveCopy(f.path, rel);
                frames.push({name: name, layerId: f.layerId, file: rel});
                originalPaths.push(f.path);
            }
        } finally {
            cleanup = PixelTrace.finish(session.token);
            end = elapsed();
        }
        for (var p = 0; p < originalPaths.length; p++) requireIt(!File(originalPaths[p]).exists, "Temporary PNG survives finish");
        requireIt(cleanup.warnings.length === 0 && countTemp() === 0, "Cleanup failed after rendering");
        requireIt(inProgressCount > 0, "No temporary project item was created");
        return {total: session.total, candidates: session.layers.length, frames: frames, stepMs: stepTimes,
            wallMsIncludingEvidenceCopies: end - start, tempItemsDuring: inProgressCount, warnings: cleanup.warnings};
    }
    function queueItem(comp, leaf) {
        var q = app.project.renderQueue.items.add(comp);
        q.outputModule(1).file = File(probe.run.fsName + "/" + leaf + ".avi");
        requireIt(q.status === RQItemStatus.QUEUED, "Could not prepare a genuinely queued fixture item");
        return q;
    }
    function expectThrow(fn, msg) {
        try { fn(); } catch (e) { return String(e); }
        throw Error(msg);
    }
    function phase() {
        source.openInViewer();
        var state = namesAndStates(source), numItems = app.project.numItems, queue = app.project.renderQueue;
        var live = PixelTrace.inspect();
        requireIt(live.compId === source.id && live.layers.length === 5, "Inspection failed");
        var blocked, interrupted, cancel, result, disabledStatus;
        var sentinel = queueItem(source, "guard-fixture");
        try {
            blocked = expectThrow(function () { PixelTrace.begin(source.id, "all"); }, "Queued task did not block begin");
            requireIt(sentinel.status === RQItemStatus.QUEUED && queue.numItems === 1 && countTemp() === 0, "Begin modified existing queue or leaked");
            sentinel.render = false;
            disabledStatus = sentinel.status.toString();
            if (!File(probe.run.fsName + "/settings.json").exists) {
                var settingsItem = queue.items.add(source);
                try {
                    var settingsModule = settingsItem.outputModule(1), found = null;
                    var available = settingsModule.templates;
                    for (var ti=0; ti<available.length; ti++) if (/x-factor 8$/i.test(available[ti])) found = available[ti];
                    if (found) settingsModule.applyTemplate(found);
                    probe.report("settings", {render:settingsItem.getSettings(GetSettingsFormat.STRING),
                        output:settingsItem.outputModule(1).getSettings(GetSettingsFormat.STRING),template:found,
                        status:{done:String(RQItemStatus.DONE),error:String(RQItemStatus.ERR_STOPPED),queued:String(RQItemStatus.QUEUED),
                                userStopped:String(RQItemStatus.USER_STOPPED),unqueued:String(RQItemStatus.UNQUEUED), rendering:String(RQItemStatus.RENDERING)}});
                } finally {settingsItem.remove();}
            }
            source.openInViewer();
            for (var j = 1; j <= source.numLayers; j++) source.layer(j).selected = true;
            state = namesAndStates(source);
            result = render(source, "selected", "frames");
            requireIt(sentinel.status.toString() === disabledStatus && queue.numItems === 1, "Existing inactive queue item changed");
            requireIt(state === namesAndStates(source) && numItems === app.project.numItems, "Analysis changed original comp or project items");

            var c = PixelTrace.begin(source.id, "all"), baseline;
            try { baseline = PixelTrace.step(c.token); }
            finally { cancel = PixelTrace.finish(c.token); }
            requireIt(cancel.warnings.length === 0 && !File(baseline.path).exists && countTemp() === 0 && queue.numItems === 1, "Cancellation did not clean up");

            c = PixelTrace.begin(source.id, "all");
            var userTask = null;
            try {
                userTask = queueItem(source, "during-session");
                interrupted = expectThrow(function () { PixelTrace.step(c.token); }, "Interleaved user queue task was not protected");
                requireIt(userTask.status === RQItemStatus.QUEUED && queue.numItems === 2, "Step touched interleaved user queue item");
            } finally {
                var closed = PixelTrace.finish(c.token);
                if (userTask) userTask.remove();
            }
            requireIt(closed.warnings.length === 0 && countTemp() === 0 && queue.numItems === 1, "Cleanup failed after interruption");
        } finally { sentinel.remove(); }
        requireIt(namesAndStates(source) === state && queue.numItems === 0 && app.project.numItems === numItems, "Fixture state changed after recovery");

        // Simulate an editor moving the target after analysis. A stale index would select another layer.
        var target = source.layer("Shape"), originalIndex = target.index, stableId = target.id;
        var next = source.layer(originalIndex + 1);
        target.moveToBeginning();
        var reorderedIndex = target.index;
        try {
            PixelTrace.locate(source.id, stableId);
            requireIt(app.project.activeItem.id === source.id && source.selectedLayers.length === 1 &&
                source.selectedLayers[0].id === stableId && reorderedIndex !== originalIndex, "Layer locator failed after reorder");
        } finally {
            target.moveBefore(next);
            for (var i = 1; i <= source.numLayers; i++) source.layer(i).selected = true;
        }
        return {comp: {id: live.compId, name: live.name, time: live.time, width: live.width, height: live.height},
            render: result, queuedBeforeBegin: blocked, queuedDuringStep: interrupted,
            untouchedInactiveQueueStatus: disabledStatus, cancelCleanedBaseline: true, originalStateMatch: true,
            originalState: state, finalQueueItems: queue.numItems, residualTempItems: countTemp(),
            locator: {layerId: stableId, originalIndex: originalIndex, reorderedIndex: reorderedIndex, selectedByIdentity: true}};
    }
    function benchmark(count) {
        var comp = app.project.items.addComp("Benchmark " + count, 320, 180, 1, 2, 25);
        var solid = null;
        try {
            var first = comp.layers.addSolid([0.25, 0.64, 0.87], "Bench 1", 30, 24, 1);
            solid = first.source;
            for (var i = 0; i < count; i++) {
                var l = i === 0 ? first : comp.layers.add(solid);
                l.name = "Bench " + (i + 1);
                l.transform.position.setValue([18 + ((i * 47) % 282), 14 + ((i * 31) % 150)]);
            }
            comp.time = 0.48;
            comp.openInViewer();
            var data = render(comp, "all", "bench" + count);
            requireIt(data.total === count + 1, "Unexpected benchmark render count");
            return data;
        } finally {
            comp.remove();
            if (solid && solid.usedIn.length === 0) solid.remove();
            source.openInViewer();
        }
    }
    if (command === "phase") return phase();
    var runs = {};
    var sizes = [10, 30, 50];
    for (var j = 0; j < sizes.length; j++) {
        var n = sizes[j];
        runs[n] = benchmark(n);
        probe.report("bench" + n, runs[n]);
    }
    return {width: 320, height: 180, frameRate: 25, layers: "30x24 solids sharing one source", runs: runs};
};
