@testable import CtrlProxy
import Foundation
import XCTest

@MainActor
private final class FakeSimulatorPointerInput: SimulatorPointerInput {
    var paths: [([PathGesturePoint], StylusOptions)] = []
    var hovers: [RequestHoverPath] = []
    func path(points: [PathGesturePoint], stylus: StylusOptions) async throws { paths.append((points, stylus)) }
    func hover(_ request: RequestHoverPath) async throws { hovers.append(request) }
    func shutdown() async {}
}

private actor FakeStylusDigitizer: StylusDigitizer {
    var strokes: [[StylusSample]] = []
    func perform(stroke: [StylusSample]) async throws { strokes.append(stroke) }
    func shutdown() async {}
}

@MainActor
final class SimulatorPointerHandlerTests: XCTestCase {
    func testStylusGesturesUsePointerCollaboratorAndNeverFinger() async throws {
        let pointer = FakeSimulatorPointerInput()
        let finger = FakeGesturePerformer()
        let handler = CommandHandler(
            elementLocator: FakeElementLocator(),
            gesturePerformer: finger,
            perf: PerfProvider(),
            pointerInput: pointer
        )
        let requests = [
            #"{"type":"request_tap_coordinates","x":1,"y":2,"duration":800,"stylus":{"pressure":0.5}}"#,
            #"{"type":"request_swipe","x1":1,"y1":2,"x2":3,"y2":4,"duration":32,"stylus":{}}"#,
            #"{"type":"request_path_gesture","stylus":{},"points":[{"x":1,"y":2,"offsetMs":0,"pressure":0.2},{"x":3,"y":4,"offsetMs":32,"pressure":0.9}]}"#,
            #"{"type":"request_hover_path","toolType":"mouse","points":[{"x":1,"y":2}]}"#,
        ]
        for json in requests {
            let request = try JSONDecoder().decode(WebSocketRequest.self, from: Data(json.utf8))
            let rawResponse = await handler.handle(request)
            let response = try XCTUnwrap(rawResponse as? WebSocketResponse)
            XCTAssertEqual(response.success, true)
        }
        XCTAssertEqual(pointer.paths.count, 3)
        XCTAssertEqual(pointer.paths[0].0.last?.offsetMs, 800)
        XCTAssertEqual(pointer.paths[0].1.pressure, 0.5)
        XCTAssertEqual(pointer.paths[2].0[0].pressure, 0.2)
        XCTAssertEqual(pointer.hovers.count, 1)
        XCTAssertEqual(finger.tapCalls, 0)
        XCTAssertEqual(finger.pathCalls.count, 0)
    }

    func testStaleStylusContextFailsBeforePointerInput() async throws {
        let pointer = FakeSimulatorPointerInput()
        let handler = CommandHandler(
            elementLocator: FakeElementLocator(),
            gesturePerformer: FakeGesturePerformer(),
            perf: PerfProvider(),
            pointerInput: pointer
        )
        let request = try JSONDecoder().decode(
            WebSocketRequest.self,
            from: Data(#"{"type":"request_tap_coordinates","x":1,"y":2,"frameContext":"stale","stylus":{}}"#.utf8)
        )
        let rawResponse = await handler.handle(request)
        let response = try XCTUnwrap(rawResponse as? WebSocketResponse)
        XCTAssertEqual(response.success, false)
        XCTAssertTrue(pointer.paths.isEmpty)
    }

    func testPhysicalOrNonIOSRuntimeNeverFallsBackToFinger() async throws {
        #if !targetEnvironment(simulator)
            let digitizer = FakeStylusDigitizer()
            let input = DefaultSimulatorPointerInput(digitizer: digitizer)
            do {
                try await input.path(points: [
                    PathGesturePoint(x: 1, y: 2, offsetMs: 0),
                    PathGesturePoint(x: 1, y: 2, offsetMs: 40),
                ], stylus: StylusOptions())
                XCTFail("unsupported runtime must refuse")
            } catch { XCTAssertTrue(error.localizedDescription.contains("iOS simulator")) }
            let strokes = await digitizer.strokes
            XCTAssertTrue(strokes.isEmpty)
        #endif
    }
}
