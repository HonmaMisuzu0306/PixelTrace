// Only the runner's disposable fixture.aep may receive these two shape layers.
(function () {
    var dir = new Folder($.getenv("PIXELTRACE_CEP_ACCEPTANCE"));
    var marker = new File(dir.fullName + "/launch.marker"), scratch = new File(dir.fullName + "/fixture.aep");
    var comp = null, previous = null, initialItems = 0, initialQueue = 0;
    function guard() {
        if (!marker.exists || !app.project.file || app.project.file.fsName !== scratch.fsName)
            throw Error("Communication fixture identity changed");
    }
    function add(name, x, color) {
        var layer = comp.layers.addShape();
        layer.name = name;
        layer.property("ADBE Transform Group").property("ADBE Anchor Point").setValue([0,0]);
        layer.property("ADBE Transform Group").property("ADBE Position").setValue([x,16]);
        var root = layer.property("ADBE Root Vectors Group");
        root.addProperty("ADBE Vector Shape - Rect").property("ADBE Vector Rect Size").setValue([12,12]);
        root.addProperty("ADBE Vector Graphic - Fill").property("ADBE Vector Fill Color").setValue(color);
    }
    function setup() {
        if (comp) throw Error("Fixture already exists");
        initialItems = app.project.numItems;
        initialQueue = app.project.renderQueue.numItems;
        previous = app.project.activeItem;
        comp = app.project.items.addComp("PixelTrace communication",64,32,1,1,25);
        add("Left",16,[1,0,0,1]);
        add("Right",48,[0,1,0,1]);
        comp.openInViewer();
        comp.layer(1).selected = true;
        comp.layer(2).selected = true;
    }
    function cleanup() {
        if (comp && isValid(comp)) {
            if (comp.usedIn.length) throw Error("Communication composition acquired a dependency");
            for (var i=1;i<=app.project.renderQueue.numItems;i++)
                if (app.project.renderQueue.item(i).comp.id === comp.id) throw Error("Communication composition is queued");
            comp.remove();
            comp = null;
        }
        if (previous && isValid(previous) && previous instanceof CompItem) previous.openInViewer();
        if (app.project.numItems !== initialItems || app.project.renderQueue.numItems !== initialQueue)
            throw Error("Item or queue count changed");
    }
    $.global.PixelTraceCommunication = {call:function(method) {
        try {
            guard();
            if (method === "setup") setup();
            else if (method === "cleanup") cleanup();
            else throw Error("Unknown fixture request");
            return '{"ok":true,"value":true}';
        } catch (e) {
            return '{"ok":false,"error":"' + String(e).replace(/\\/g,"\\\\").replace(/"/g,'\\"').replace(/[\r\n]/g," ") + '"}';
        }
    }};
})();
