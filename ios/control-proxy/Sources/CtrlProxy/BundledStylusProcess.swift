import Foundation
#if targetEnvironment(simulator) && os(iOS)
    import Darwin

    /// Blocking pipe IO stays on a dedicated queue, away from the main actor and cooperative pool.
    /// The lock protects close versus an in-flight exchange during runner teardown.
    final class BundledStylusProcess: StylusDigitizerProcess, @unchecked Sendable {
        private let pid: pid_t
        private let input: Int32
        private let output: Int32
        private let queue = DispatchQueue(label: "automobile.stylus.pipe")
        private let lock = NSLock()
        private var closed = false
        private var reaped = false

        private init(pid: pid_t, input: Int32, output: Int32) {
            self.pid = pid; self.input = input; self.output = output
            // Broken helper pipes must fail the stroke rather than terminate the runner.
            _ = fcntl(input, F_SETNOSIGPIPE, 1)
            _ = fcntl(input, F_SETFL, O_NONBLOCK)
            _ = fcntl(output, F_SETFL, O_NONBLOCK)
        }

        static func spawn() throws -> any StylusDigitizerProcess {
            let bundle = Bundle(for: StylusBundleAnchor.self)
            guard let path = bundle.url(forResource: "automobile-stylus-digitizer", withExtension: nil)?.path,
                  FileManager.default.isExecutableFile(atPath: path)
            else {
                throw CommandError
                    .executionFailed(
                        "Apple Pencil input needs the iOS simulator stylus helper; rebuild the CtrlProxy runner"
                    )
            }
            var toChild: [Int32] = [0, 0], fromChild: [Int32] = [0, 0]
            guard pipe(&toChild) == 0 else { throw pipeError() }
            guard pipe(&fromChild) == 0 else {
                Darwin.close(toChild[0]); Darwin.close(toChild[1]); throw pipeError()
            }
            var keepPipes = false
            defer {
                Darwin.close(toChild[0]); Darwin.close(fromChild[1])
                if !keepPipes { Darwin.close(toChild[1]); Darwin.close(fromChild[0]) }
            }
            for fd in toChild + fromChild {
                _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
            }
            var actions: posix_spawn_file_actions_t?
            guard posix_spawn_file_actions_init(&actions) == 0 else { throw pipeError() }
            defer { posix_spawn_file_actions_destroy(&actions) }
            guard posix_spawn_file_actions_adddup2(&actions, toChild[0], STDIN_FILENO) == 0,
                  posix_spawn_file_actions_adddup2(&actions, fromChild[1], STDOUT_FILENO) == 0
            else { throw pipeError() }
            let argv = [strdup(path), nil]
            let env = ProcessInfo.processInfo.environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
            defer { for p in argv + env {
                free(p)
            } }
            var child: pid_t = 0
            let result = try argv.withUnsafeBufferPointer { args in
                try env.withUnsafeBufferPointer { environment in
                    guard let argsBase = args.baseAddress,
                          let envBase = environment.baseAddress else { throw pipeError() }
                    return posix_spawn(
                        &child,
                        path,
                        &actions,
                        nil,
                        UnsafeMutablePointer(mutating: argsBase),
                        UnsafeMutablePointer(mutating: envBase)
                    )
                }
            }
            guard result == 0
            else { throw CommandError.executionFailed("Cannot spawn simulator stylus helper (errno \(result))") }
            keepPipes = true
            return BundledStylusProcess(pid: child, input: toChild[1], output: fromChild[0])
        }

        var isRunning: Bool {
            lock.withLock {
                guard !closed, !reaped else { return false }
                var status: Int32 = 0
                let result = waitpid(pid, &status, WNOHANG)
                if result == pid || (result < 0 && errno == ECHILD) { reaped = true }
                return !reaped
            }
        }

        func exchange(line: String?, timeoutMs: Int) async throws -> String {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    do { try continuation.resume(returning: self.blockingExchange(line, timeoutMs: timeoutMs)) }
                    catch { continuation.resume(throwing: error) }
                }
            }
        }

        private func blockingExchange(_ line: String?, timeoutMs: Int) throws -> String {
            let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(max(1, timeoutMs)) * 1_000_000
            if let line {
                let bytes = Array((line + "\n").utf8)
                var offset = 0
                while offset < bytes.count {
                    try wait(input, events: Int16(POLLOUT), deadline: deadline)
                    let byteCount = lock.withLock { () -> Int in
                        guard !closed else { return -1 }
                        return bytes.withUnsafeBytes { Darwin.write(
                            input,
                            $0.baseAddress?.advanced(by: offset),
                            bytes.count - offset
                        ) }
                    }
                    if byteCount < 0 && (errno == EAGAIN || errno == EINTR) { continue }
                    guard byteCount > 0 else { throw Self.pipeError() }
                    offset += byteCount
                }
            }
            var bytes: [UInt8] = []
            while bytes.count < 4096 {
                try wait(output, events: Int16(POLLIN), deadline: deadline)
                var byte: UInt8 = 0
                let byteCount = lock.withLock { closed ? -1 : Darwin.read(output, &byte, 1) }
                if byteCount < 0 && (errno == EAGAIN || errno == EINTR) { continue }
                guard byteCount > 0 else { throw Self.pipeError() }
                if byte == 10 { return String(decoding: bytes, as: UTF8.self) }
                bytes.append(byte)
            }
            throw CommandError.executionFailed("Stylus helper reply exceeds 4096 bytes")
        }

        private func wait(_ fd: Int32, events: Int16, deadline: UInt64) throws {
            while true {
                guard lock.withLock({ !closed }) else { throw Self.pipeError() }
                let now = DispatchTime.now().uptimeNanoseconds
                guard now < deadline else { throw CommandError.executionFailed("Stylus helper reply timed out") }
                var descriptor = pollfd(fd: fd, events: events, revents: 0)
                // Short polls let shutdown interrupt a read without closing/reusing an active fd.
                let result = poll(&descriptor, 1, Int32(min(100, (deadline - now) / 1_000_000 + 1)))
                if result < 0, errno == EINTR { continue }
                if result == 0 { continue }
                guard result > 0, descriptor.revents & events != 0 else { throw Self.pipeError() }
                return
            }
        }

        func close() {
            let shouldClose = lock.withLock {
                if closed { return false }; closed = true; return true
            }
            guard shouldClose else { return }
            Darwin.close(input) // EOF asks the helper to remove its virtual service and exit.
            // Reap off the main thread. A stuck child must not outlive runner shutdown.
            let child = pid, readFD = output
            let alreadyReaped = lock.withLock { reaped }
            queue.async {
                Darwin.close(readFD)
                var status: Int32 = 0
                if !alreadyReaped, waitpid(child, &status, WNOHANG) == 0 { _ = kill(child, SIGTERM); _ = waitpid(
                    child,
                    &status,
                    0
                ) }
            }
        }

        deinit { close() }
        private static func pipeError() -> CommandError { .executionFailed("Stylus helper pipe closed or failed") }
    }

    private final class StylusBundleAnchor: NSObject {}
#else
    enum BundledStylusProcess {
        static func spawn() throws -> any StylusDigitizerProcess {
            throw CommandError
                .executionFailed(
                    "Apple Pencil input is supported only on the iOS simulator; physical iOS devices are unsupported"
                )
        }
    }
#endif
