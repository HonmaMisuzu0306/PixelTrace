// Private QA fixture builder, invoked through CSInterface in the acceptance instance.
(function () {
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "number" || typeof v === "boolean") return String(v);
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
    function fail(message) { throw Error(message); }
    var runPath = $.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!runPath) return json({ok:false,error:"Missing private acceptance environment."});
    var dir = new Folder(runPath), marker = new File(dir.fullName + "/launch.marker");
    var fixtureFile = new File(dir.fullName + "/fixture.aep");
    if (!marker.exists) return json({ok:false,error:"Missing private acceptance marker."});
    if ($.global.PixelTraceScale) return $.global.PixelTraceScale.call("install", []);
    var token;
    if (!marker.open("r")) return json({ok:false,error:"Cannot read private acceptance marker."});
    try { token = marker.read(); } finally { marker.close(); }
    if (!token || !app.project.file || fixtureFile.fsName !== app.project.file.fsName)
        return json({ok:false,error:"Expected the private fixture.aep."});
    var state = null;

    function guard() {
        if (!marker.exists || !marker.open("r")) fail("Acceptance marker disappeared.");
        var t;
        try { t = marker.read(); } finally { marker.close(); }
        var path = app.project.file && app.project.file.fsName;
        if (t !== token || (path !== fixtureFile.fsName && !(state && state.saved && path === state.saved.fsName)))
            fail("Private fixture identity changed.");
    }
    function own(item) {
        state.items.push(item);
        return item;
    }
    function comp(name,w,h,par) {
        var c = own(app.project.items.addComp(name,w,h,par || 1,2,25));
        c.parentFolder = state.folder;
        c.time = 0.48;
        return c;
    }
    function solid(c,name,color,w,h,cx,cy) {
        var l = c.layers.addSolid(color,name,w,h,c.pixelAspect,2);
        var source = own(l.source);
        var parent = source.parentFolder;
        if (parent.id !== app.project.rootFolder.id && !state.before[parent.id] &&
                parent.id !== state.folder.id && !state.autoFolders[parent.id]) {
            own(parent);
            state.autoFolders[parent.id] = true;
        }
        source.parentFolder = state.folder;
        l.property("ADBE Transform Group").property("ADBE Position").setValue([cx,cy]);
        return l;
    }
    function place(layer, cx, cy) {
        layer.property("ADBE Transform Group").property("ADBE Position").setValue([cx,cy]);
    }
    function opacity(layer, percent) {
        layer.property("ADBE Transform Group").property("ADBE Opacity").setValue(percent);
    }
    function makeCase(key,c) {
        var item = {key:key,comp:c,refs:[],info:{key:key,compId:c.id,name:c.name,width:c.width,height:c.height,
            pixelAspect:c.pixelAspect,time:c.time,layers:[],probes:{}}};
        state.cases[key] = item;
        return item;
    }
    function candidate(scene,l,role,x,y,w,h) {
        scene.refs.push(l);
        scene.info.layers.push({id:l.id,index:l.index,name:l.name,role:role,x:x,y:y,width:w,height:h});
        scene.info.probes[role] = {x:x+Math.floor(w/2),y:y+Math.floor(h/2),winner:l.id};
    }
    function indices(scene) {
        for (var i = 0; i < scene.refs.length; i++) scene.info.layers[i].index = scene.refs[i].index;
    }
    function backdrop(c, factor) {
        var w = c.width, h = c.height;
        var plate = solid(c,"Gradient ground",[0.3,0.4,0.5],w,h,w/2,h/2);
        var ramp = plate.property("ADBE Effect Parade").addProperty("ADBE Ramp");
        ramp.property(1).setValue([0,0]);
        ramp.property(2).setValue([0.15,0.29,0.44,1]);
        ramp.property(3).setValue([w,h]);
        ramp.property(4).setValue([0.7,0.57,0.38,1]);
        var stripe = solid(c,"Horizontal grain",[0.70,0.80,0.83],w,6*factor,w/2,48*factor);
        opacity(stripe,18);
        for (var j = 1; j < 12; j++) place(stripe.duplicate(),w/2,(48+88*j)*factor);
        var grade = solid(c,"Ground tint",[1,1,1],w,h,w/2,h/2);
        grade.adjustmentLayer = true;
        var tint = grade.property("ADBE Effect Parade").addProperty("ADBE Tint");
        tint.property(1).setValue([0.07,0.12,0.2,1]);
        tint.property(2).setValue([0.91,0.82,0.68,1]);
        tint.property(3).setValue(18);
    }
    function nestedPlate(key,w,h,par) {
        var child = comp("PixelTrace nested " + key,w,h,par);
        solid(child,"Warm paper",[0.82,0.46,0.16],w,h,w/2,h/2);
        solid(child,"Ink band",[0.13,0.22,0.28],w,Math.max(4,Math.floor(h/8)),w/2,Math.floor(h/4));
        return child;
    }
    function mainCase(key,factor) {
        var c = comp(key === "hd" ? "PixelTrace HD" : "PixelTrace UHD",1920*factor,1080*factor,1);
        var scene = makeCase(key,c), w=560*factor, h=232*factor;
        var lx=160*factor, rx=1040*factor, ty=176*factor, by=620*factor;
        backdrop(c,factor);
        var nested = c.layers.add(nestedPlate(key,w,h,1));
        nested.name = "Nested plate";
        place(nested,lx+w/2,ty+h/2);
        candidate(scene,nested,"nest",lx,ty,w,h);
        var fill = solid(c,"Matte fill",[0.22,0.84,0.57],w+96*factor,h+96*factor,rx+w/2,ty+h/2);
        var matte = solid(c,"Alpha matte source",[1,1,1],w,h,rx+w/2,ty+h/2);
        if (typeof fill.setTrackMatte === "function") fill.setTrackMatte(matte,TrackMatteType.ALPHA);
        else fill.trackMatteType = TrackMatteType.ALPHA;
        matte.enabled = false;
        if (!fill.hasTrackMatte) fail("AE did not assign the requested alpha track matte.");
        candidate(scene,fill,"matte",rx,ty,w,h);
        var multiply = solid(c,"Multiply swatch",[0.35,0.62,0.22],w,h,lx+w/2,by+h/2);
        multiply.blendingMode = BlendingMode.MULTIPLY;
        opacity(multiply,88);
        candidate(scene,multiply,"multiply",lx,by,w,h);
        var screen = solid(c,"Screen swatch",[0.48,0.24,0.74],w,h,rx+w/2,by+h/2);
        screen.blendingMode = BlendingMode.SCREEN;
        opacity(screen,82);
        candidate(scene,screen,"screen",rx,by,w,h);
        scene.info.probes.background = {x:944*factor,y:522*factor,winner:null};
        // Within the fill's oversized source, outside the alpha matte.
        scene.info.probes.matteOutside = {x:rx-24*factor,y:ty+h/2,winner:null};
        indices(scene);
        return scene;
    }
    function smallCase(key) {
        var par = key === "par" ? 1.5 : 1;
        var c = comp(key === "par" ? "PixelTrace PAR" : "PixelTrace Proxy",320,180,par);
        var scene = makeCase(key,c);
        solid(c,"Background",[0.11,0.21,0.34],320,180,160,90);
        var nested = c.layers.add(nestedPlate(key,96,48,par));
        nested.name = "Nested patch"; place(nested,96,72);
        candidate(scene,nested,"nest",48,48,96,48);
        scene.info.probes.background = {x:233,y:144,winner:null};
        if (key === "proxy") {
            c.setProxyWithSolid([0.08,0.7,0.55],"Fixture proxy",320,180,1);
            if (!c.useProxy) fail("AE did not enable the fixture's solid proxy.");
        }
        return scene;
    }
    function thirdPartyInventory() {
        var effects=app.effects, i, fx;
        for (i=0;i<effects.length;i++) {
            fx=effects[i];
            if (fx.matchName === "S_Invert" || fx.displayName === "S_Invert")
                return {installed:true,matchName:fx.matchName,displayName:fx.displayName,category:String(fx.category),
                    version:String(fx.version),reason:"Installed effect enumerated; license and pixels require a render."};
        }
        return {installed:false,matchName:null,displayName:null,reason:"S_Invert was not enumerated by this AE host."};
    }
    function sapphire() {
        var inv = state.thirdParty;
        if (!inv.installed) fail(inv.reason);
        var c = comp("PixelTrace Sapphire invert",320,180,1), x=20,y=20,w=112,h=80;
        var scene = makeCase("sapphire",c);
        solid(c,"Red control",[1,0,0],w,h,x+w/2,y+h/2);
        var layer=solid(c,"Sapphire invert",[1,1,1],w,h,x+w/2,y+h/2);
        layer.adjustmentLayer=true;
        var effects=layer.property("ADBE Effect Parade");
        if (!effects.canAddProperty(inv.matchName)) fail("AE cannot add the installed effect " + inv.matchName);
        var fx=effects.addProperty(inv.matchName);
        if (!fx || fx.matchName !== inv.matchName) fail("AE applied an unexpected effect.");
        candidate(scene,layer,"sapphire",x,y,w,h);
        scene.info.probes.background = {x:253,y:145,winner:null};
        return scene;
    }
    function setup() {
        if (state) fail("Fixture setup is already active.");
        var active = app.project.activeItem;
        state = {cases:{},items:[],before:{},autoFolders:{},saved:null,previous:active instanceof CompItem ? active:null,
            selection:active instanceof CompItem ? active.selectedLayers : [],thirdParty:null};
        var i;
        for (i=1;i<=app.project.numItems;i++) state.before[app.project.item(i).id]=true;
        try {
            state.folder = own(app.project.items.addFolder("PixelTrace scale fixtures"));
            state.thirdParty=thirdPartyInventory();
            var cases = {hd:mainCase("hd",1).info,uhd:mainCase("uhd",2).info,
                par:smallCase("par").info,proxy:smallCase("proxy").info};
            return {cases:cases,thirdParty:state.thirdParty};
        } catch (e) {
            var recovery=cleanup();
            fail(String(e) + (recovery.warnings.length ? " / " + recovery.warnings.join(" / ") : ""));
        }
    }
    function select(key) {
        if (!state) fail("Call setup first.");
        if (key === "sapphire" && !state.cases.sapphire) sapphire();
        if (!state.cases.hasOwnProperty(key)) fail("Unknown fixture comp.");
        var scene=state.cases[key], c=scene.comp, i;
        if (!scene.refs.length) fail("No usable fixture candidates.");
        c.openInViewer();
        c.time=0.48;
        for (i=1;i<=c.numLayers;i++) c.layer(i).selected=false;
        for (i=0;i<scene.refs.length;i++) scene.refs[i].selected=true;
        indices(scene);
        return scene.info;
    }
    function snapshot() {
        var c=app.project.activeItem, rows=[], i, l, matte;
        if (!(c instanceof CompItem)) fail("No active fixture composition.");
        for (i=1;i<=c.numLayers;i++) {
            l=c.layer(i);
            matte=l.hasTrackMatte ? (l.trackMatteLayer || (i>1 ? c.layer(i-1) : null)) : null;
            rows.push({id:l.id,index:i,name:l.name,enabled:l.enabled,selected:l.selected,locked:l.locked,solo:l.solo,
                blendingMode:String(l.blendingMode),trackMatteId:matte ? matte.id : null,
                sourceId:l.source ? l.source.id : null,adjustmentLayer:!!l.adjustmentLayer});
        }
        return {compId:c.id,name:c.name,time:c.time,useProxy:c.useProxy,queueCount:app.project.renderQueue.numItems,layers:rows};
    }
    // Save As only to a fresh file in the test run. Cleanup returns the fixture
    // launcher to its original, untouched scratch AEP even after this export.
    function saveFixture() {
        if (!state || state.saved) fail("A scale fixture may be exported once after setup.");
        var output=new File(dir.fullName + "/PixelTrace-scale.aep");
        if (output.exists) fail("Refusing to overwrite a saved fixture.");
        app.project.save(output);
        if (!app.project.file || app.project.file.fsName !== output.fsName) fail("Fixture Save As failed.");
        state.saved=output;
        return {path:output.fsName};
    }
    function cleanup() {
        var warnings=[], q=app.project.renderQueue, i,j,item,used,remaining=0;
        if (!state) return {warnings:warnings,remainingItems:0,queueCount:q.numItems};
        var progress=true;
        while (progress) {
            progress=false;
            for (i=state.items.length-1;i>=0;i--) {
                item=state.items[i];
                if (!item || !isValid(item)) continue;
                try {
                    used = item instanceof FolderItem ? item.numItems>0 : item.usedIn.length>0;
                    for (j=1;!used && j<=q.numItems;j++) used=q.item(j).comp.id === item.id;
                    if (!used) { item.remove(); state.items[i]=null; progress=true; }
                } catch(e) { warnings.push(String(e)); }
            }
        }
        for(i=0;i<state.items.length;i++) if (state.items[i] && isValid(state.items[i])) remaining++;
        if (remaining) warnings.push("Fixture dependencies still reference " + remaining + " owned project items.");
        if (!remaining) {
            if (state.saved) {
                app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
                app.open(fixtureFile);
            } else if (state.previous && isValid(state.previous)) {
                state.previous.openInViewer();
                for (i=1;i<=state.previous.numLayers;i++) state.previous.layer(i).selected=false;
                for (i=0;i<state.selection.length;i++) if (isValid(state.selection[i])) state.selection[i].selected=true;
            }
            state=null;
        }
        return {warnings:warnings,remainingItems:remaining,queueCount:app.project.renderQueue.numItems};
    }
    var api={install:function(){return {installed:true};},setup:setup,select:select,snapshot:snapshot,saveFixture:saveFixture,cleanup:cleanup};
    $.global.PixelTraceScale={call:function(method,args) {
        try {
            guard();
            if (!api.hasOwnProperty(method)) fail("Unknown fixture operation.");
            return json({ok:true,value:api[method].apply(null,args || [])});
        } catch (e) { return json({ok:false,error:String(e),line:e.line}); }
    }};
    return $.global.PixelTraceScale.call("install",[]);
})();
