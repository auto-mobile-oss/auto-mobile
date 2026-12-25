@testable import CtrlProxy
import Foundation
import XCTest

private final class FakeStylusProcess: StylusDigitizerProcess, @unchecked Sendable {
    private let lock = NSLock()
    private var running = true
    private var replies: [String]
    private var sent: [String?] = []
    private var timeouts: [Int] = []
    private let dieOnRead: Bool
    private let timedOut: Bool

    init(_ replies: [String], dieOnRead: Bool = false, timedOut: Bool = false) {
        self.replies = replies; self.dieOnRead = dieOnRead; self.timedOut = timedOut
    }

    var isRunning: Bool { lock.withLock { running } }
    var commands: [String?] { lock.withLock { sent } }
    var deadlines: [Int] { lock.withLock { timeouts } }
    func close() { lock.withLock { running = false } }
    func exchange(line: String?, timeoutMs: Int) async throws -> String {
        try lock.withLock {
            sent.append(line); timeouts.append(timeoutMs)
            if dieOnRead { running = false; throw CommandError.executionFailed("pipe EOF") }
            if timedOut { throw CommandError.executionFailed("Stylus helper reply timed out") }
            guard running, !replies.isEmpty else { throw CommandError.executionFailed("pipe EOF") }
            return replies.removeFirst()
        }
    }
}

private final class FakeStylusSpawner: @unchecked Sendable {
    private let lock = NSLock()
    private var children: [FakeStylusProcess]
    init(_ children: [FakeStylusProcess]) { self.children = children }
    func spawn() throws -> any StylusDigitizerProcess {
        try lock.withLock {
            guard !children.isEmpty else { throw CommandError.executionFailed("helper missing") }
            return children.removeFirst()
        }
    }
}

@MainActor
final class StylusDigitizerTests: XCTestCase {
    private func stroke() throws -> [StylusSample] {
        try StylusStrokePlan.tap(
            x: 1,
            y: 2,
            holdMs: 40,
            stylus: StylusOptions(),
            screen: StylusScreen(width: 100, height: 200, orientation: .portrait)
        )
    }

    func testLazyReadyHandshakeAndOKReplyWithBoundedTimeout() async throws {
        let process = FakeStylusProcess(["ready", "ok", "ok"])
        let spawner = FakeStylusSpawner([process])
        let client = HelperStylusDigitizer(spawn: { try spawner.spawn() })
        XCTAssertEqual(process.commands.count, 0)
        try await client.perform(stroke: stroke())
        try await client.perform(stroke: stroke())
        XCTAssertEqual(process.commands.count, 3)
        XCTAssertNil(process.commands[0])
        let decoded = try JSONDecoder().decode([StylusSample].self, from: Data(XCTUnwrap(process.commands[1]).utf8))
        XCTAssertEqual(decoded, try stroke())
        XCTAssertEqual(process.deadlines, [5000, 5040, 5040])
        await client.shutdown()
        XCTAssertFalse(process.isRunning)
    }

    func testErrorReplyClosesHelperAndDoesNotReplayStroke() async throws {
        let process = FakeStylusProcess(["ready", "error dispatch refused"])
        let client = HelperStylusDigitizer(spawn: { process })
        do { try await client.perform(stroke: stroke()); XCTFail("must fail") }
        catch { XCTAssertTrue(error.localizedDescription.contains("dispatch refused")) }
        XCTAssertEqual(process.commands.count, 2)
        XCTAssertFalse(process.isRunning)
    }

    func testDeadHelperIsRespawnedBeforeNextStroke() async throws {
        let first = FakeStylusProcess(["ready", "ok"])
        let second = FakeStylusProcess(["ready", "ok"])
        let spawner = FakeStylusSpawner([first, second])
        let client = HelperStylusDigitizer(spawn: { try spawner.spawn() })
        try await client.perform(stroke: stroke())
        first.close()
        try await client.perform(stroke: stroke())
        XCTAssertEqual(second.commands.count, 2)
        await client.shutdown()
    }

    func testMissingHelperIsCapabilityError() async throws {
        let client = HelperStylusDigitizer(spawn: {
            throw CommandError.executionFailed("Apple Pencil input needs the iOS simulator stylus helper")
        })
        do { try await client.perform(stroke: stroke()); XCTFail("must fail") }
        catch { XCTAssertTrue(error.localizedDescription.contains("iOS simulator stylus helper")) }
    }

    func testConcurrentStrokesShareOneHandshakeAndKeepRepliesInOrder() async throws {
        let process = FakeStylusProcess(["ready", "ok", "ok"])
        let spawner = FakeStylusSpawner([process])
        let client = HelperStylusDigitizer(spawn: { try spawner.spawn() })
        let samples = try stroke()
        async let first: Void = client.perform(stroke: samples)
        async let second: Void = client.perform(stroke: samples)
        try await first; try await second
        XCTAssertEqual(process.commands.count, 3)
        await client.shutdown()
    }

    func testHandshakeTimeoutClosesChildWithoutSendingInput() async throws {
        let child = FakeStylusProcess([], timedOut: true)
        let client = HelperStylusDigitizer(spawn: { child })
        do { try await client.perform(stroke: stroke()); XCTFail("must time out") }
        catch { XCTAssertTrue(error.localizedDescription.contains("timed out")) }
        XCTAssertEqual(child.deadlines, [5000])
        XCTAssertEqual(child.commands.count, 1)
        XCTAssertFalse(child.isRunning)
    }

    func testStartupErrorIsReportedBeforeAnyStroke() async throws {
        let child = FakeStylusProcess(["error virtual service unavailable"])
        let client = HelperStylusDigitizer(spawn: { child })
        do { try await client.perform(stroke: stroke()); XCTFail("must fail") }
        catch { XCTAssertTrue(error.localizedDescription.contains("virtual service unavailable")) }
        XCTAssertEqual(child.commands.count, 1)
        XCTAssertFalse(child.isRunning)
    }

    func testHandshakeDeathRespawnsOnce() async throws {
        let first = FakeStylusProcess([], dieOnRead: true)
        let second = FakeStylusProcess(["ready", "ok"])
        let spawner = FakeStylusSpawner([first, second])
        let client = HelperStylusDigitizer(spawn: { try spawner.spawn() })
        try await client.perform(stroke: stroke())
        XCTAssertEqual(first.commands.count, 1)
        XCTAssertEqual(second.commands.count, 2)
        await client.shutdown()
    }

    func testShutdownAllowsAFreshRunnerLifecycle() async throws {
        let first = FakeStylusProcess(["ready", "ok"])
        let second = FakeStylusProcess(["ready", "ok"])
        let spawner = FakeStylusSpawner([first, second])
        let client = HelperStylusDigitizer(spawn: { try spawner.spawn() })
        try await client.perform(stroke: stroke())
        await client.shutdown()
        try await client.perform(stroke: stroke())
        XCTAssertFalse(first.isRunning)
        XCTAssertEqual(second.commands.count, 2)
        await client.shutdown()
    }
}
