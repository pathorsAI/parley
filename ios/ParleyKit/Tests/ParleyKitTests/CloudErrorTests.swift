import XCTest
@testable import ParleyKit

final class CloudErrorTests: XCTestCase {
    func testRegionBlockedByStatusOrCode() {
        XCTAssertTrue(CloudError(status: 451, message: "").isRegionBlocked)
        XCTAssertTrue(CloudError(status: 403, message: #"{"error":"region_blocked"}"#).isRegionBlocked)
        XCTAssertFalse(CloudError(status: 502, message: #"{"error":"upstream_error"}"#).isRegionBlocked)
    }
}
