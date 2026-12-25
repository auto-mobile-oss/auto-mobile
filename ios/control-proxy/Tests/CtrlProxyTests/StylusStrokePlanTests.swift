@testable import CtrlProxy
import Foundation
import XCTest

final class StylusStrokePlanTests: XCTestCase {
    private let portrait = StylusScreen(width: 100, height: 200, orientation: .portrait)

    func testAllInterfaceOrientationTransforms() throws {
        let cases: [(StylusScreenOrientation, Double, Double)] = [
            (.portrait, 25, 150), (.portraitUpsideDown, 75, 50),
            (.landscapeLeft, 150, 75), (.landscapeRight, 50, 25),
        ]
        for (orientation, x, y) in cases {
            let mapped = try StylusScreen(width: 100, height: 200, orientation: orientation).normalized(x: x, y: y)
            XCTAssertEqual(mapped.x, 0.25, accuracy: 0.00001)
            XCTAssertEqual(mapped.y, 0.75, accuracy: 0.00001)
        }
        XCTAssertThrowsError(try portrait.normalized(x: 101, y: 1))
        XCTAssertThrowsError(try portrait.normalized(x: .nan, y: 1))
    }

    func testTapHasContactHoldUpAndRangeOutWithDefaultPressure() throws {
        let samples = try StylusStrokePlan.tap(x: 25, y: 150, holdMs: 80, stylus: StylusOptions(), screen: portrait)
        XCTAssertTrue(samples[0].touch)
        XCTAssertTrue(samples[0].range)
        XCTAssertEqual(samples[0].rawPressure, 700)
        XCTAssertEqual(samples.reduce(0) { $0 + $1.delayMs }, 80)
        XCTAssertEqual(samples.dropLast(2).allSatisfy { $0.touch && $0.range && $0.z == 0 }, true)
        XCTAssertFalse(samples[samples.count - 2].touch)
        XCTAssertTrue(samples[samples.count - 2].range)
        XCTAssertEqual(samples.last?.range, false)
        XCTAssertEqual(samples.last?.pressure, 0)
    }

    func testPathInterpolatesAxesAndPreservesSegmentTime() throws {
        let samples = try StylusStrokePlan.path(points: [
            PathGesturePoint(x: 0, y: 0, offsetMs: 0, pressure: 0.2, tilt: 0.1),
            PathGesturePoint(x: 100, y: 200, offsetMs: 32, pressure: 0.8, tilt: 0.9),
        ], stylus: StylusOptions(orientation: -1.2), screen: portrait)
        XCTAssertEqual(samples.count, 5)
        XCTAssertEqual(samples[1].x, 0.5)
        XCTAssertEqual(samples[1].pressure, 0.5, accuracy: 0.00001)
        XCTAssertEqual(samples[1].altitude, 0.5, accuracy: 0.00001)
        XCTAssertEqual(samples[1].azimuth, -1.2)
        XCTAssertEqual(samples[1].delayMs, 16)
        XCTAssertEqual(samples[2].rawPressure, 560, accuracy: 0.00001)
        XCTAssertEqual(samples.reduce(0) { $0 + $1.delayMs }, 32)
    }

    func testHoverHasNoContactAndInterpolatesDistance() throws {
        let samples = try StylusStrokePlan.hover(points: [
            HoverPathPoint(x: 10, y: 20, distance: 0.8),
            HoverPathPoint(x: 30, y: 40, durationMs: 32, distance: 0.2),
        ], screen: portrait)
        XCTAssertTrue(samples.allSatisfy { !$0.touch && $0.pressure == 0 })
        XCTAssertTrue(samples[0].range)
        XCTAssertEqual(samples[0].z, 0.8)
        XCTAssertEqual(samples[1].z, 0.5, accuracy: 0.00001)
        XCTAssertEqual(samples.last?.range, false)
        XCTAssertEqual(samples.reduce(0) { $0 + $1.delayMs }, 32)
        XCTAssertThrowsError(try StylusStrokePlan.hover(points: [], screen: portrait))
        XCTAssertThrowsError(try StylusStrokePlan.path(points: [
            PathGesturePoint(x: 1, y: 2, offsetMs: 0), PathGesturePoint(x: 1, y: 2, offsetMs: 20, pressure: 2),
        ], stylus: StylusOptions(), screen: portrait))
    }

    func testSinglePointMouseHoverAlwaysHasTwoRealMovesAndEndsAtTarget() throws {
        let plan = try MouseHoverPlan(points: [HoverPathPoint(x: 0, y: 2)])
        var previous = plan.start
        var realMoves = 0
        for move in plan.moves {
            if move.x != previous.x || move.y != previous.y { realMoves += 1 }
            previous = move
        }
        XCTAssertGreaterThanOrEqual(realMoves, 2)
        XCTAssertEqual(plan.moves.last?.x, 0)
        XCTAssertEqual(plan.moves.last?.y, 2)
    }

    func testStylusAndHoverDecodeThroughTheRealEnvelope() throws {
        let tap = try JSONDecoder().decode(
            WebSocketRequest.self,
            from: Data(
                #"{"type":"request_tap_coordinates","x":1,"y":2,"stylus":{"pressure":0.4,"tilt":0.3,"orientation":-1}}"#
                    .utf8
            )
        )
        guard case let .tapCoordinates(payload) = tap else { return XCTFail("tap decode") }
        XCTAssertEqual(payload.stylus, StylusOptions(pressure: 0.4, tilt: 0.3, orientation: -1))
        let swipe = try JSONDecoder().decode(
            RequestSwipe.self,
            from: Data(#"{"x1":1,"y1":2,"x2":3,"y2":4,"stylus":{}}"#.utf8)
        )
        XCTAssertNotNil(swipe.stylus)
        let path = try JSONDecoder().decode(
            RequestPathGesture.self,
            from: Data(
                #"{"stylus":{},"points":[{"x":1,"y":2,"offsetMs":0,"pressure":0.2,"tilt":0.3},{"x":3,"y":4,"offsetMs":20,"pressure":0.9}]}"#
                    .utf8
            )
        )
        XCTAssertEqual(path.points[0].tilt, 0.3)
        let hover = try JSONDecoder().decode(
            WebSocketRequest.self,
            from: Data(
                #"{"type":"request_hover_path","toolType":"stylus","points":[{"x":1,"y":2,"distance":0.5}]}"#
                    .utf8
            )
        )
        guard case let .hoverPath(payload) = hover else { return XCTFail("hover decode") }
        XCTAssertEqual(payload.points[0].distance, 0.5)
        XCTAssertEqual(hover.requestType, .requestHoverPath)
    }
}
