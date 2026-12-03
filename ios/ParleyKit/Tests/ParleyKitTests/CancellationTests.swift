import Foundation
import XCTest

@testable import ParleyKit

final class CancellationTests: XCTestCase {
    func testTaskAndURLSessionCancellationAreCancellation() {
        XCTAssertTrue(isCancellation(CancellationError()))
        XCTAssertTrue(isCancellation(URLError(.cancelled)))
        XCTAssertTrue(isCancellation(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)))
    }

    func testRealFailuresAreNot() {
        XCTAssertFalse(isCancellation(URLError(.notConnectedToInternet)))
        XCTAssertFalse(isCancellation(URLError(.timedOut)))
        XCTAssertFalse(isCancellation(CloudError(status: 500, message: "x")))
        XCTAssertFalse(isCancellation(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "x"))))
    }
}
