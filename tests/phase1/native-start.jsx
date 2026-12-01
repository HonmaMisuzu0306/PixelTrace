// Native cold-open runs before the first CEP renderer. Save only to a fresh private path.
(function () {
    var root=Folder($.getenv("PIXELTRACE_CEP_ACCEPTANCE")), marker=File(root.fullName+"/launch.marker");
    var fixture=File(root.fullName+"/fixture.aep");
    function write(name,value) {
        var f=File(root.fullName+"/"+name); f.encoding="UTF-8";
        if(!f.open("w")) throw Error("Output unavailable");
        try {f.write(value);} finally {f.close();}
    }
    function queueSnapshot() {
        var rows=[],q=app.project.renderQueue;
        for(var i=1;i<=q.numItems;i++) {
            var item=q.item(i),outputs=[];
            for(var j=1;j<=item.numOutputModules;j++){
                var dest=item.outputModule(j).file;
                outputs.push(dest?dest.fsName:null);
            }
            rows.push([item.comp.id,item.comp.name,String(item.status),item.render,item.timeSpanStart,item.timeSpanDuration,outputs]);
        }
        return rows.toSource();
    }
    if(!root.exists || !marker.exists || !/^__PIXELTRACE_TMP__phase1-/.test(root.name)) return;
    app.beginSuppressDialogs();
    try {
        if(fixture.exists || (app.project && (app.project.file || app.project.numItems))) throw Error("Expected a fresh native QA session");
        var copies=Folder(root.fullName+"/mad-copies/0").getFiles("*.aep");
        if(copies.length!==1) throw Error("Expected one staged AEP");
        write("native-open",String(new Date().getTime()));
        var loaded=app.open(copies[0]);
        if(!loaded || !loaded.numItems || (loaded.file && loaded.file.fsName!==copies[0].fsName)) throw Error("Native project identity mismatch");
        var before=queueSnapshot(),q=loaded.renderQueue,stopped=[];
        // AE locks the render switch of stopped history. Only prepare the in-memory
        // working derivative; the collected AEP is reopened below to verify its queue.
        for(var i=q.numItems;i>=1;i--){
            var status=q.item(i).status;
            if(!q.rendering && (status===RQItemStatus.ERR_STOPPED || status===RQItemStatus.USER_STOPPED)){
                stopped.push({comp:q.item(i).comp.name,status:String(status),
                    reason:status===RQItemStatus.ERR_STOPPED?"ERR_STOPPED":"USER_STOPPED"});
                q.item(i).remove();
            }
        }
        loaded.save(fixture);
        if(!app.project.file || app.project.file.fsName!==fixture.fsName) throw Error("Native private save failed");
        write("native-queue-before.txt",before);
        write("native-queue-derivative.txt",queueSnapshot());
        if(stopped.length) {
            loaded.close(CloseOptions.DO_NOT_SAVE_CHANGES);
            loaded=app.open(copies[0]);
            if(!loaded || queueSnapshot()!==before) throw Error("Reopened collection queue differs from its native snapshot");
            write("native-queue-reopened.txt",queueSnapshot());
            loaded.close(CloseOptions.DO_NOT_SAVE_CHANGES);
        }
        write("native-stopped-count",String(stopped.length));
        write("native-stopped-history.txt",stopped.toSource());
        write("native-ready",String(new Date().getTime()));
    } catch(e) { write("host-error",String(e)+" line "+e.line); }
    finally {app.endSuppressDialogs(false);}
})();
