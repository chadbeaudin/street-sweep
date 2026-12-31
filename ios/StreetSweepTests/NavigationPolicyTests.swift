import Foundation
import Testing
@testable import StreetSweep

struct NavigationPolicyTests {
    private let policy = NavigationPolicy(base: URL(string: "https://streetsweep.fly.dev")!)

    @Test(arguments: [
        "https://streetsweep.fly.dev/stats?x=1",
        "https://STREETSWEEP.fly.dev/",
        "https://streetsweep.fly.dev:443/",
        "about:blank",
        "blob:https://streetsweep.fly.dev/abc",
        // The route-sharing account login keeps its state in a WebView cookie.
        "https://ridewithgps.com/oauth/authorize?client_id=x",
        "https://ridewithgps.com/login?redirect=%2Foauth",
    ])
    func `loads in the WebView`(url: String) {
        #expect(policy.decide(URL(string: url)!) == .load)
    }

    @Test(arguments: [
        "https://www.strava.com/oauth/authorize?client_id=1",
        "https://strava.com/oauth/mobile/authorize",
        "https://www.strava.com/api/v3/oauth/authorize?client_id=1&scope=read%2Cactivity%3Aread&response_type=code&redirect_uri=https%3A%2F%2Fstreetsweep.fly.dev%2Fapi%2Fauth%2Fcallback%2Fstrava&state=abc",
    ])
    func `Strava OAuth starts native sign-in`(url: String) {
        #expect(policy.decide(URL(string: url)!) == .stravaSignIn)
    }

    @Test(arguments: [
        "https://www.strava.com/activities/123",
        "https://www.strava.com/api/v3/athlete",
        "https://ridewithgps.com/routes/1",
        "mailto:a@b.c",
        // Lookalike hosts and the site without https.
        "https://evilstrava.com/oauth/authorize",
        "https://streetsweep.fly.dev.evil.com/",
        "http://streetsweep.fly.dev/",
    ])
    func `opens outside the app`(url: String) {
        #expect(policy.decide(URL(string: url)!) == .external)
    }

    @Test func `same-site check honours scheme and port`() {
        let local = NavigationPolicy(base: URL(string: "http://localhost:3888")!)
        #expect(local.isSameSite(URL(string: "http://localhost:3888/api/x")!))
        #expect(!local.isSameSite(URL(string: "http://localhost/")!))
        #expect(!local.isSameSite(URL(string: "https://localhost:3888/")!))
    }

    @Test func `same-origin check matches WKSecurityOrigin defaults and rejects mismatches`() {
        #expect(policy.isSameOrigin(scheme: "https", host: "streetsweep.fly.dev", port: 0))
        #expect(policy.isSameOrigin(scheme: "HTTPS", host: "STREETSWEEP.fly.dev", port: 443))
        #expect(!policy.isSameOrigin(scheme: "http", host: "streetsweep.fly.dev", port: 0))
        #expect(!policy.isSameOrigin(scheme: "https", host: "streetsweep.fly.dev", port: 8443))
        #expect(!policy.isSameOrigin(scheme: "https", host: "evil.example", port: 0))
    }
}
