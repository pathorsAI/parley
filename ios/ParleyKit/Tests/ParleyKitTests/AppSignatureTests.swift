import XCTest

@testable import ParleyKit

/// App request signature v1 (`AppSignature`): the shared vectors, where the
/// header goes and where it must not, and the clock-skew retry.
final class AppSignatureTests: XCTestCase {
    /// The key every client's vectors are made with. Not a real key.
    static let testKey = "test-key-do-not-use-0123456789abcdefghijklmnopqr"
    static let testKid = "ios-test"
    static let cloud = URL(string: "https://api.parley.tw")!

    /// Normative, byte for byte the shared `vec.txt` the cloud and the desktop
    /// and Android clients test against.
    static let vectors: [(ts: Int64, method: String, path: String, token: String, tokenHash: String, mac: String)] = [
        (1_766_000_000, "GET", "/me", "sess_abc123",
         "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
         "QiHGExv9QxjNKtHbxrRXQPVGoGqIHPHtELgyDhHdB10"),
        (1_766_000_000, "POST", "/v1/ai/report/chat/completions", "sess_abc123",
         "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
         "CXbn8Yfrki-TsAptaP8IjgkUWDjkQ9H8AZjS2zF_u14"),
        (1_766_000_123, "POST", "/feedback", "", "",
         "Ytj38qmdZYtpGirEi8HAwjIGbZ4n_Gwjci6aI29pFZI"),
        (1_766_000_000, "GET", "/stt/v2/stream", "sess_abc123",
         "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
         "V1dpO2bAI84LtDq-mS0h3f_pwF3X45tvddpNSAG9n9g"),
        (1_766_000_000, "PUT", "/recordings/rec-1%20a/audio", "sess_abc123",
         "61561039cbe7ae58aa51dbaa9403eb7a67e2261810262090fe57f5cefb60edf4",
         "P98eiC5eVFxcjh_L1bVPQcKFYeXPjv3vkSzI5p5cw_g"),
    ]

    override func tearDown() {
        AppSignature.setKeyProvider(nil)
        AppSignature.resetClockOffset()
        UpdateRequired.reset()
        SigStubProtocol.handler = nil
        SigStubProtocol.requests = []
        SigStubProtocol.bodies = []
        super.tearDown()
    }

    private func installTestKey() {
        let key = Array(Self.testKey.utf8)
        let pad = (0..<key.count).map { _ in UInt8.random(in: 0...255) }
        AppSignature.install(kid: Self.testKid, pad: pad, masked: zip(key, pad).map { $0 ^ $1 })
    }

    private func stubbedCloud(baseURL: URL = cloud, token: String? = "sess_abc123") -> CloudClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SigStubProtocol.self]
        return CloudClient(
            baseURL: baseURL, session: URLSession(configuration: config), tokenProvider: { token })
    }

    private struct Parsed { let kid: String; let ts: Int64; let mac: String }

    private func parse(_ header: String?) -> Parsed? {
        guard let header else { return nil }
        let parts = header.split(separator: ";").map(String.init)
        guard parts.count == 4, parts[0] == "v1", parts[1].hasPrefix("k="), parts[2].hasPrefix("t="),
            parts[3].hasPrefix("s="), let ts = Int64(parts[2].dropFirst(2))
        else { return nil }
        return Parsed(kid: String(parts[1].dropFirst(2)), ts: ts, mac: String(parts[3].dropFirst(2)))
    }

    /// The header `request` carries is the one the protocol prescribes for
    /// its method, wire path and token, at the timestamp it states.
    private func assertSigned(
        _ request: URLRequest, method: String, path: String, token: String?,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        guard let parsed = parse(request.value(forHTTPHeaderField: AppSignature.headerName)) else {
            return XCTFail("no or malformed signature header", file: file, line: line)
        }
        XCTAssertEqual(parsed.kid, Self.testKid, file: file, line: line)
        XCTAssertEqual(
            "v1;k=\(parsed.kid);t=\(parsed.ts);s=\(parsed.mac)",
            AppSignature.headerValue(
                key: Self.testKey, kid: Self.testKid, timestamp: parsed.ts, method: method,
                path: path, token: token),
            file: file, line: line)
        XCTAssertLessThan(
            abs(parsed.ts - AppSignature.timestamp()), 5, "timestamp is not now", file: file,
            line: line)
    }

    // MARK: vectors

    func testEveryVector() {
        for v in Self.vectors {
            XCTAssertEqual(AppSignature.tokenHash(v.token), v.tokenHash, v.path)
            XCTAssertEqual(
                AppSignature.headerValue(
                    key: Self.testKey, kid: "ios-1", timestamp: v.ts, method: v.method, path: v.path,
                    token: v.token),
                "v1;k=ios-1;t=\(v.ts);s=\(v.mac)", v.path)
        }
    }

    func testANilTokenHashesLikeAnEmptyOne() {
        let v = Self.vectors[2]
        XCTAssertEqual(
            AppSignature.headerValue(
                key: Self.testKey, kid: "k", timestamp: v.ts, method: "post", path: v.path, token: nil),
            "v1;k=k;t=\(v.ts);s=\(v.mac)")
    }

    func testThePathIsTakenPercentEncodedAsSent() {
        let url = Self.cloud.appendingPathComponent("recordings/rec-1 a/audio")
        XCTAssertEqual(AppSignature.wirePath(of: url), "/recordings/rec-1%20a/audio")
        XCTAssertEqual(
            AppSignature.wirePath(of: URL(string: "https://api.parley.tw/stt/batch?terms=a%20b#x")!),
            "/stt/batch")
        XCTAssertEqual(AppSignature.wirePath(of: URL(string: "https://api.parley.tw")!), "/")
    }

    func testSigningAVectorRequestReproducesItsMac() {
        installTestKey()
        let v = Self.vectors[4]
        var request = URLRequest(url: Self.cloud.appendingPathComponent("recordings/rec-1 a/audio"))
        request.httpMethod = "PUT"
        request.setValue("Bearer \(v.token)", forHTTPHeaderField: "Authorization")
        AppSignature.sign(&request, now: Date(timeIntervalSince1970: TimeInterval(v.ts)))
        XCTAssertEqual(
            request.value(forHTTPHeaderField: AppSignature.headerName),
            "v1;k=\(Self.testKid);t=\(v.ts);s=\(v.mac)")
    }

    func testKidAlphabet() {
        XCTAssertTrue(AppSignature.isValidKid("ios-1"))
        XCTAssertFalse(AppSignature.isValidKid(""))
        XCTAssertFalse(AppSignature.isValidKid("IOS-1"))
        XCTAssertFalse(AppSignature.isValidKid("ios_1"))
        XCTAssertFalse(AppSignature.isValidKid(String(repeating: "a", count: 17)))
        AppSignature.install(kid: "Bad Kid", pad: [1], masked: [2])
        XCTAssertFalse(AppSignature.isConfigured)
        AppSignature.install(kid: "ok", pad: [1, 2], masked: [2])
        XCTAssertFalse(AppSignature.isConfigured)
    }

    // MARK: where the header goes

    func testCloudCallsCarryTheSignatureWithTheBearerTokenHash() async throws {
        installTestKey()
        SigStubProtocol.handler = { _ in (200, Data(#"{"user":null}"#.utf8)) }
        _ = try await stubbedCloud().me()
        let seen = try XCTUnwrap(SigStubProtocol.requests.first)
        XCTAssertEqual(seen.value(forHTTPHeaderField: "Authorization"), "Bearer sess_abc123")
        assertSigned(seen, method: "GET", path: seen.url!.path, token: "sess_abc123")
    }

    func testAnonymousCallsSignWithAnEmptyTokenHash() async throws {
        installTestKey()
        SigStubProtocol.handler = { _ in (404, Data()) }
        let cloud = stubbedCloud(token: nil)
        _ = try await cloud.featureFlags()
        SigStubProtocol.handler = { _ in (200, Data("{}".utf8)) }
        try await cloud.submitFeedback(payload: Data("{}".utf8), screenshot: nil)
        XCTAssertEqual(SigStubProtocol.requests.count, 2)
        let flags = SigStubProtocol.requests[0]
        let feedback = SigStubProtocol.requests[1]
        XCTAssertNil(flags.value(forHTTPHeaderField: "Authorization"))
        assertSigned(flags, method: "GET", path: "/v1/flags", token: nil)
        assertSigned(feedback, method: "POST", path: "/feedback", token: nil)
    }

    func testOtherHostsAreNeverSigned() async throws {
        installTestKey()
        SigStubProtocol.handler = { _ in (200, Data(#"{"user":null}"#.utf8)) }
        _ = try await stubbedCloud(baseURL: URL(string: "https://example.test")!).me()
        XCTAssertNil(SigStubProtocol.requests.first?.value(forHTTPHeaderField: AppSignature.headerName))

        // A stale signature is removed from a request re-pointed elsewhere.
        var request = URLRequest(url: URL(string: "https://api.parley.tw/me")!)
        AppSignature.sign(&request)
        XCTAssertNotNil(request.value(forHTTPHeaderField: AppSignature.headerName))
        request.url = URL(string: "https://api.openai.com/v1/chat/completions")
        AppSignature.sign(&request)
        XCTAssertNil(request.value(forHTTPHeaderField: AppSignature.headerName))
    }

    func testWithoutAKeyRequestsAreExactlyAsBefore() async throws {
        XCTAssertFalse(AppSignature.isConfigured)
        SigStubProtocol.handler = { _ in (200, Data(#"{"user":null}"#.utf8)) }
        _ = try await stubbedCloud().me()
        let seen = try XCTUnwrap(SigStubProtocol.requests.first)
        XCTAssertNil(seen.value(forHTTPHeaderField: AppSignature.headerName))
        let request = ParleyClientIdentity.request(
            url: URL(string: "https://api.parley.tw/me")!, bearerToken: "t")
        XCTAssertEqual(
            Set((request.allHTTPHeaderFields ?? [:]).keys), ["X-Parley-Client", "Authorization"])
    }

    func testTheWebSocketHandshakeCarriesTheSignature() {
        installTestKey()
        let request = ParleyStreamClient.handshakeRequest(.init(bearerToken: "sess_abc123"))
        XCTAssertEqual(request.url?.scheme, "wss")
        XCTAssertEqual(request.url?.query, "feature=meeting")
        assertSigned(request, method: "GET", path: "/stt/v2/stream", token: "sess_abc123")
    }

    func testTheDeferredUploadRequestsCarryTheSignature() {
        installTestKey()
        let cloud = stubbedCloud()
        let whole = cloud.audioUploadRequest(id: "rec-1 a", bytes: 1_000)
        XCTAssertNil(whole.httpBody)
        assertSigned(whole, method: "PUT", path: "/recordings/rec-1%20a/audio", token: "sess_abc123")
        let part = cloud.multipartPartRequest(id: "rec-1", uploadId: "u-9", partNumber: 3, bytes: 10)
        assertSigned(
            part, method: "PUT", path: "/recordings/rec-1/audio/multipart/u-9/3", token: "sess_abc123")
        // Re-signing at task creation replaces the header rather than adding one.
        AppSignature.adoptSkew(
            status: 403,
            body: Data(#"{"error":"app_signature_skew","serverTime":\#(AppSignature.timestamp() + 600)}"#.utf8))
        let resigned = AppSignature.signed(part)
        XCTAssertEqual(
            parse(resigned.value(forHTTPHeaderField: AppSignature.headerName))!.ts,
            parse(part.value(forHTTPHeaderField: AppSignature.headerName))!.ts + 600, accuracy: 2)
    }

    // MARK: clock skew

    private func skewBody(_ serverTime: Int64) -> Data {
        Data(#"{"error":"app_signature_skew","serverTime":\#(serverTime)}"#.utf8)
    }

    func testASkewRefusalIsRetriedOnceWithTheServersTime() async throws {
        installTestKey()
        let serverTime = AppSignature.timestamp() + 3_600
        SigStubProtocol.handler = { _ in
            SigStubProtocol.requests.count == 1
                ? (403, self.skewBody(serverTime)) : (200, Data(#"{"user":null}"#.utf8))
        }
        _ = try await stubbedCloud().me()
        XCTAssertEqual(SigStubProtocol.requests.count, 2)
        let first = parse(SigStubProtocol.requests[0].value(forHTTPHeaderField: AppSignature.headerName))!
        let second = parse(SigStubProtocol.requests[1].value(forHTTPHeaderField: AppSignature.headerName))!
        XCTAssertEqual(second.ts, serverTime, accuracy: 2)
        XCTAssertEqual(second.ts - first.ts, 3_600, accuracy: 2)
        XCTAssertEqual(AppSignature.clockOffset, 3_600, accuracy: 2)
        assertSigned(SigStubProtocol.requests[1], method: "GET", path: "/me", token: "sess_abc123")
    }

    func testASecondSkewRefusalIsAnErrorNotALoop() async throws {
        installTestKey()
        let serverTime = AppSignature.timestamp() + 3_600
        SigStubProtocol.handler = { _ in (403, self.skewBody(serverTime)) }
        do {
            _ = try await stubbedCloud().me()
            XCTFail("expected a CloudError")
        } catch let error as CloudError {
            XCTAssertEqual(error.status, 403)
            XCTAssertFalse(error.isAuthExpired)
        }
        XCTAssertEqual(SigStubProtocol.requests.count, 2)
    }

    func testADataBodyIsSentAgainOnTheRetry() async throws {
        installTestKey()
        let serverTime = AppSignature.timestamp() - 900
        SigStubProtocol.handler = { _ in
            SigStubProtocol.requests.count == 1 ? (403, self.skewBody(serverTime)) : (200, Data())
        }
        try await stubbedCloud().uploadAudio(id: "r", ogg: Data([1, 2, 3]))
        XCTAssertEqual(SigStubProtocol.requests.count, 2)
        XCTAssertEqual(SigStubProtocol.bodies, [Data([1, 2, 3]), Data([1, 2, 3])])
    }

    func testUpdateRequiredAndInvalidAreOrdinaryErrorsWithoutRetry() async throws {
        installTestKey()
        for (status, body) in [
            (426, #"{"error":"app_update_required"}"#),
            (403, #"{"error":"app_signature_invalid"}"#),
            (403, #"{"error":"app_signature_skew"}"#),
            (403, #"{"error":"app_signature_skew","serverTime":"soon"}"#),
        ] {
            SigStubProtocol.requests = []
            SigStubProtocol.handler = { _ in (status, Data(body.utf8)) }
            do {
                _ = try await stubbedCloud().me()
                XCTFail("expected a CloudError for \(status)")
            } catch let error as CloudError {
                XCTAssertEqual(error.status, status)
                XCTAssertFalse(error.isAuthExpired, "\(status) must not sign the user out")
            }
            XCTAssertEqual(SigStubProtocol.requests.count, 1, body)
        }
        XCTAssertEqual(AppSignature.clockOffset, 0)
    }

    func testASkewedPartIsRetriedButOtherForbiddenPartsAreNot() {
        XCTAssertEqual(
            MultipartUploadPlan.refusal(
                status: 403, message: #"{"error":"app_signature_skew","serverTime":1766000000}"#),
            .retryPart)
        XCTAssertEqual(
            MultipartUploadPlan.refusal(status: 403, message: #"{"error":"app_signature_invalid"}"#),
            .other)
        XCTAssertEqual(
            MultipartUploadPlan.refusal(status: 426, message: #"{"error":"app_update_required"}"#),
            .other)
    }

    // MARK: WebSocket handshake refusals

    private func httpDate(_ unix: Int64) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        return formatter.string(from: Date(timeIntervalSince1970: TimeInterval(unix)))
    }

    func testUpdateRequiredAndForbiddenHandshakesStopTheRedial() {
        typealias Rejected = ParleyStreamClient.Rejected
        XCTAssertTrue(Rejected(status: 426).isFatalForRedial)
        XCTAssertTrue(Rejected(status: 403).isFatalForRedial)
        XCTAssertFalse(Rejected(status: 403, isSignatureSkew: true).isFatalForRedial)
        for status in [401, 402, 429, 500, 502, 503] {
            XCTAssertFalse(Rejected(status: status).isFatalForRedial, "\(status)")
        }
    }

    func testASkewedHandshakeIsRedialledOnceThenFatal() {
        let local = Date(timeIntervalSince1970: 1_766_000_000)
        let serverDate = httpDate(1_766_003_600)
        let first = ParleyStreamClient.Rejected.classify(
            status: 403, dateHeader: serverDate, now: local)
        XCTAssertTrue(first.isSignatureSkew)
        XCTAssertFalse(first.isFatalForRedial)
        XCTAssertEqual(AppSignature.clockOffset, 3_600)
        // The redial was signed with the server's time and still refused:
        // that is not skew any more.
        let second = ParleyStreamClient.Rejected.classify(
            status: 403, dateHeader: serverDate, now: local.addingTimeInterval(2))
        XCTAssertFalse(second.isSignatureSkew)
        XCTAssertTrue(second.isFatalForRedial)
    }

    func testAnInWindowOrUndatedForbiddenHandshakeIsFatal() {
        let local = Date(timeIntervalSince1970: 1_766_000_000)
        XCTAssertTrue(
            ParleyStreamClient.Rejected.classify(
                status: 403, dateHeader: httpDate(1_766_000_030), now: local
            ).isFatalForRedial)
        XCTAssertTrue(
            ParleyStreamClient.Rejected.classify(status: 403, dateHeader: nil, now: local)
                .isFatalForRedial)
        XCTAssertTrue(
            ParleyStreamClient.Rejected.classify(status: 403, dateHeader: "garbage", now: local)
                .isFatalForRedial)
        XCTAssertTrue(
            ParleyStreamClient.Rejected.classify(
                status: 426, dateHeader: httpDate(1_766_009_000), now: local
            ).isFatalForRedial)
        XCTAssertEqual(AppSignature.clockOffset, 0)
    }

    func testTheHeaderIsStrictlyShaped() {
        installTestKey()
        var request = URLRequest(url: URL(string: "https://api.parley.tw/me")!)
        request.setValue("Basic abc", forHTTPHeaderField: "Authorization")
        AppSignature.sign(&request)
        let value = try! XCTUnwrap(request.value(forHTTPHeaderField: AppSignature.headerName))
        let regex = try! NSRegularExpression(pattern: #"^v1;k=[a-z0-9-]{1,16};t=\d+;s=[A-Za-z0-9_-]{43}$"#)
        XCTAssertNotNil(regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)), value)
        // A non-Bearer Authorization is "no token", as the server reads it.
        assertSigned(request, method: "GET", path: "/me", token: nil)
        request.setValue("Bearer ", forHTTPHeaderField: "Authorization")
        AppSignature.sign(&request)
        assertSigned(request, method: "GET", path: "/me", token: nil)
    }

    func testTheAdoptedOffsetSignsLaterRequests() {
        installTestKey()
        let local = Date(timeIntervalSince1970: 1_766_000_000)
        XCTAssertTrue(AppSignature.adoptSkew(status: 403, body: skewBody(1_766_000_500), localNow: local))
        XCTAssertEqual(AppSignature.timestamp(now: local), 1_766_000_500)
        XCTAssertFalse(AppSignature.adoptSkew(status: 401, body: skewBody(1), localNow: local))
        XCTAssertEqual(AppSignature.clockOffset, 500)
    }
}

private final class SigStubProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data))?
    nonisolated(unsafe) static var requests: [URLRequest] = []
    nonisolated(unsafe) static var bodies: [Data] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                body.append(buffer, count: n)
            }
            stream.close()
        }
        Self.requests.append(request)
        Self.bodies.append(body)
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        let (status, data) = handler(request)
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
