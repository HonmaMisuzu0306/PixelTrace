// Loaded only by the private CEP harness, after it opens its disposable AEP.
(function () {
    function json(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "string") return '"' + v.replace(/["\\\x00-\x1f\u2028\u2029]/g, function(c) {
            return c === '"' || c === "\\" ? "\\" + c : "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
        if (typeof v !== "object") return String(v);
        var k, parts=[];
        if (v instanceof Array) {
            for (k=0;k<v.length;k++) parts.push(json(v[k]));
            return "[" + parts.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) parts.push(json(k) + ":" + json(v[k]));
        return "{" + parts.join(",") + "}";
    }
    function fail(reason) { throw Error(reason); }
    var dirName=$.getenv("PIXELTRACE_CEP_ACCEPTANCE");
    if (!dirName) return "Private acceptance session is required";
    var dir=new Folder(dirName), privateFile=new File(dir.fullName + "/fixture.aep");
    var exportFile=new File(dir.fullName + "/PixelTrace-4K-50.aep");
    var marker=new File(dir.fullName + "/launch.marker");
    function readMarker() {
        if (!marker.exists || !marker.open("r")) fail("No private acceptance marker.");
        try { return marker.read(); } finally { marker.close(); }
    }
    var token=readMarker(), state=null;
    if (!token || !app.project.file || app.project.file.fsName!==privateFile.fsName) return "Unexpected project identity";
    if ($.global.PixelTraceStress) return $.global.PixelTraceStress.call("install",[]);
    function guard() {
        if (!app.project.file || readMarker()!==token ||
            (app.project.file.fsName!==privateFile.fsName && !(state && state.exported && app.project.file.fsName===exportFile.fsName))) {
            fail("Private fixture identity changed.");
        }
    }
    function own(item) { state.owned.push(item); return item; }
    function solid(name,color,width,height,cx,cy) {
        var l=state.comp.layers.addSolid(color,name,width,height,1,2);
        var source=own(l.source), parent=source.parentFolder;
        if (parent.id!==app.project.rootFolder.id && parent.id!==state.folder.id && !state.original[parent.id] && !state.auto[parent.id]) {
            own(parent);
            state.auto[parent.id]=true;
        }
        source.parentFolder=state.folder;
        l.property("ADBE Transform Group").property("ADBE Position").setValue([cx,cy]);
        return l;
    }
    function projectIds() {
        var ids=[];
        for (var i=1;i<=app.project.numItems;i++) ids.push(app.project.item(i).id);
        return ids.sort(function(a,b){ return a-b; }).join(",");
    }
    function setup() {
        if (state || !app.project.file || app.project.file.fsName!==privateFile.fsName || exportFile.exists) {
            fail("Unexpected existing stress fixture or export.");
        }
        if (app.project.renderQueue.numItems!==0) fail("A clean private queue is required.");
        var active=app.project.activeItem, i;
        state={owned:[],original:{},auto:{},layers:[],exported:false,originalIds:projectIds(),
            previous:(active instanceof CompItem ? active:null),selection:(active instanceof CompItem ? active.selectedLayers : [])};
        for (i=1;i<=app.project.numItems;i++) state.original[app.project.item(i).id]=true;
        try {
            state.folder=own(app.project.items.addFolder("PixelTrace Phase 1 - 4K"));
            var comp=own(app.project.items.addComp("PixelTrace 4K - 50 candidates",3840,2160,1,2,25));
            state.comp=comp;
            comp.parentFolder=state.folder;
            comp.time=0.48;
            var bg=solid("Fixed dark ramp",[0.10,0.13,0.17],3840,2160,1920,1080);
            var ramp=bg.property("ADBE Effect Parade").addProperty("ADBE Ramp");
            ramp.property(1).setValue([0,0]);
            ramp.property(2).setValue([0.05,0.09,0.15,1]);
            ramp.property(3).setValue([3840,2160]);
            ramp.property(4).setValue([0.23,0.20,0.19,1]);
            var palette=[[0.90,0.40,0.21],[0.27,0.88,0.62],[0.40,0.58,0.99],[0.93,0.71,0.27],[0.84,0.36,0.74]];
            for (i=49;i>=0;i--) {
                var w=192+(i%4)*32, h=128+(i%3)*24;
                var x=(i%10)*384+48,y=Math.floor(i/10)*432+76;
                var name="Patch " + ("0"+(i+1)).slice(-2);
                var l=solid(name,palette[i%palette.length],w,h,x+w/2,y+h/2);
                l.property("ADBE Transform Group").property("ADBE Opacity").setValue(72+(i%5)*7);
                state.layers[i]={id:l.id,name:name,x:x,y:y,width:w,height:h,occluded:i===8,ref:l};
            }
            var covered=state.layers[8];
            solid("Fixed cover over Patch 09",[0.53,0.65,0.79],covered.width,covered.height,
                covered.x+covered.width/2,covered.y+covered.height/2);
            return {compId:comp.id,name:comp.name,width:comp.width,height:comp.height,
                totalLayerCount:comp.numLayers,candidates:state.layers.length,frame:12,time:comp.time};
        } catch (e) {
            var recovery=cleanup();
            fail(String(e)+(recovery.warnings.length ? " / "+recovery.warnings.join(" / ") : ""));
        }
    }
    function select(count) {
        if (!state || (count!==10 && count!==30 && count!==50)) fail("Unexpected stress size.");
        var comp=state.comp,i,meta,records=[];
        comp.openInViewer();
        comp.time=0.48;
        for (i=1;i<=comp.numLayers;i++) comp.layer(i).selected=false;
        for (i=0;i<count;i++) {
            meta=state.layers[i]; meta.ref.selected=true;
            records.push({id:meta.id,name:meta.name,index:meta.ref.index,x:meta.x,y:meta.y,width:meta.width,
                height:meta.height,occluded:meta.occluded});
        }
        return {compId:comp.id,width:comp.width,height:comp.height,time:comp.time,layers:records};
    }
    function snapshot() {
        var c=state.comp,i,l,rows=[];
        if (!c || !isValid(c) || !app.project.activeItem || app.project.activeItem.id!==c.id) fail("Stress composition is not active.");
        for(i=1;i<=c.numLayers;i++) {
            l=c.layer(i);
            rows.push({id:l.id,index:i,source:l.source.id,enabled:l.enabled,solo:l.solo,locked:l.locked,selected:l.selected,
                opacity:l.property("ADBE Transform Group").property("ADBE Opacity").value});
        }
        return {compId:c.id,time:c.time,queueCount:app.project.renderQueue.numItems,items:projectIds(),layers:rows};
    }
    function saveFixture() {
        if (!state || state.exported || exportFile.exists || app.project.renderQueue.numItems!==0) fail("Unsafe fixture export.");
        app.project.save(exportFile);
        if (!app.project.file || app.project.file.fsName!==exportFile.fsName) fail("Stress test project export failed.");
        state.exported=true;
        return {name:exportFile.name,byteLength:exportFile.length};
    }
    function cleanup() {
        if (!state) return {remaining:0,warnings:[],queueCount:app.project.renderQueue.numItems,originalItemsUnchanged:true};
        var originalIds=state.originalIds, q=app.project.renderQueue, warnings=[], remaining=0;
        if (state.exported) {
            if (app.project.file.fsName!==exportFile.fsName) fail("Export project is no longer active.");
            app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
            app.open(privateFile);
        } else {
            var progress=true,i,j,item,used;
            while (progress) {
                progress=false;
                for (i=state.owned.length-1;i>=0;i--) {
                    item=state.owned[i];
                    if (!item || !isValid(item)) continue;
                    try {
                        used=item instanceof FolderItem ? item.numItems>0 : item.usedIn.length>0;
                        for (j=1;!used && j<=q.numItems;j++) used=q.item(j).comp.id===item.id;
                        if (!used) { item.remove(); state.owned[i]=null; progress=true; }
                    } catch(e) { warnings.push(String(e)); }
                }
            }
            for (i=0;i<state.owned.length;i++) if (state.owned[i] && isValid(state.owned[i])) remaining++;
            if (!remaining && state.previous && isValid(state.previous)) {
                state.previous.openInViewer();
                for (i=1;i<=state.previous.numLayers;i++) state.previous.layer(i).selected=false;
                for (i=0;i<state.selection.length;i++) if (isValid(state.selection[i])) state.selection[i].selected=true;
            }
        }
        if (!remaining) state=null;
        return {remaining:remaining,warnings:warnings,queueCount:app.project.renderQueue.numItems,
            originalItemsUnchanged:projectIds()===originalIds,returnedToPrivate:app.project.file.fsName===privateFile.fsName};
    }
    var methods={install:function(){return true;},setup:setup,select:select,snapshot:snapshot,saveFixture:saveFixture,cleanup:cleanup};
    $.global.PixelTraceStress={call:function(method,args){
        try { guard(); if (!methods.hasOwnProperty(method)) fail("Unknown stress operation.");
            return json({ok:true,value:methods[method].apply(null,args || [])});
        } catch (e) { return json({ok:false,error:String(e)+" (JSX line "+e.line+")"}); }
    }};
    return $.global.PixelTraceStress.call("install",[]);
})();
