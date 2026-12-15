// Injected by the Android app at document start (MainActivity). WebView can't
// download blob:/data: URLs itself, so anchor downloads the web app creates
// (FIT/GPX export) are captured here and handed to the native side.
(function () {
    if (window.__streetSweepAndroid) return;
    window.__streetSweepAndroid = true;
    var bridge = window.StreetSweepAndroid;
    if (!bridge) return;

    // The web app revokes object URLs right after clicking them, before an async
    // read could finish, so keep the Blob itself and delay the real revoke.
    var blobs = new Map();
    var create = URL.createObjectURL.bind(URL);
    var revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
        var url = create(obj);
        if (obj instanceof Blob) blobs.set(url, obj);
        return url;
    };
    URL.revokeObjectURL = function (url) {
        setTimeout(function () { blobs.delete(url); revoke(url); }, 60000);
    };

    function send(blob, name) {
        var reader = new FileReader();
        reader.onload = function () {
            var result = String(reader.result);
            bridge.postMessage(JSON.stringify({
                type: 'download',
                name: name,
                mime: blob.type || 'application/octet-stream',
                data: result.slice(result.indexOf(',') + 1),
            }));
        };
        reader.readAsDataURL(blob);
    }

    document.addEventListener('click', function (event) {
        var anchor = event.target instanceof Element ? event.target.closest('a[download]') : null;
        if (!anchor) return;
        var href = anchor.href;
        var name = anchor.getAttribute('download') || 'download';
        if (blobs.has(href)) {
            event.preventDefault();
            send(blobs.get(href), name);
        } else if (href.indexOf('blob:') === 0 || href.indexOf('data:') === 0) {
            event.preventDefault();
            fetch(href).then(function (r) { return r.blob(); }).then(function (b) { send(b, name); });
        }
    }, true);
})();
