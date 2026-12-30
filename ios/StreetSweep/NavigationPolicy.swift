import Foundation

enum NavigationAction { case load, stravaSignIn, external }

struct NavigationPolicy {
    let base: URL

    func decide(_ url: URL) -> NavigationAction {
        guard let scheme = url.scheme?.lowercased() else { return .external }
        if Self.inlineSchemes.contains(scheme) { return .load }
        guard scheme == "http" || scheme == "https", let host = url.host()?.lowercased() else { return .external }
        if isSameSite(url) { return .load }

        let path = url.path()
        // Strava (and the Google/Apple logins it offers) refuse embedded WebViews.
        if Self.isHost(host, orSubdomainOf: "strava.com"), Self.stravaAuthPaths.contains(where: path.hasPrefix) { return .stravaSignIn }
        // The route-sharing account connection keeps its OAuth state in a cookie
        // set inside the WebView, so its login has to stay in the WebView too.
        if Self.isHost(host, orSubdomainOf: "ridewithgps.com"), Self.rwgpsAuthPaths.contains(where: path.hasPrefix) { return .load }
        return .external
    }

    func isSameSite(_ url: URL) -> Bool {
        guard let scheme = url.scheme, let host = url.host() else { return false }
        return isSameOrigin(scheme: scheme, host: host, port: url.port ?? 0)
    }

    func isSameOrigin(scheme: String, host: String, port: Int) -> Bool {
        scheme.lowercased() == base.scheme?.lowercased()
            && host.lowercased() == base.host()?.lowercased()
            && Self.effectivePort(port, scheme: scheme) == Self.effectivePort(base.port ?? 0, scheme: base.scheme)
    }

    private static func effectivePort(_ port: Int, scheme: String?) -> Int {
        if port > 0 { return port }
        return scheme?.lowercased() == "https" ? 443 : 80
    }

    private static func isHost(_ host: String, orSubdomainOf domain: String) -> Bool {
        host == domain || host.hasSuffix(".\(domain)")
    }

    // NextAuth's Strava provider authorizes via /api/v3/oauth/authorize.
    private static let stravaAuthPaths = ["/oauth", "/api/v3/oauth"]
    private static let inlineSchemes: Set = ["about", "blob", "data", "javascript"]
    private static let rwgpsAuthPaths = ["/oauth", "/login", "/users", "/auth", "/signup", "/password"]
}
