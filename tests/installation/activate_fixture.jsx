// Cold launch only in the private activation test. The source AEP is never opened.
(function () {
    var folder = Folder($.getenv("PIXELTRACE_SETUP_CHECK_DIR"));
    var fixture = File(folder.fullName + "/fixture.aep");
    if (!/^cold-[a-zA-Z0-9_-]+$/.test(folder.name) || !fixture.exists ||
            !File(folder.fullName + "/activate.marker").exists) return;
    var status = File(folder.fullName + "/activate-result.txt");
    function write(value) {
        status.encoding = "UTF-8";
        if (!status.open("w")) throw Error("Cannot record fixture activation");
        try { status.write(value); } finally { status.close(); }
    }
    try {
        var p = app.project;
        if (!p || !p.file || p.file.fsName != fixture.fsName) throw Error("Wrong private project");
        for (var i = 1; i <= p.numItems; i++) {
            var item = p.item(i);
            if (item instanceof CompItem && item.name == "PixelTrace verification" && item.numLayers == 5) {
                item.openInViewer();
                if (!p.activeItem || p.activeItem.id != item.id) throw Error("Composition is not active");
                write("active: " + item.name);
                return;
            }
        }
        throw Error("The expected five-layer validation composition was not found");
    } catch (err) { write("error: " + String(err)); }
})();
