import UIKit
import WebKit
import Testing
@testable import StreetSweep

// Runs the real shell and WebKit inside the app, on pages made here instead of the live site.
@MainActor
@Suite(.serialized)
final class ShellWebViewTests {
    private let shell = ShellViewController(baseURL: Bundle.main.baseURL)
    private let window: UIWindow

    init() async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        // The app's own window loads the live site, whose location prompt would block sign-in here.
        scene.windows.forEach { $0.rootViewController = nil }
        window = UIWindow(windowScene: scene)
        window.rootViewController = shell
        window.makeKeyAndVisible()
        shell.webView.stopLoading()
        shell.webView.loadHTMLString("<title>test page</title>", baseURL: Bundle.main.baseURL)
        try await waitUntil { self.shell.webView.title == "test page" && !self.shell.webView.isLoading }
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(100)) }
        try #require(condition())
    }

    @Test func `identifies itself to the server as the iOS app (#375)`() async throws {
        let userAgent = try await shell.webView.evaluateJavaScript("navigator.userAgent") as? String
        #expect(userAgent?.contains(" StreetSweepIOS/\(Bundle.main.version)") == true)
        #expect(Bundle.main.version.wholeMatch(of: /\d+\.\d+\.\d+/) != nil)
    }

    @Test func `can run the service worker that offline use depends on (#351)`() async throws {
        #expect(try await shell.webView.evaluateJavaScript("'serviceWorker' in navigator") as? Bool == true)
    }

    // The web app revokes the blob URL right after clicking it (app/page.tsx).
    private func exportFile() async throws {
        _ = try await shell.webView.evaluateJavaScript("""
            const url = URL.createObjectURL(new Blob(['route'], { type: 'application/gpx+xml' }));
            const a = document.createElement('a');
            a.href = url; a.download = 'my_route.gpx';
            document.body.appendChild(a); a.click(); a.remove();
            URL.revokeObjectURL(url); true
            """)
        try await waitUntil { self.shell.presentedViewController is UIActivityViewController }
    }

    @Test func `shares a file the page generates`() async throws {
        defer { shell.dismiss(animated: false) }
        try await exportFile()
        let file = ExportFiles().directory.appending(path: "my_route.gpx")
        #expect(try String(contentsOf: file, encoding: .utf8) == "route")
    }

    @Test func `imports the route file picked in the file browser`() async throws {
        defer { shell.dismiss(animated: false) }
        _ = try await shell.webView.evaluateJavaScript("""
            window.__picked = null;
            const input = document.createElement('input');
            input.type = 'file'; input.accept = '.gpx,.tcx,.fit';
            input.onchange = async () => { window.__picked = input.files[0].name + ':' + await input.files[0].text(); };
            document.body.appendChild(input); input.click(); true
            """)
        try await waitUntil { self.shell.presentedViewController is UIDocumentPickerViewController }
        let picker = try #require(shell.presentedViewController as? UIDocumentPickerViewController)
        let file = try ExportFiles().destination(for: "picked.gpx")
        try "route".write(to: file, atomically: true, encoding: .utf8)
        shell.documentPicker(picker, didPickDocumentsAt: [file])
        var picked: String?
        for _ in 0..<50 where picked == nil {
            try await Task.sleep(for: .milliseconds(100))
            picked = try await shell.webView.evaluateJavaScript("window.__picked") as? String
        }
        #expect(picked == "picked.gpx:route")
    }

    @Test func `opens Strava sign-in outside the WebView`() async throws {
        _ = try await shell.webView.evaluateJavaScript("location.href = 'https://www.strava.com/api/v3/oauth/authorize?client_id=1'; true")
        try await waitUntil { self.shell.authSession != nil }
        // A session iOS refuses to show is gone again right away.
        try await Task.sleep(for: .seconds(1))
        #expect(shell.authSession != nil)
        #expect(shell.webView.url?.host() == Bundle.main.baseURL.host())
        shell.authSession?.cancel()
    }

    @Test(arguments: [false, true])
    func `shows the page's alerts, even while the share sheet is closing`(sheetClosing: Bool) async throws {
        defer {
            shell.dismissPendingDialog()
            shell.dismiss(animated: false)
        }
        if sheetClosing {
            try await exportFile()
            try await waitUntil { self.shell.presentedViewController?.isBeingPresented == false }
            shell.dismiss(animated: true)
        }
        // Late enough for this call to return before the alert pauses the page.
        _ = try await shell.webView.evaluateJavaScript("setTimeout(() => alert('Route uploaded'), 50); true")
        try await waitUntil { (self.shell.presentedViewController as? UIAlertController)?.message == "Route uploaded" }
        shell.dismissPendingDialog()
        try await waitUntil { self.shell.presentedViewController == nil }
    }

    @Test func `answers confirm dialogs with the user's choice`() async throws {
        defer { shell.dismissPendingDialog(confirm: false) }
        _ = try await shell.webView.evaluateJavaScript("window.__confirmed = null; setTimeout(() => { window.__confirmed = confirm('Delete route?'); }, 50); true")
        try await waitUntil { (self.shell.presentedViewController as? UIAlertController)?.message == "Delete route?" }
        shell.dismissPendingDialog(confirm: false)
        try await waitUntil { self.shell.presentedViewController == nil }
        #expect(try await shell.webView.evaluateJavaScript("window.__confirmed") as? Bool == false)
    }

    @Test func `offers Retry when the site can't be reached`() async throws {
        shell.webView(shell.webView, didFailProvisionalNavigation: nil, withError: URLError(.notConnectedToInternet))
        let error = try #require(shell.contentUnavailableConfiguration as? UIContentUnavailableConfiguration)
        #expect(error.button.title == "Retry")
    }
}
