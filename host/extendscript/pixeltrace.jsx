// PixelTrace CEP host. ES3 syntax is required by ExtendScript.
if (typeof $.global.PixelTrace === "undefined") {
$.global.PixelTrace = (function () {
    var prefix = "__PIXELTRACE_TMP__";
    var active = null;
    var lastMapping = null;
    var dispatchMeta = null, owner = "", generation = 0, highWater = 0, receipts = [], startedTasks = {};
    var traceFailed = false;

    function hostLog(event, state, error, frame) {
        if (!dispatchMeta) return;
        var m = dispatchMeta, file = null, opened = false;
        try {
            var parent = new Folder(Folder.userData.fullName + "/PixelTrace");
            var dir = new Folder(parent.fullName + "/traces");
            if ((!parent.exists && !parent.create()) || (!dir.exists && !dir.create())) throw Error("trace folder");
            file = new File(dir.fullName + "/" + m.panelId + "-host.jsonl");
            file.encoding = "UTF-8";
            opened = file.open("a");
            if (!opened) throw Error("trace file");
            if (!file.writeln(encode({panelId:m.panelId, taskId:m.taskId, requestId:m.requestId,
                    timestamp:new Date().getTime(), side:"host", method:m.method, event:event,
                    state:state, error:error ? String(error) : "", frame:frame}))) throw Error("trace write");
        } catch (e) { traceFailed = true; }
        finally { if (opened && !file.close()) traceFailed = true; }
    }

    function fail(message) { throw new Error(message); }
    function valid(object) {
        return object !== null && typeof object !== "undefined" && isValid(object);
    }

    function currentComp() {
        var comp = app.project && app.project.activeItem;
        if (!(comp instanceof CompItem)) fail("请先在 AE 中打开合成，并激活其时间轴或合成查看器。");
        if (comp.name.indexOf(prefix) === 0) fail("请切回原始合成。");
        return comp;
    }

    function describe(layer, time) {
        var kind = "图层";
        var reason = "";
        if (layer instanceof CameraLayer) kind = "摄像机";
        else if (layer instanceof LightLayer) kind = "灯光";
        else if (layer.adjustmentLayer) kind = "调整层";
        else if (layer instanceof ShapeLayer) kind = "形状";
        else if (layer instanceof TextLayer) kind = "文字";
        else if (layer.source instanceof CompItem) kind = "预合成";
        if (!layer.enabled) reason = "视频开关已关闭";
        else if (layer.guideLayer) reason = "参考线图层不参与输出";
        else if (!layer.hasVideo && !(layer instanceof CameraLayer) && !(layer instanceof LightLayer)) reason = "没有视频";
        else if (time < Math.min(layer.inPoint, layer.outPoint) || time >= Math.max(layer.inPoint, layer.outPoint)) reason = "当前帧在图层范围外";
        if (typeof layer.id !== "number") fail("当前 AE 缺少稳定的图层 ID，需要 AE 22 或更高版本。");
        return {id:layer.id, index:layer.index, name:layer.name, kind:kind, selected:!!layer.selected, eligible:!reason, reason:reason};
    }

    function inspect() {
        var comp = currentComp();
        var layers = [], i, issue = "";
        if (comp.useProxy) issue = "当前合成使用代理，请先切回合成源画面。";
        else try { safeQueue(null); } catch (error) { issue = String(error); }
        for (i = 1; i <= comp.numLayers; i++) layers.push(describe(comp.layer(i), comp.time));
        return {compId:comp.id, name:comp.name, time:comp.time, frameDuration:comp.frameDuration,
            projectName:app.project.file ? app.project.file.displayName : "未保存工程",
            projectPath:app.project.file ? app.project.file.fsName : "", renderIssue:issue,
            width:comp.width, height:comp.height, layers:layers, saved:!!app.project.file,
            pixelAspect:comp.pixelAspect, displayStartTime:comp.displayStartTime, aeVersion:app.version};
    }

    function safeQueue(owned) {
        var queue = app.project.renderQueue;
        if (queue.rendering) fail("AE 正在渲染。请等待现有任务完成。");
        var i, item, status;
        for (i = 1; i <= queue.numItems; i++) {
            item = queue.item(i);
            if (owned && item === owned) continue;
            status = item.status;
            // AE can keep render=true on completed history. queue.render() skips these entries.
            if (status === RQItemStatus.DONE) continue;
            if (status === RQItemStatus.QUEUED || status === RQItemStatus.RENDERING || status === RQItemStatus.WILL_CONTINUE || item.render)
                fail("渲染队列中已有待执行或暂停的任务。请先在 AE 处理该任务，再开始分析。");
        }
    }

    // Do not follow project paths when cleaning. Remove only AE frames we asked
    // for inside this session's newly created private directory.
    function cleanup(s) {
        var warnings = [], files, i;
        try { if (valid(s.item)) s.item.remove(); }
        catch (e1) { warnings.push("清理临时渲染项失败：" + e1.toString()); }
        try {
            if (valid(s.copy)) {
                // An editor may have queued or nested our temp comp while the
                // CEP panel was between frames. Removing it would remove their
                // newly created dependency as well.
                var referenced = s.copy.usedIn.length > 0;
                var queue = app.project.renderQueue;
                for (i = 1; !referenced && i <= queue.numItems; i++) {
                    referenced = queue.item(i).comp.id === s.copy.id;
                }
                if (referenced) warnings.push("临时合成仍被图层或渲染任务引用，已保留：" + s.copy.name);
                else s.copy.remove();
            }
        }
        catch (e2) { warnings.push("清理临时合成失败：" + e2.toString()); }
        try {
            if (s.folder && s.folder.exists) {
                files = s.folder.getFiles();
                for (i = 0; i < files.length; i++) {
                    if (files[i] instanceof File && !files[i].alias && /^__PIXELTRACE_TMP__frame\d+_-?\d+\.png$/i.test(files[i].name)) {
                        if (!files[i].remove()) warnings.push("无法删除 " + files[i].fsName);
                    }
                }
                if (!s.folder.remove()) warnings.push("请检查残留目录 " + s.folder.fsName);
            }
        } catch (e3) { warnings.push("清理临时目录失败：" + e3.toString()); }
        if (!warnings.length) active = null;
        return warnings;
    }

    function interrupted(s, error) {
        s.failed = true;
        var warnings = cleanup(s);
        fail(error.toString() + (warnings.length ? "\n" + warnings.join("\n") : ""));
    }

    function scanProperties(prop, label, warnings, topLayer, route) {
        if (!prop) return;
        if (prop.propertyType === PropertyType.PROPERTY) {
            if (!prop.canSetExpression) return;
            if (prop.expressionError) fail("表达式报错：" + label + " / " + prop.name + "，" + prop.expressionError);
            if (!prop.expressionEnabled) return;
            warnings.expressions = true;
            // Cross-comp lookups can still resolve to original layers during ablation.
            // Use separate patterns: this ExtendScript version mishandles their alternation.
            var expression = prop.expression;
            if (/\bthisComp\s*\.\s*name\b/.test(expression) || /\bthisComp\s*\.\s*id\b/.test(expression) ||
                    /\bcomp\s*\(/.test(expression))
                fail("表达式依赖合成身份、跨合成引用，无法验证副本与原图一致：" + label + " / " + prop.name);
            if (/\brandom\s*\(/.test(expression) || /\bgaussRandom\s*\(/.test(expression) ||
                    /\bwiggle\s*\(/.test(expression) || /\bseedRandom\s*\(/.test(expression)) {
                warnings.verifyExpressions = true;
                if (topLayer) warnings.dynamicProperties.push({prop:prop,layer:topLayer,route:route.slice(0),label:label+" / "+prop.name});
            }
            return;
        }
        for (var i = 1; i <= prop.numProperties; i++) {
            if (topLayer) route.push(i);
            scanProperties(prop.property(i), label, warnings, topLayer, route);
            if (topLayer) route.pop();
        }
    }

    function scanDependencies(comp, visited, warnings) {
        if (visited[comp.id]) return;
        visited[comp.id] = true;
        var i, j, layer, source, effects, fx, label;
        // A layer's numProperties includes only its indexed groups. Named
        // groups such as Transform and Text must be addressed by match name.
        var groups = ["ADBE Transform Group", "ADBE Effect Parade", "ADBE Mask Parade", "ADBE MTrackers",
            "ADBE Root Vectors Group", "ADBE Text Properties", "ADBE Time Remapping", "ADBE Audio Group",
            "ADBE Camera Options Group", "ADBE Light Options Group", "ADBE Material Options Group",
            "ADBE Layer Styles", "ADBE Layer Overrides", "ADBE Extrsn Options Group"];
        for (i = 1; i <= comp.numLayers; i++) {
            layer = comp.layer(i);
            source = layer.source;
            if (source && (source.footageMissing || (source.useProxy && source.proxySource && source.proxySource.missingFootagePath)))
                fail("合成引用了缺失素材：" + comp.name + " / " + layer.name);
            if (source instanceof CompItem) scanDependencies(source, visited, warnings);
            label = comp.name + " / " + layer.name;
            for (j = 0; j < groups.length; j++) scanProperties(layer.property(groups[j]), label, warnings,
                comp.id === warnings.topCompId ? i : 0,[groups[j]]);
            effects = layer.property("ADBE Effect Parade");
            if (!effects) continue;
            for (j = 1; j <= effects.numProperties; j++) {
                fx = effects.property(j);
                if (/^ADBE Missing|^Missing:|^缺失[：:]/i.test(fx.matchName) || /^Missing:|^缺失[：:]/i.test(fx.name))
                    fail("合成包含缺失效果：" + comp.name + " / " + layer.name + " / " + fx.name);
                if (fx.matchName.indexOf("ADBE ") !== 0) warnings.externalEffects = true;
            }
        }
    }

    function begin(expectedCompId, scope, expectedTime, expectedLayerIds, tempParent, expectedProjectPath) {
        if (active) fail("已有分析会话正在运行，请先结束当前会话。");
        var comp = currentComp();
        if (typeof expectedProjectPath === "string" &&
                expectedProjectPath !== (app.project.file ? app.project.file.fsName : ""))
            fail("工程文件已切换或另存，请刷新后重新分析。");
        if (comp.id !== expectedCompId) fail("当前合成已切换，请刷新图层列表。");
        if (comp.useProxy) fail("当前合成正在显示代理。请先切回合成源画面，再分析其图层。");
        if (typeof expectedTime === "number" && Math.abs(expectedTime - comp.time) > 0.00001) fail("合成时间已变化，请刷新后重试。");
        if (scope !== "all" && scope !== "selected" && scope !== "subset") fail("未知的分析范围。");
        if (scope === "subset" && (!expectedLayerIds || !expectedLayerIds.length)) fail("请先勾选需要分析的图层。");
        safeQueue(null);
        var info = inspect(), candidates = [], i, d, flags = {}, warnings = [];
        for (i = 0; i < info.layers.length; i++) {
            d = info.layers[i];
            var included = scope === "all" || (scope === "selected" && d.selected);
            if (scope === "subset") included = expectedLayerIds[candidates.length] === d.id;
            if (d.eligible && included) candidates.push(d);
        }
        if (!candidates.length) fail(scope === "all" ? "当前帧没有可分析的图层。" : "请在 AE 时间轴选择当前帧可见的视频图层。");
        if (expectedLayerIds) {
            if (expectedLayerIds.length !== candidates.length) fail("候选图层已变化，请刷新后重新确认。");
            for (i = 0; i < candidates.length; i++) {
                if (expectedLayerIds[i] !== candidates[i].id) fail("候选图层已变化，请刷新后重新确认。");
            }
        }
        flags.topCompId = comp.id;
        flags.dynamicProperties = [];
        scanDependencies(comp, {}, flags);
        // Offset timelines require Work Area Only on this AE version. Do not move
        // a user's source work area to obtain the independent reference.
        if (flags.verifyExpressions && comp.displayStartTime !== 0 &&
                (Math.abs(comp.workAreaStart - comp.time) > 0.00001 ||
                 Math.abs(comp.workAreaDuration - comp.frameDuration) > 0.00001))
            fail("结果不确定：此动态表达式合成的起始时间非零，原合成工作区未定位为当前单帧，无法安全取得对照。");
        if (flags.externalEffects) warnings.push("检测到外部效果。请核实插件授权、水印及重复渲染的一致性。");
        if (flags.expressions) warnings.push("合成使用表达式。请对照 AE 预览确认基准帧；动态名称、外部状态等依赖可能在副本中产生不同结果。");
        if (flags.verifyExpressions) warnings.push("动态表达式按当前帧条件验证：逐像素核对原合成、副本和重复消融帧。");
        var token = (new Date()).getTime() + "_" + Math.floor(Math.random() * 1000000000);
        var parent = tempParent ? new Folder(tempParent) : Folder.temp;
        if (!parent.exists || parent.alias) fail("临时目录不可用，请在设置中重新选择目录。");
        var dir = new Folder(parent.fullName + "/" + prefix + token);
        if (dir.exists || !dir.create()) fail("无法创建独立临时目录：" + dir.fsName);
        var s = {token:token, taskId:dispatchMeta ? dispatchMeta.taskId : null, source:comp, folder:dir, copy:null, item:null, completed:0,
            total:candidates.length + 1, layers:candidates, mapping:{}, time:comp.time, template:null, failed:false};
        s.verifyExpressions = !!flags.verifyExpressions;
        s.dynamicProperties = flags.dynamicProperties;
        s.frameSerial = 0;
        active = s;
        var ready = false, error;
        try {
            s.copy = comp.duplicate();
            s.copy.name = prefix + token;
            s.copy.resolutionFactor = [1, 1];
            // Work areas use the playhead's relative time on offset timelines.
            // Extend to the full comp before moving start past an existing short work area.
            if (s.copy.displayStartTime !== 0) {
                s.copy.workAreaStart = 0;
                s.copy.workAreaDuration = s.copy.duration;
                s.copy.workAreaStart = s.time;
                s.copy.workAreaDuration = s.copy.frameDuration;
            }
            if (s.copy.numLayers !== comp.numLayers) fail("合成副本的层数不一致。");
            var original, duplicate;
            for (i = 0; i < candidates.length; i++) {
                d = candidates[i];
                original = comp.layer(d.index);
                duplicate = s.copy.layer(d.index);
                if (original.id !== d.id || duplicate.id === original.id || original.name !== duplicate.name ||
                    original.matchName !== duplicate.matchName || (original.source && (!duplicate.source || original.source.id !== duplicate.source.id)))
                    fail("无法确认原始图层和副本之间的对应关系：" + d.name);
                s.mapping[d.id] = {original:original, duplicate:duplicate, duplicateId:duplicate.id};
            }
            s.revision = app.project.revision;
            ready = true;
            return {token:token, tempFolder:dir.fsName, total:s.total, compId:comp.id, name:comp.name, time:s.time, layers:candidates,
                width:comp.width,height:comp.height,warnings:warnings,verifyExpressions:s.verifyExpressions};
        } catch (e) { error = e; }
        finally { if (!ready) interrupted(s, error); }
    }

    function selectOutput(item, s) {
        var om = item.outputModule(1), names = om.templates, ordered = [], i, settings, name;
        if (s.template !== null) {
            om.applyTemplate(s.template);
            return;
        }
        // Names and available codecs vary by AE installation. Enumerate locally,
        // prefer its stock straight 8-bit PNG, then verify the applied format.
        for (i = 0; i < names.length; i++) ordered.push(names[i]);
        function priority(n) {
            if (/x-factor 8$/i.test(n)) return 0;
            if (/png/i.test(n)) return 1;
            if (/premul/i.test(n)) return 4;
            if (/x-factor 16$/i.test(n)) return 3;
            return 2;
        }
        ordered.sort(function(a,b) { return priority(a) - priority(b); });
        for (i = 0; i < ordered.length; i++) {
            name = ordered[i];
            try {
                item.outputModule(1).applyTemplate(name);
                settings = item.outputModule(1).getSettings(GetSettingsFormat.STRING);
                if (String(settings["Format"]).toLowerCase().indexOf("png") < 0) continue;
                if (settings["Channels"] !== "RGB + Alpha" || settings["Color"] !== "Straight (Unmatted)" ||
                    settings["Depth"] !== "Millions of Colors+" || settings["Video Output"] !== "true" ||
                    settings["Crop"] !== "false" || settings["Resize"] !== "false" || settings["Use Region of Interest"] !== "false") continue;
                s.template = name;
                return;
            } catch (ignored) { /* This local preset cannot be used for RGBA PNG. */ }
        }
        fail("找不到可用的 8 位直通 RGB + Alpha PNG 序列输出模块。请在 AE 输出模块模板中创建后重试。");
    }

    function pngInfo(file, width, height) {
        file.encoding = "BINARY";
        if (!file.open("r")) fail("无法读取渲染结果：" + file.fsName);
        var h;
        try { h = file.read(26); }
        finally { file.close(); }
        function size(offset) {
            return (((h.charCodeAt(offset) * 256 + h.charCodeAt(offset+1)) * 256 + h.charCodeAt(offset+2)) * 256 + h.charCodeAt(offset+3));
        }
        if (h.length < 26 || h.substr(0,8) !== "\x89PNG\r\n\x1a\n" || h.substr(12,4) !== "IHDR" ||
                size(16) !== width || size(20) !== height || h.charCodeAt(24) !== 8 || h.charCodeAt(25) !== 6)
            fail("输出并非原始尺寸的 8 位 RGBA PNG：" + file.fsName);
    }

    function configureRender(item) {
        // Apply to the private queue item only. User-defined queue defaults
        // may otherwise suppress effects, ignore solo, or resample time.
        var required = {"Resolution":"Full", "Quality":"Current Settings", "Effects":"Current Settings",
            "Proxy Use":"Current Settings", "Solo Switches":"Current Settings", "Guide Layers":"All Off",
            "Color Depth":"Current Settings", "Motion Blur":"Current Settings", "Frame Blending":"Current Settings",
            "Field Render":"Off", "3:2 Pulldown":"Off", "Frame Rate":"Use comp's frame rate"};
        var current = item.getSettings(GetSettingsFormat.STRING), key, changes = {}, any = false;
        for (key in required) {
            if (current[key] !== required[key]) { changes[key] = required[key]; any = true; }
        }
        if (any) {
            item.setSettings(changes);
            current = item.getSettings(GetSettingsFormat.STRING);
            for (key in required) {
                if (current[key] !== required[key]) fail("渲染设置无法验证：" + key + " = " + current[key]);
            }
        }
    }

    function renderFrame(s, target) {
        safeQueue(null);
        var queue = app.project.renderQueue;
        target = target || s.copy;
        var useWorkArea = target.displayStartTime !== 0;
        var item = queue.items.add(target);
        s.item = item;
        try {
            if (item.numOutputModules !== 1) fail("临时任务存在额外输出模块，已停止渲染。");
            item.logType = LogType.ERRORS_ONLY;
            configureRender(item);
            selectOutput(item, s);
            var om = item.outputModule(1);
            om.postRenderAction = PostRenderAction.NONE;
            var stem = prefix + "frame" + s.frameSerial++ + "_";
            var file = new File(s.folder.fullName + "/" + stem + "[#####].png");
            item.outputModule(1).file = file;
            if (item.outputModule(1).file.fsName !== file.fsName) fail("AE 未接受本次会话的私有输出路径。");
            item.skipFrames = 0;
            if (useWorkArea) {
                if (item.getSettings(GetSettingsFormat.STRING)["Time Span"] !== "Work Area Only")
                    item.setSettings({"Time Span":"Work Area Only"});
                if (item.getSettings(GetSettingsFormat.STRING)["Time Span"] !== "Work Area Only" ||
                        Math.abs(target.workAreaStart - s.time) > 0.00001)
                    fail("无法在非零起始时间的合成中定位当前帧。Time Span=" +
                        item.getSettings(GetSettingsFormat.STRING)["Time Span"] + ", workArea=" +
                        target.workAreaStart + "/" + target.workAreaDuration + ", queue=" + item.timeSpanStart +
                        "/" + item.timeSpanDuration + ", playhead=" + s.time);
            } else {
                item.timeSpanStart = s.time;
                item.timeSpanDuration = target.frameDuration;
                if (Math.abs(item.timeSpanStart - s.time) > 0.00001) fail("无法设置指定的渲染起始时间。");
            }
            if (Math.abs(item.timeSpanDuration - target.frameDuration) > 0.00001) fail("无法设置指定时间的一帧渲染范围。");
            item.render = true;
            if (item.status !== RQItemStatus.QUEUED) fail("临时渲染任务未就绪。");
            safeQueue(item);
            hostLog("render.started", "rendering", null, stem);
            var nativeStart = new Date().getTime(), renderError = null;
            try { queue.render(); }
            catch (nativeError) { renderError = nativeError; throw nativeError; }
            finally {
                s.rqEndMs = new Date().getTime();
                s.rqStartMs = nativeStart;
                s.rqRenderMs += s.rqEndMs - nativeStart;
                hostLog("render.ended", renderError ? "failed" : "returned", renderError, stem);
            }
            var files = s.folder.getFiles(stem + "*.png");
            if (item.status !== RQItemStatus.DONE) {
                // RQItem has no documented index. Resolve our private comp in
                // a fresh queue enumeration; never change a user's queue item.
                var refreshed = "未找到", i, candidate;
                for (i = 1; i <= queue.numItems; i++) {
                    candidate = queue.item(i);
                    if (candidate.comp.id === target.id && candidate.outputModule(1).file.fsName === file.fsName) { refreshed = String(candidate.status); break; }
                }
                fail("AE 单帧渲染未完成。状态：" + item.status + "，队列重新读取：" + refreshed + "，本次 PNG 数量：" + files.length);
            }
            if (files.length !== 1 || !(files[0] instanceof File) || files[0].alias ||
                    !/^__PIXELTRACE_TMP__frame\d+_-?\d+\.png$/i.test(files[0].name))
                fail("期望 1 张 PNG，实际找到 " + files.length + " 张。目录：" + s.folder.fsName);
            pngInfo(files[0], target.width, target.height);
            return files[0].fsName;
        } finally {
            if (valid(item)) item.remove();
            s.item = null;
        }
    }

    function session(token) {
        if (!active || active.token !== token) fail("分析会话已失效，请重新分析。");
        return active;
    }

    function sameExpressionValue(a,b) {
        if (typeof a === "number") return typeof b === "number" && isFinite(a) && a === b;
        if (typeof a === "string" || typeof a === "boolean") return a === b;
        if (!(a instanceof Array) || !(b instanceof Array) || a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++) if (!sameExpressionValue(a[i],b[i])) return false;
        return true;
    }

    function ablatedExpressionsMismatch(s) {
        // Removing a cover can reveal a copy-specific random seed that was invisible
        // in both baselines. A repeatedly wrong ablation must not be ranked as zero.
        // Nested precomps are shared with the source; only top-level layers acquired new IDs.
        for (var i = 0; i < s.dynamicProperties.length; i++) {
            var entry = s.dynamicProperties[i], other = s.copy.layer(entry.layer);
            try {
                for (var j = 0; other && j < entry.route.length; j++) other = other.property(entry.route[j]);
                if (!other || other.matchName !== entry.prop.matchName || !other.expressionEnabled ||
                        !sameExpressionValue(entry.prop.valueAtTime(s.time,false),other.valueAtTime(s.time,false)) ||
                        entry.prop.expressionError || other.expressionError) return entry.label;
            } catch(e) { return entry.label + " (" + String(e) + ")"; }
        }
        return "";
    }

    function step(token) {
        var s = session(token), layer = null, wasEnabled, wasLocked, path, d = null, successful = false, error;
        s.rqRenderMs = 0;
        if (s.failed || s.completed >= s.total) fail("没有待执行的渲染。");
        try {
            if (!valid(s.source) || !valid(s.copy)) fail("工程或临时合成已改变。");
            if (s.revision !== app.project.revision) fail("分析期间工程发生变化，请重新分析。");
            safeQueue(null);
            if (s.completed > 0) {
                d = s.layers[s.completed - 1];
                var mapped = s.mapping[d.id];
                layer = mapped.duplicate;
                if (!valid(layer) || layer.containingComp.id !== s.copy.id || layer.id !== mapped.duplicateId ||
                    !valid(mapped.original) || mapped.original.id !== d.id) fail("图层映射失效，请重新分析。");
                wasEnabled = layer.enabled;
                wasLocked = layer.locked;
            }
            try {
                if (layer) {
                    if (wasLocked) layer.locked = false;
                    layer.enabled = false;
                }
                path = renderFrame(s);
                var expressionChecks = [], expressionMismatch = "";
                if (s.verifyExpressions) {
                    expressionChecks.push({role:"copy-repeat",path:renderFrame(s)});
                    if (!layer) {
                        expressionChecks.push({role:"source",path:renderFrame(s,s.source)});
                        expressionChecks.push({role:"source-repeat",path:renderFrame(s,s.source)});
                    } else expressionMismatch = ablatedExpressionsMismatch(s);
                }
            } finally {
                if (layer && valid(layer)) {
                    try { layer.enabled = wasEnabled; }
                    finally { if (wasLocked) layer.locked = true; }
                }
            }
            s.completed++;
            s.revision = app.project.revision;
            successful = true;
            return {path:path,layerId:d ? d.id : null,completed:s.completed,total:s.total,expressionChecks:expressionChecks,expressionMismatch:expressionMismatch,
                done:s.completed === s.total,backend:"renderQueue",rqRenderMs:s.rqRenderMs,
                rqStartMs:s.rqStartMs,rqEndMs:s.rqEndMs,template:s.template};
        } catch (e) { error = e; }
        finally { if (!successful) interrupted(s, error); }
    }

    function finish(token) {
        if (!active) return {warnings:[]};
        var s = session(token);
        if (!s.failed && s.completed === s.total) lastMapping = {source:s.source, mapping:s.mapping};
        return {warnings:cleanup(s)};
    }

    function locate(compId, layerId) {
        var map = lastMapping;
        if (!map || !valid(map.source) || map.source.id !== compId || !map.mapping[layerId])
            fail("分析结果不属于当前工程，请重新分析。");
        var layer = map.mapping[layerId].original;
        if (!valid(layer) || layer.id !== layerId || layer.containingComp.id !== compId) fail("原始图层已删除，请重新分析。");
        if (layer.locked) fail("原始图层已锁定，AE 无法选择。请按需手动解锁。");
        var comp = map.source, i;
        comp.openInViewer();
        var selected = comp.selectedLayers;
        for (i = 0; i < selected.length; i++) selected[i].selected = false;
        layer.selected = true;
        if (!layer.selected) fail("AE 未能选择目标图层。");
        return {id:layer.id,index:layer.index,name:layer.name};
    }

    // ExtendScript's JSON global can depend on other panels. Serialize only
    // plain, local response data, without relying on that global.
    function encode(value) {
        var kind = typeof value, parts = [], i;
        if (value === null || kind === "undefined") return "null";
        if (kind === "number") return isFinite(value) ? String(value) : "null";
        if (kind === "boolean") return String(value);
        if (kind === "string") return '"' + value.replace(/["\\\x00-\x1f\u2028\u2029]/g, function(ch) {
            if (ch === '"' || ch === "\\") return "\\" + ch;
            return "\\u" + ("000" + ch.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        if (value instanceof Array) {
            for (i = 0; i < value.length; i++) parts.push(encode(value[i]));
            return "[" + parts.join(",") + "]";
        }
        for (i in value) if (value.hasOwnProperty(i)) parts.push(encode(i) + ":" + encode(value[i]));
        return "{" + parts.join(",") + "}";
    }
    function pending() {
        return active ? {token:active.token, taskId:active.taskId, name:valid(active.source) ? active.source.name : "",
            completed:active.completed, total:active.total} : null;
    }
    function hello() {
        var file = app.project && app.project.file;
        return {protocol:1, aeVersion:app.version, saved:!!file, projectName:file ? file.displayName : "未保存工程"};
    }
    var api = {hello:hello,inspect:inspect,begin:begin,step:step,finish:finish,locate:locate,pending:pending};
    function validMeta(m) {
        return m && /^p-[a-f0-9]{24}$/.test(m.panelId) && /^[pt]-[a-f0-9]{24}$/.test(m.taskId) &&
            typeof m.generation === "number" && m.generation > 0 && isFinite(m.generation) &&
            typeof m.sequence === "number" && m.sequence > 0 && Math.floor(m.sequence) === m.sequence &&
            m.requestId === m.panelId + "-" + m.sequence;
    }
    function receipt(id) {
        for (var i = receipts.length - 1; i >= 0; i--) if (receipts[i].id === id) return receipts[i];
        return null;
    }
    api.requestStatus = function(m) {
        if (!validMeta(m)) return encode({state:"invalid"});
        var entry = m.panelId === owner ? receipt(m.requestId) : null;
        // Fence an undelivered request before reporting it absent. Even if CEP
        // delivers its original script later it must never start a new render.
        if (!entry && m.panelId === owner && highWater < m.sequence) highWater = m.sequence;
        return encode({taskId:m.taskId, requestId:m.requestId, state:entry ? "completed" : "unknown",
            response:entry ? entry.raw : null});
    };
    api.call = function(method, args, meta) {
        var tracked = false, issued = new Date().getTime(), result, row, raw;
        var reply = {ok:false, taskId:meta ? meta.taskId : null, requestId:meta ? meta.requestId : null};
        try {
            if (!api.hasOwnProperty(method) || method === "call" || method === "requestStatus") fail("未知的请求。");
            if (meta) {
                if (!validMeta(meta)) fail("无效的 AE 请求标识。");
                if (method === "hello" && owner !== meta.panelId) {
                    if (meta.generation <= generation) fail("面板会话已失效。");
                    owner = meta.panelId; generation = meta.generation; highWater = 0; receipts = []; startedTasks = {};
                }
                if (owner !== meta.panelId || generation !== meta.generation) fail("面板连接已失效，请重新打开面板。");
                row = receipt(meta.requestId);
                if (row) {
                    if (row.taskId !== meta.taskId || row.method !== method || row.args !== encode(args))
                        fail("AE 请求标识被用于不同操作。");
                    return row.raw;
                }
                if (meta.sequence <= highWater) fail("AE 请求已过期。");
                highWater = meta.sequence;
                meta.method = method;
                dispatchMeta = meta;
                traceFailed = false;
                tracked = true;
                hostLog("host.started", "running");
                if (method === "hello" && traceFailed) fail("无法写入 AE 诊断日志，请检查脚本文件写入权限与用户目录。");
                if (method === "begin") {
                    if (meta.taskId === meta.panelId || startedTasks[meta.taskId]) fail("同一分析任务已启动。");
                    startedTasks[meta.taskId] = true;
                }
                if (method === "step") {
                    if (!active || active.taskId !== meta.taskId || args[1] !== active.completed) fail("渲染任务或帧序号已失效。");
                }
                if (method === "finish" && active && active.taskId !== meta.taskId && meta.taskId !== meta.panelId)
                    fail("清理请求不属于当前任务。");
            }
            result = api[method].apply(null,args || []);
            reply.ok = true; reply.value = result;
        } catch (e) { reply.error = e.toString(); }
        if (tracked) {
            reply.hostMs = new Date().getTime() - issued;
            hostLog("host.returned", reply.ok ? "completed" : "failed", reply.error);
            reply.traceFailed = traceFailed;
            dispatchMeta = null;
            raw = encode(reply);
            receipts.push({id:meta.requestId, taskId:meta.taskId, method:method, args:encode(args), raw:raw});
            if (receipts.length > 8) receipts.shift();
            return raw;
        }
        return encode(reply);
    };
    return api;
})();
}
