import Foundation

public enum CLIError: Error, Equatable, Sendable {
    case notFound
    case timeout
    case failed(code: Int32, stderr: String)
    case badJSON(String)
}

public protocol CommandRunner: Sendable {
    func run(_ argv: [String], timeout: TimeInterval) async throws -> Data
}

/// Runs a program and returns its stdout. Kills it after `timeout` seconds.
public struct ProcessRunner: CommandRunner {
    /// Folders put in front of PATH: an app started from Finder does not get the shell's PATH,
    /// and `tokleak` starts with `#!/usr/bin/env node`.
    public var pathPrefix: [String]

    public init(pathPrefix: [String] = []) { self.pathPrefix = pathPrefix }

    public func run(_ argv: [String], timeout: TimeInterval) async throws -> Data {
        guard let exe = argv.first else { throw CLIError.notFound }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = Array(argv.dropFirst())
        var env = ProcessInfo.processInfo.environment
        let path = (pathPrefix + [env["PATH"] ?? "/usr/bin:/bin"]).joined(separator: ":")
        env["PATH"] = path
        p.environment = env
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        p.standardInput = FileHandle.nullDevice

        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            let state = RunState()
            let group = DispatchGroup()
            p.terminationHandler = { proc in
                group.notify(queue: .global()) {
                    guard state.finish() else { return }
                    if proc.terminationStatus == 0 {
                        cont.resume(returning: state.stdout)
                    } else {
                        let msg = String(decoding: state.stderr, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                        cont.resume(throwing: CLIError.failed(code: proc.terminationStatus, stderr: msg))
                    }
                }
            }
            // Enter before run() so a fast exit cannot notify before the readers are counted.
            group.enter()
            group.enter()
            do {
                try p.run()
            } catch {
                // Nothing was started: don't leave readers blocked on pipes nobody will close.
                group.leave()
                group.leave()
                try? out.fileHandleForWriting.close()
                try? err.fileHandleForWriting.close()
                _ = state.finish()
                cont.resume(throwing: CLIError.notFound)
                return
            }
            DispatchQueue.global().async { state.stdout = out.fileHandleForReading.readDataToEndOfFile(); group.leave() }
            DispatchQueue.global().async { state.stderr = err.fileHandleForReading.readDataToEndOfFile(); group.leave() }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                guard p.isRunning, state.finish() else { return }
                p.terminate()
                cont.resume(throwing: CLIError.timeout)
            }
        }
    }
}

/// Makes sure the continuation is resumed once, whichever of exit and timeout comes first.
private final class RunState: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    /// Each written by one reader before the group is notified, read after.
    var stdout = Data()
    var stderr = Data()

    func finish() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

/// The tokleak commands the app uses. Uses `tokleak` when found, else `npx -y tokleak@<pinned>`.
public final class TokleakCLI: Sendable {
    public static let timeout: TimeInterval = 10

    let paths: ToolPaths
    let runner: CommandRunner
    let pinnedVersion: String

    public init(paths: ToolPaths, runner: CommandRunner, pinnedVersion: String) {
        self.paths = paths
        self.runner = runner
        self.pinnedVersion = pinnedVersion
    }

    func argv(_ args: [String]) throws -> [String] {
        if let t = paths.tokleak { return [t] + args }
        if let npx = paths.npx { return [npx, "-y", "tokleak@\(pinnedVersion)"] + args }
        throw CLIError.notFound
    }

    func run(_ args: [String]) async throws -> Data {
        try await runner.run(try argv(args), timeout: Self.timeout)
    }

    func json<T: Decodable>(_ type: T.Type, _ args: [String]) async throws -> T {
        let data = try await run(args)
        do {
            return try TokleakJSON.decode(type, from: data)
        } catch {
            throw CLIError.badJSON(String(describing: error))
        }
    }

    public func usage() async throws -> UsageReport { try await json(UsageReport.self, ["usage", "--json"]) }
    public func guardStatus() async throws -> GuardStatusReport { try await json(GuardStatusReport.self, ["guard", "status", "--json"]) }
    public func gain() async throws -> GainReport { try await json(GainReport.self, ["gain", "--json"]) }
    /// All projects: the app has no current directory.
    public func report24h() async throws -> WasteReport { try await json(WasteReport.self, ["--all", "--since", "24h", "--json"]) }
    public func configSet(_ key: String, _ value: String) async throws { _ = try await run(["config", "set", key, value]) }
    public func installGuards() async throws { _ = try await run(["guard", "install", "--statusline"]) }
}
