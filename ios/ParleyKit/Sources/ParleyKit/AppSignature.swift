import CryptoKit
import Foundation
import os

/// Parley app request signature, protocol v1:
/// `X-Parley-Signature: v1;k=<kid>;t=<ts>;s=<mac>` on every request to the
/// Parley cloud, so the cloud can tell an official release build from a script
/// holding a copied session token.
///
/// ## What it is, and what it is not
///
/// Release builds carry a key that CI injects at build time (see
/// `ios/App/scripts/gen-app-signing-key.sh`). Somebody who disassembles the
/// app can extract that key. This raises the cost of scripting the API from
/// "copy a bearer token" to "reverse the binary", and lets one platform's key
/// be revoked on its own. It is not attestation, and nothing here should be
/// read as proof that a request came from an unmodified app.
///
/// ## Builds without a key
///
/// The key provider is `nil` by default: this package, its tests, a clone
/// built by anyone, and every CI job that is not a release archive sign
/// nothing, and their requests are exactly what they were before this type
/// existed. Hosted Parley may refuse unsigned requests; that is the point.
///
/// ## The message
///
///     parley-app-sig-v1\n<ts>\n<METHOD>\n<path>\n<tokenHash>
///
/// HMAC-SHA256 with the UTF-8 bytes of the key string, base64url without
/// padding. `path` is the percent-encoded path exactly as it goes on the wire,
/// `tokenHash` the lower-case hex SHA-256 of the bearer token, or empty when
/// the request carries no `Authorization`. Body and query are not signed.
/// The vectors in `AppSignatureTests` are normative and shared with the cloud
/// and the other clients.
public enum AppSignature {
    public static let headerName = "X-Parley-Signature"

    /// The host every signed request goes to. A request to any other host —
    /// a vendor, a redirect target, a test server — is never signed.
    public static let cloudHost: String = CloudClient.defaultBaseURL.host ?? "api.parley.tw"

    /// A key and its id. `key` is the UTF-8 bytes of the provisioned key
    /// string, used as the HMAC key as is (not base64-decoded).
    public struct Credentials: Sendable, Equatable {
        public let kid: String
        public let key: [UInt8]

        public init(kid: String, key: [UInt8]) {
            self.kid = kid
            self.key = key
        }
    }

    private struct State {
        var provider: (@Sendable () -> Credentials?)?
        /// `serverTime − localNow`, learned from a `403 app_signature_skew`.
        /// Process lifetime only, as the protocol allows.
        var clockOffset: Int64 = 0
    }

    private static let state = OSAllocatedUnfairLock(initialState: State())

    // MARK: configuration

    /// Replace the key provider; `nil` turns signing off. Tests use this; the
    /// app uses `install(kid:pad:masked:)`.
    public static func setKeyProvider(_ provider: (@Sendable () -> Credentials?)?) {
        state.withLock { $0.provider = provider }
    }

    /// Register the build's key, stored masked: `key[i] = masked[i] ^ pad[i]`.
    ///
    /// The two halves are separate byte arrays in the binary so the key does
    /// not show up as one plain string in a `strings` dump. That is a speed
    /// bump against casual inspection, not protection: anyone reading the
    /// code can XOR them back. They are recombined in memory at the first
    /// signature, not before.
    ///
    /// A malformed kid or mismatched halves leave signing off rather than
    /// sending headers the server can only reject.
    public static func install(kid: String, pad: [UInt8], masked: [UInt8]) {
        guard isValidKid(kid), !masked.isEmpty, pad.count == masked.count else {
            setKeyProvider(nil)
            return
        }
        let unmasked = OSAllocatedUnfairLock<[UInt8]?>(initialState: nil)
        setKeyProvider {
            let key = unmasked.withLock { cached -> [UInt8] in
                if let cached { return cached }
                let key = zip(masked, pad).map { $0 ^ $1 }
                cached = key
                return key
            }
            return Credentials(kid: kid, key: key)
        }
    }

    /// `[a-z0-9-]{1,16}`, the protocol's kid alphabet.
    public static func isValidKid(_ kid: String) -> Bool {
        (1...16).contains(kid.utf8.count)
            && kid.utf8.allSatisfy { ($0 >= 0x61 && $0 <= 0x7A) || ($0 >= 0x30 && $0 <= 0x39) || $0 == 0x2D }
    }

    static var credentials: Credentials? {
        state.withLock { $0.provider }?()
    }

    public static var isConfigured: Bool { credentials != nil }

    // MARK: clock

    /// Unix seconds by this device's clock plus the offset the server taught
    /// us, which is what every signature carries.
    public static func timestamp(now: Date = Date()) -> Int64 {
        Int64(now.timeIntervalSince1970.rounded(.down)) + state.withLock { $0.clockOffset }
    }

    public static var clockOffset: Int64 { state.withLock { $0.clockOffset } }

    static func resetClockOffset() {
        state.withLock { $0.clockOffset = 0 }
    }

    /// The server's time from a `403 {"error":"app_signature_skew",
    /// "serverTime":<n>}`, or nil for any other answer — including every
    /// other 403 and the `426 app_update_required`, which are plain errors.
    public static func skewServerTime(status: Int, body: Data) -> Int64? {
        guard status == 403,
            let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
            obj["error"] as? String == "app_signature_skew",
            let number = obj["serverTime"] as? NSNumber,
            CFGetTypeID(number) != CFBooleanGetTypeID()
        else { return nil }
        let value = number.doubleValue
        guard value.isFinite, value > 0, value < 1e12 else { return nil }
        return Int64(value.rounded(.down))
    }

    /// Learn the offset from a skew refusal. Returns true when the answer was
    /// one (and the offset is now stored), so the caller may retry once.
    @discardableResult
    public static func adoptSkew(status: Int, body: Data, localNow: Date = Date()) -> Bool {
        guard let serverTime = skewServerTime(status: status, body: body) else { return false }
        adoptServerTime(serverTime, localNow: localNow)
        return true
    }

    /// Store `serverTime − localNow` as the offset, from a server time
    /// learned some other way than a JSON body (a refused WebSocket
    /// handshake's `Date` header; see `ParleyStreamClient.Rejected.classify`).
    public static func adoptServerTime(_ serverTime: Int64, localNow: Date = Date()) {
        let local = Int64(localNow.timeIntervalSince1970.rounded(.down))
        state.withLock { $0.clockOffset = serverTime - local }
    }

    // MARK: signing

    /// The header value for one request. Pure: same inputs, same output, on
    /// every platform (see the vectors).
    public static func headerValue(
        key: String, kid: String, timestamp: Int64, method: String, path: String, token: String?
    ) -> String {
        headerValue(
            key: Array(key.utf8), kid: kid, timestamp: timestamp, method: method, path: path,
            token: token)
    }

    static func headerValue(
        key: [UInt8], kid: String, timestamp: Int64, method: String, path: String, token: String?
    ) -> String {
        let message =
            "parley-app-sig-v1\n\(timestamp)\n\(method.uppercased())\n\(path)\n\(tokenHash(token))"
        let mac = HMAC<SHA256>.authenticationCode(
            for: Data(message.utf8), using: SymmetricKey(data: key))
        return "v1;k=\(kid);t=\(timestamp);s=\(base64URL(Data(mac)))"
    }

    /// Lower-case hex SHA-256 of the token, or "" for no token.
    static func tokenHash(_ token: String?) -> String {
        guard let token, !token.isEmpty else { return "" }
        return SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// The path as it goes on the wire: percent-encoding untouched, no query,
    /// no fragment. An empty path is sent as `/`.
    static func wirePath(of url: URL) -> String {
        let path =
            URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedPath ?? url.path
        return path.isEmpty ? "/" : path
    }

    /// The token in `Authorization: Bearer <token>`, or nil — which hashes to
    /// the empty string — for no header, an empty one, or any other scheme,
    /// exactly as the server reads it.
    static func bearerToken(of request: URLRequest) -> String? {
        guard let value = request.value(forHTTPHeaderField: "Authorization"),
            value.hasPrefix("Bearer ")
        else { return nil }
        return String(value.dropFirst("Bearer ".count))
    }

    /// Sign `request` as it stands — final method, URL and `Authorization` —
    /// when it goes to the Parley cloud and this build has a key. Otherwise
    /// the request is left untouched (and any stale signature removed, so a
    /// request re-pointed at another host can never carry one).
    ///
    /// Call it last, after everything the signature covers is set; signing
    /// again (a retry, a deferred send) simply replaces the header.
    public static func sign(_ request: inout URLRequest, now: Date = Date()) {
        request.setValue(nil, forHTTPHeaderField: headerName)
        guard let url = request.url, url.host?.lowercased() == cloudHost,
            let credentials
        else { return }
        let value = headerValue(
            key: credentials.key, kid: credentials.kid, timestamp: timestamp(now: now),
            method: request.httpMethod ?? "GET", path: wirePath(of: url),
            token: bearerToken(of: request))
        request.setValue(value, forHTTPHeaderField: headerName)
    }

    /// `sign(_:)` on a copy.
    public static func signed(_ request: URLRequest, now: Date = Date()) -> URLRequest {
        var copy = request
        sign(&copy, now: now)
        return copy
    }
}
