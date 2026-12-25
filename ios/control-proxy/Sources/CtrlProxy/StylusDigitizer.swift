import Foundation

protocol StylusDigitizer: Sendable {
    func perform(stroke: [StylusSample]) async throws
    func shutdown() async
}

protocol StylusDigitizerProcess: Sendable {
    var isRunning: Bool { get }
    /// nil reads the startup handshake; otherwise writes exactly one command then reads its reply.
    func exchange(line: String?, timeoutMs: Int) async throws -> String
    func close()
}

/// Actor plus a task chain: actor reentrancy must not let a second stroke consume the first reply.
actor HelperStylusDigitizer: StylusDigitizer {
    typealias Factory = @Sendable () throws -> any StylusDigitizerProcess
    private let spawn: Factory
    private var process: (any StylusDigitizerProcess)?
    private var tail: Task<Void, Never>?
    private var generation = 0

    init(spawn: @escaping Factory = { try BundledStylusProcess.spawn() }) {
        self.spawn = spawn
    }

    func perform(stroke: [StylusSample]) async throws {
        let generation = self.generation
        let previous = tail
        let task = Task {
            await previous?.value
            try Task.checkCancellation()
            try await self.transaction(stroke, generation: generation)
        }
        tail = Task { _ = await task.result }
        try await withTaskCancellationHandler {
            try await task.value
        } onCancel: { task.cancel() }
    }

    private func transaction(_ stroke: [StylusSample], generation: Int) async throws {
        guard generation == self.generation
        else { throw CommandError.executionFailed("Stylus digitizer runner has stopped") }
        let data = try JSONEncoder().encode(stroke)
        guard let line = String(data: data, encoding: .utf8) else {
            throw CommandError.executionFailed("Cannot encode stylus stroke")
        }
        // Replace a dead helper before sending a new command. A partially dispatched stroke is
        // never replayed: a lost reply is an indeterminate outcome, not proof that no input landed.
        if process?.isRunning != true {
            process?.close()
            process = nil
            for attempt in 0 ... 1 {
                guard generation == self.generation else { throw CommandError.executionFailed("Stylus runner stopped") }
                let child = try spawn()
                process = child
                do {
                    let reply = try await child.exchange(line: nil, timeoutMs: 5000)
                    guard reply == "ready" else { throw CommandError.executionFailed("Stylus helper: \(reply)") }
                    guard child.isRunning
                    else { throw CommandError.executionFailed("Stylus helper exited before ready") }
                    process = child
                    break
                } catch {
                    let died = !child.isRunning
                    child.close()
                    process = nil
                    if attempt == 1 || !died { throw error }
                }
            }
        }
        guard let process else { throw CommandError.executionFailed("Stylus helper unavailable") }
        guard generation == self.generation else {
            process.close()
            self.process = nil
            throw CommandError.executionFailed("Stylus runner stopped before dispatch")
        }
        do {
            try Task.checkCancellation()
            let duration = stroke.reduce(0) { $0 + $1.delayMs }
            let reply = try await process.exchange(line: line, timeoutMs: duration + 5000)
            guard reply == "ok" else { throw CommandError.executionFailed("Stylus helper: \(reply)") }
        } catch {
            process.close()
            self.process = nil
            throw CommandError
                .executionFailed("Stylus stroke failed; input may have partially run: \(error.localizedDescription)")
        }
    }

    deinit { process?.close() }

    func shutdown() async {
        generation += 1
        // Closing stdin is also safe while a reply is pending; the child exits after its stroke.
        process?.close()
        process = nil
        await tail?.value
    }
}
