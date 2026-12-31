import CryptoKit
import Foundation

// Client half of the server's sign-in handoff (lib/mobileAuth.ts).
enum MobileAuth {
    static let callbackScheme = "streetsweep"

    static func newVerifier() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { base64URL(Data($0)) }
    }

    static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    static func signInURL(base: URL, verifier: String) -> URL {
        base.appending(path: "mobile-auth").appending(queryItems: [
            URLQueryItem(name: "challenge", value: challenge(for: verifier)),
            URLQueryItem(name: "platform", value: "ios"),
        ])
    }

    // Posted as a form, so the code and verifier stay out of URLs that logs and history keep (#358).
    static func exchangeRequest(base: URL, code: String, verifier: String) -> URLRequest {
        var request = URLRequest(url: base.appending(path: "api/auth/mobile/exchange"))
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("code=\(formEncode(code))&verifier=\(formEncode(verifier))".utf8)
        return request
    }

    static func code(fromCallback url: URL) -> String? {
        guard url.scheme == callbackScheme, url.host() == "auth", url.path() == "/callback" else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        return items?.first { $0.name == "code" }?.value.flatMap { $0.isEmpty ? nil : $0 }
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func formEncode(_ value: String) -> String {
        let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
    }
}
