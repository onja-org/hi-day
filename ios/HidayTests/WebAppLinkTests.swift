import XCTest
@testable import Hiday

final class WebAppLinkTests: XCTestCase {
    func testPagesSayTheyWereOpenedFromTheApp() {
        for base in ["https://app.hiday.io", "https://app.hiday.io/"] {
            XCTAssertEqual(
                WebAppLink.page("/open/timesheet", of: URL(string: base)!)?.absoluteString,
                "https://app.hiday.io/open/timesheet?source=ios-app")
        }
    }

    func testKeepsTheSignInCode() {
        XCTAssertEqual(
            WebAppLink.fromApp(URL(string: "https://app.hiday.io/link-device?code=a%2Bb")!).absoluteString,
            "https://app.hiday.io/link-device?code=a%2Bb&source=ios-app")
    }
}
