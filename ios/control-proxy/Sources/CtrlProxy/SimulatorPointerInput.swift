import Foundation
#if canImport(XCTest) && os(iOS)
    import ObjectiveC
    import UIKit
    import XCTest
#endif

protocol SimulatorPointerInput: Sendable {
    @MainActor
    func path(points: [PathGesturePoint], stylus: StylusOptions) async throws
    @MainActor
    func hover(_ request: RequestHoverPath) async throws
    func shutdown() async
}

struct DefaultSimulatorPointerInput: SimulatorPointerInput {
    let digitizer: any StylusDigitizer

    init(digitizer: any StylusDigitizer = HelperStylusDigitizer()) { self.digitizer = digitizer }

    @MainActor
    func path(points: [PathGesturePoint], stylus: StylusOptions) async throws {
        #if canImport(XCTest) && os(iOS) && targetEnvironment(simulator)
            let stroke = try StylusStrokePlan.path(points: points, stylus: stylus, screen: screen())
            try await digitizer.perform(stroke: stroke)
        #else
            throw CommandError.executionFailed("Stylus input is supported only on the iOS simulator")
        #endif
    }

    @MainActor
    func hover(_ request: RequestHoverPath) async throws {
        #if canImport(XCTest) && os(iOS) && targetEnvironment(simulator)
            let display = try screen()
            // Validate every screen point before any event is synthesized, including mouse input.
            for p in request.points {
                _ = try display.normalized(x: p.x, y: p.y)
            }
            switch request.toolType {
            case .stylus:
                try await digitizer.perform(stroke: StylusStrokePlan.hover(points: request.points, screen: display))
            case .mouse:
                try MouseHoverSynthesis.perform(
                    plan: MouseHoverPlan(points: request.points),
                    orientation: display.orientation.rawValue
                )
            }
        #else
            throw CommandError.executionFailed("Hover input is supported only on the iOS simulator")
        #endif
    }

    func shutdown() async { await digitizer.shutdown() }

    #if canImport(XCTest) && os(iOS) && targetEnvironment(simulator)
        @MainActor
        private func screen() throws -> StylusScreen {
            // The existing rotation sampler converts device orientation to interface orientation.
            guard let raw = DeviceRotation.gestureInterfaceOrientationRawValue(rotation: DeviceRotation.current()),
                  let orientation = StylusScreenOrientation(rawValue: raw)
            else {
                throw CommandError
                    .executionFailed("Cannot determine interface orientation; observe after rotating before retrying")
            }
            let bounds = UIScreen.main.fixedCoordinateSpace.bounds
            return StylusScreen(width: Double(bounds.width), height: Double(bounds.height), orientation: orientation)
        }
    #endif
}

#if canImport(XCTest) && os(iOS) && targetEnvironment(simulator)
    /// The same private XCTest record and exception bridge as pinch; no public zero-length hover.
    @MainActor
    private enum MouseHoverSynthesis {
        static func perform(plan: MouseHoverPlan, orientation: Int) throws {
            try catchingObjCException {
                guard let pathClass = NSClassFromString("XCPointerEventPath"),
                      let recordClass = NSClassFromString("XCSynthesizedEventRecord")
                else { throw CommandError.executionFailed("XCTest mouse hover synthesis is unavailable") }
                let pathInit = NSSelectorFromString("initForMouseEventsAtLocation:")
                let move = NSSelectorFromString("moveMouseToPoint:atOffset:duration:")
                let recordInit = NSSelectorFromString("initWithName:interfaceOrientation:")
                let add = NSSelectorFromString("addPointerEventPath:")
                let synthesize = NSSelectorFromString("synthesizeWithError:")
                guard let pathMethod = class_getInstanceMethod(pathClass, pathInit),
                      let moveMethod = class_getInstanceMethod(pathClass, move),
                      let recordMethod = class_getInstanceMethod(recordClass, recordInit),
                      let addMethod = class_getInstanceMethod(recordClass, add),
                      let synthMethod = class_getInstanceMethod(recordClass, synthesize),
                      let pathAllocation = class_createInstance(pathClass, 0),
                      let recordAllocation = class_createInstance(recordClass, 0)
                else { throw CommandError.executionFailed("XCTest mouse hover selectors are unavailable") }
                typealias InitPath = @convention(c) (AnyObject, Selector, CGPoint) -> AnyObject
                typealias MovePath = @convention(c) (AnyObject, Selector, CGPoint, Double, Double) -> Void
                typealias InitRecord = @convention(c) (AnyObject, Selector, NSString, Int) -> AnyObject
                typealias AddPath = @convention(c) (AnyObject, Selector, AnyObject) -> Void
                typealias Synthesize = @convention(c) (
                    AnyObject,
                    Selector,
                    AutoreleasingUnsafeMutablePointer<NSError?>
                )
                    -> Bool
                let path = unsafeBitCast(method_getImplementation(pathMethod), to: InitPath.self)(
                    pathAllocation as AnyObject, pathInit, CGPoint(x: plan.start.x, y: plan.start.y)
                )
                let movePath = unsafeBitCast(method_getImplementation(moveMethod), to: MovePath.self)
                for p in plan.moves {
                    movePath(path, move, CGPoint(x: p.x, y: p.y), p.offset, p.duration)
                }
                let record = unsafeBitCast(method_getImplementation(recordMethod), to: InitRecord.self)(
                    recordAllocation as AnyObject, recordInit, "AutoMobile mouse hover", orientation
                )
                unsafeBitCast(method_getImplementation(addMethod), to: AddPath.self)(record, add, path)
                var error: NSError?
                guard unsafeBitCast(method_getImplementation(synthMethod), to: Synthesize.self)(
                    record,
                    synthesize,
                    &error
                ) else {
                    throw CommandError.executionFailed(error?.localizedDescription ?? "Mouse hover synthesis failed")
                }
            }
        }
    }
#endif
