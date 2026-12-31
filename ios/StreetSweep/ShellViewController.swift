import AuthenticationServices
import UIKit
import UniformTypeIdentifiers
import WebKit

final class ShellViewController: UIViewController {
    let webView: WKWebView
    private let baseURL: URL
    private let policy: NavigationPolicy
    private let exports = ExportFiles()
    private let progressBar = UIProgressView(progressViewStyle: .bar)
    private var progressObservation: NSKeyValueObservation?
    private(set) var authSession: ASWebAuthenticationSession?
    private var downloads: [WKDownload: URL] = [:]
    private var reloads = ReloadLimiter(maxReloads: 2, window: 60)
    private var pendingDialog: (alert: UIAlertController, answer: (Bool) -> Void)?
    private var pendingImport: CheckedContinuation<[URL]?, Never>?

    init(baseURL: URL) {
        self.baseURL = baseURL
        policy = NavigationPolicy(base: baseURL)
        let configuration = WKWebViewConfiguration()
        // The server only completes sign-in for this marker (lib/mobileAuth.ts).
        configuration.applicationNameForUserAgent = "StreetSweepIOS/\(Bundle.main.version)"
        // Service workers, which offline use depends on, only run in this mode. The sites
        // it covers are listed in WKAppBoundDomains (scripts/stamp-info-plist.sh).
        configuration.limitsNavigationsToAppBoundDomains = true
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        configureWebView()
        layOut()
        load(baseURL)
    }

    private func configureWebView() {
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        webView.isInspectable = true
        #endif
        progressObservation = webView.observe(\.estimatedProgress) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.updateProgress() }
        }
    }

    // The web UI isn't built around safe-area insets, so keep it clear of the notch and home indicator.
    private func layOut() {
        let safeArea = view.safeAreaLayoutGuide
        for subview in [webView, progressBar] {
            subview.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(subview)
            NSLayoutConstraint.activate([
                subview.topAnchor.constraint(equalTo: safeArea.topAnchor),
                subview.leadingAnchor.constraint(equalTo: safeArea.leadingAnchor),
                subview.trailingAnchor.constraint(equalTo: safeArea.trailingAnchor),
            ])
        }
        webView.bottomAnchor.constraint(equalTo: safeArea.bottomAnchor).isActive = true
    }

    private func updateProgress() {
        progressBar.progress = Float(webView.estimatedProgress)
        progressBar.isHidden = webView.estimatedProgress >= 1
    }

    private func load(_ url: URL) {
        webView.load(URLRequest(url: url))
    }

    // MARK: Strava sign-in

    private func startStravaSignIn() {
        guard view.window != nil else { return }
        authSession?.cancel()
        let verifier = MobileAuth.newVerifier()
        let session = ASWebAuthenticationSession(
            url: MobileAuth.signInURL(base: baseURL, verifier: verifier),
            callback: .customScheme(MobileAuth.callbackScheme)
        ) { @Sendable [weak self] callback, error in
            Task { @MainActor in self?.finishStravaSignIn(callback: callback, error: error, verifier: verifier) }
        }
        session.presentationContextProvider = self
        authSession = session
        session.start()
    }

    private func finishStravaSignIn(callback: URL?, error: Error?, verifier: String) {
        authSession = nil
        if let code = callback.flatMap(MobileAuth.code(fromCallback:)) {
            webView.load(MobileAuth.exchangeRequest(base: baseURL, code: code, verifier: verifier))
        } else if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
            showSignInFailed()
        }
    }

    private func showSignInFailed() {
        showMessage("Strava sign-in didn’t complete. Please try again.")
    }

    // MARK: Messages

    private func showError(title: String, body: String) {
        var content = UIContentUnavailableConfiguration.empty()
        content.text = title
        content.secondaryText = body
        content.button = .borderedProminent()
        content.button.title = "Retry"
        content.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.retry() }
        content.background.backgroundColor = .systemBackground
        contentUnavailableConfiguration = content
    }

    private func retry() {
        contentUnavailableConfiguration = nil
        if webView.url == nil { load(baseURL) } else { webView.reload() }
    }

    private func showMessage(_ message: String) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        presentOnTop(alert)
    }

    private func presentOnTop(_ controller: UIViewController, attemptsLeft: Int = 5, onDrop: (() -> Void)? = nil) {
        guard view.window != nil else {
            onDrop?()
            return
        }
        var top: UIViewController = self
        while let presented = top.presentedViewController {
            // UIKit drops anything presented while another sheet is still transitioning.
            if presented.isBeingDismissed || presented.isBeingPresented {
                guard attemptsLeft > 0 else {
                    onDrop?()
                    return
                }
                if let transition = presented.transitionCoordinator {
                    transition.animate(alongsideTransition: nil) { [weak self] _ in
                        guard let self else {
                            onDrop?()
                            return
                        }
                        self.presentOnTop(controller, attemptsLeft: attemptsLeft - 1, onDrop: onDrop)
                    }
                } else {
                    DispatchQueue.main.async { [weak self] in
                        guard let self else {
                            onDrop?()
                            return
                        }
                        self.presentOnTop(controller, attemptsLeft: attemptsLeft - 1, onDrop: onDrop)
                    }
                }
                return
            }
            top = presented
        }
        top.present(controller, animated: true)
    }

    func dismissPendingDialog(confirm: Bool = true) {
        guard let dialog = pendingDialog else { return }
        dialog.alert.dismiss(animated: false)
        dialog.answer(confirm)
    }
}

extension ShellViewController: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }
}

extension ShellViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        // No target frame means a new window, which opens in this one instead.
        guard let url = action.request.url, action.targetFrame?.isMainFrame ?? true else { return .allow }
        switch policy.decide(url) {
        case .stravaSignIn:
            startStravaSignIn()
            return .cancel
        case .external:
            await UIApplication.shared.open(url)
            return .cancel
        case .load:
            if action.shouldPerformDownload { return .download }
            guard action.targetFrame == nil else { return .allow }
            webView.load(action.request)
            return .cancel
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let isAttachment = disposition?.lowercased().hasPrefix("attachment") ?? false
        return navigationResponse.canShowMIMEType && !isAttachment ? .allow : .download
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        contentUnavailableConfiguration = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url, policy.isSameSite(url),
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              query.contains(where: { $0.name == "mobileAuthError" }) else { return }
        showSignInFailed()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // Navigations this shell cancels or turns into downloads aren't connection problems.
        guard (error as NSError).domain == NSURLErrorDomain, (error as NSError).code != NSURLErrorCancelled else { return }
        showError(title: "Can’t reach StreetSweep", body: "Check your connection and try again.")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if reloads.allow(now: ProcessInfo.processInfo.systemUptime) {
            retry()
        } else {
            showError(title: "StreetSweep stopped responding", body: "The page kept crashing, so it wasn’t reloaded again.")
        }
    }
}

extension ShellViewController: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let file = try? exports.destination(for: suggestedFilename)
        downloads[download] = file
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: download) else { return }
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        // iPad shows the share sheet as a popover, which needs an anchor.
        share.popoverPresentationController?.sourceView = view
        share.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
        share.popoverPresentationController?.permittedArrowDirections = []
        presentOnTop(share)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let name = downloads.removeValue(forKey: download)?.lastPathComponent ?? "the file"
        showMessage("Couldn’t save \(name).")
    }
}

// WebKit drops alert() and answers confirm() with false unless the app shows them.
extension ShellViewController: WKUIDelegate {
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await ask(message, canCancel: false)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await ask(message, canCancel: true)
    }

    private func ask(_ message: String, canCancel: Bool) async -> Bool {
        guard view.window != nil else { return false }
        return await withCheckedContinuation { continuation in
            var answered = false
            let finish: (Bool) -> Void = { [weak self] result in
                guard !answered else { return }
                answered = true
                self?.pendingDialog = nil
                continuation.resume(returning: result)
            }
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            if canCancel {
                alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in finish(false) })
            }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in finish(true) })
            pendingDialog = (alert, finish)
            presentOnTop(alert, onDrop: { finish(false) })
        }
    }

    // WebKit's own menu also offers photos and the camera, since it doesn't know route files.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let types = ["gpx", "tcx", "fit"].compactMap { UTType(filenameExtension: $0) }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
        picker.delegate = self
        finishImport(with: nil)
        return await withCheckedContinuation { continuation in
            pendingImport = continuation
            presentOnTop(picker, onDrop: { [weak self] in self?.finishImport(with: nil) })
        }
    }

    private func finishImport(with files: [URL]?) {
        pendingImport?.resume(returning: files)
        pendingImport = nil
    }

    // iOS asks for the app's own location permission; this skips a second prompt for the site.
    @available(iOS 27.0, macCatalyst 27.0, *)
    func webView(_ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        let sameSite = policy.isSameOrigin(scheme: origin.protocol, host: origin.host, port: origin.port)
        decisionHandler(sameSite && frame.isMainFrame ? .grant : .deny)
    }
}

extension ShellViewController: UIDocumentPickerDelegate {
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finishImport(with: urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishImport(with: nil)
    }
}
