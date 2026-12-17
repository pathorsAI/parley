import XCTest

@testable import ParleyKit

/// `UpdateRequired`: which answers raise it, that raising it changes nothing
/// for the caller, and the prompt's dismissal rule.
final class UpdateRequiredTests: XCTestCase {
    static let cloud = URL(string: "https://api.parley.tw")!
    static let elsewhere = URL(string: "https://example.com")!
    static let updateBody = #"{"error":"app_update_required"}"#

    override func setUp() {
        super.setUp()
        UpdateRequired.reset()
    }

    override func tearDown() {
        UpdateRequired.reset()
        UpdateStubProtocol.handler = nil
        super.tearDown()
    }

    private func client(baseURL: URL) -> CloudClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UpdateStubProtocol.self]
        return CloudClient(
            baseURL: baseURL, session: URLSession(configuration: config), tokenProvider: { "tok" })
    }

    /// Call `GET /me` against a stub answering `status` with `body`; returns
    /// the `CloudError` the caller got.
    private func refusal(baseURL: URL, status: Int, body: String) async -> CloudError? {
        UpdateStubProtocol.handler = { _ in (status, Data(body.utf8)) }
        do {
            _ = try await client(baseURL: baseURL).me()
            XCTFail("expected an error")
            return nil
        } catch let error as CloudError {
            return error
        } catch {
            XCTFail("unexpected error \(error)")
            return nil
        }
    }

    // MARK: REST

    func testACloud426UpdateRequiredReportsAndTheCallerGetsTheSameError() async {
        let received = expectation(forNotification: UpdateRequired.didChangeNotification, object: nil)
        let error = await refusal(baseURL: Self.cloud, status: 426, body: Self.updateBody)
        XCTAssertEqual(error, CloudError(status: 426, message: Self.updateBody))
        XCTAssertFalse(error?.isAuthExpired ?? true)
        XCTAssertTrue(UpdateRequired.isRequired)
        await fulfillment(of: [received], timeout: 1)
    }

    func testA426FromAnotherHostDoesNotReport() async {
        let error = await refusal(baseURL: Self.elsewhere, status: 426, body: Self.updateBody)
        XCTAssertEqual(error?.status, 426)
        XCTAssertFalse(UpdateRequired.isRequired)
    }

    func testOtherStatusesDoNotReport() async {
        for status in [401, 403, 500] {
            let error = await refusal(baseURL: Self.cloud, status: status, body: Self.updateBody)
            XCTAssertEqual(error?.status, status)
            XCTAssertFalse(UpdateRequired.isRequired, "status \(status)")
        }
    }

    func testARest426WithAnotherBodyDoesNotReport() async {
        for body in [#"{"error":"something_else"}"#, "", "upgrade required"] {
            let error = await refusal(baseURL: Self.cloud, status: 426, body: body)
            XCTAssertEqual(error?.status, 426)
            XCTAssertFalse(UpdateRequired.isRequired, "body \(body)")
        }
    }

    func testTheStreamedDownloadReportsToo() async {
        UpdateStubProtocol.handler = { _ in (426, Data(Self.updateBody.utf8)) }
        do {
            _ = try await client(baseURL: Self.cloud).downloadAudio(id: "rec-1")
            XCTFail("expected an error")
        } catch let error as CloudError {
            XCTAssertEqual(error, CloudError(status: 426, message: Self.updateBody))
        } catch {
            XCTFail("unexpected error \(error)")
        }
        XCTAssertTrue(UpdateRequired.isRequired)
    }

    // MARK: handshake and uploads

    private func response(_ url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    }

    func testAHandshake426FromTheCloudReportsAndStaysFatal() {
        let url = ParleyStreamClient.streamURL()
        let rejected = ParleyStreamClient.rejection(for: response(url, status: 426), requestURL: url)
        XCTAssertEqual(rejected, ParleyStreamClient.Rejected(status: 426))
        XCTAssertTrue(rejected.isFatalForRedial)
        XCTAssertTrue(UpdateRequired.isRequired)
    }

    func testAHandshake426FromAnotherHostDoesNotReport() {
        let url = ParleyStreamClient.streamURL(base: Self.elsewhere)
        _ = ParleyStreamClient.rejection(for: response(url, status: 426), requestURL: url)
        XCTAssertFalse(UpdateRequired.isRequired)
    }

    func testOtherHandshakeRefusalsDoNotReport() {
        let url = ParleyStreamClient.streamURL()
        for status in [401, 402, 403, 500] {
            _ = ParleyStreamClient.rejection(for: response(url, status: status), requestURL: url)
            XCTAssertFalse(UpdateRequired.isRequired, "status \(status)")
        }
    }

    func testAnUpload426NeedsOnlyTheCloudHost() {
        UpdateRequired.noteStatus(url: Self.elsewhere, status: 426)
        UpdateRequired.noteStatus(url: Self.cloud, status: 403)
        UpdateRequired.noteStatus(url: Self.cloud, status: nil)
        UpdateRequired.noteStatus(url: nil, status: 426)
        XCTAssertFalse(UpdateRequired.isRequired)
        UpdateRequired.noteStatus(url: Self.cloud.appendingPathComponent("recordings/x/audio"), status: 426)
        XCTAssertTrue(UpdateRequired.isRequired)
    }

    // MARK: dismissal rule

    func testThePromptRule() {
        typealias P = UpdateRequired.Prompt
        func prompt(_ required: Bool, key: Bool, dismissed: Bool = false, capturing: Bool = false) -> P {
            UpdateRequired.prompt(
                required: required, hasSigningKey: key, dismissedThisLaunch: dismissed,
                captureInProgress: capturing)
        }
        XCTAssertEqual(prompt(false, key: true), .hidden)
        XCTAssertEqual(prompt(false, key: false), .hidden)
        // An official build cannot put it away, even after a "Later".
        XCTAssertEqual(prompt(true, key: true), .blocking)
        XCTAssertEqual(prompt(true, key: true, dismissed: true), .blocking)
        // A self-built copy can, for this launch.
        XCTAssertEqual(prompt(true, key: false), .dismissible)
        XCTAssertEqual(prompt(true, key: false, dismissed: true), .hidden)
        // A recording in progress is never covered.
        XCTAssertEqual(prompt(true, key: true, capturing: true), .hidden)
        XCTAssertEqual(prompt(true, key: false, capturing: true), .hidden)
    }
}

private final class UpdateStubProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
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
