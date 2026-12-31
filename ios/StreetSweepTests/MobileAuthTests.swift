import Foundation
import Testing
@testable import StreetSweep

struct MobileAuthTests {
    private let base = URL(string: "https://s.test")!
    private let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

    @Test func `verifier is 43 url-safe characters and unique`() {
        let verifier = MobileAuth.newVerifier()
        #expect(verifier.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil)
        #expect(verifier != MobileAuth.newVerifier())
    }

    @Test func `RFC 7636 test vector`() {
        #expect(MobileAuth.challenge(for: verifier) == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    @Test func `sign-in URL asks for the iOS callback`() {
        #expect(MobileAuth.signInURL(base: base, verifier: verifier).absoluteString
            == "https://s.test/mobile-auth?challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&platform=ios")
    }

    @Test func `posts the code and verifier as a form, not in the URL (#358)`() {
        let request = MobileAuth.exchangeRequest(base: base, code: "a+b", verifier: "v&w")
        #expect(request.url?.absoluteString == "https://s.test/api/auth/mobile/exchange")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/x-www-form-urlencoded")
        #expect(request.httpBody.map { String(decoding: $0, as: UTF8.self) } == "code=a%2Bb&verifier=v%26w")
    }

    @Test(arguments: [
        ("streetsweep://auth/callback?code=abc-_1", "abc-_1"),
        ("streetsweep://auth/callback?x=1&code=a%20b", "a b"),
        ("streetsweep://auth/callback", nil),
        ("streetsweep://auth/callback?code=", nil),
        ("streetsweep://other/callback?code=abc", nil),
        ("https://auth/callback?code=abc", nil),
    ])
    func `parses the code from the app callback only`(url: String, code: String?) {
        #expect(MobileAuth.code(fromCallback: URL(string: url)!) == code)
    }
}
