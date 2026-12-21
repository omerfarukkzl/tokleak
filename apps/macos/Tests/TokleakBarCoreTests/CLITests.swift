import XCTest
@testable import TokleakBarCore

final class FakeRunner: CommandRunner, @unchecked Sendable {
    var calls: [[String]] = []
    var reply: Result<Data, Error>

    init(_ reply: Result<Data, Error>) { self.reply = reply }

    func run(_ argv: [String], timeout: TimeInterval) async throws -> Data {
        calls.append(argv)
        return try reply.get()
    }
}

final class CLITests: XCTestCase {
    func testParseCommandV() {
        let p = parseCommandV("/opt/homebrew/bin/tokleak\n/usr/local/bin/node\n")
        XCTAssertEqual(p.tokleak, "/opt/homebrew/bin/tokleak")
        XCTAssertEqual(p.node, "/usr/local/bin/node")
        XCTAssertNil(p.npx)
    }

    func testParseCommandVIgnoresNoise() {
        let p = parseCommandV("Welcome to zsh\n/usr/local/bin/npx\n\n")
        XCTAssertNil(p.tokleak)
        XCTAssertEqual(p.npx, "/usr/local/bin/npx")
    }

    func testOverrideWins() async {
        let r = PathResolver(override: "/custom/tokleak", runner: FakeRunner(.success(Data("/usr/bin/tokleak\n".utf8))))
        let p = await r.resolve()
        XCTAssertEqual(p.tokleak, "/custom/tokleak")
    }

    func testMissingExecutableLeavesNoReaderBehind() async throws {
        // A stale path (nvm switch, uninstall) is retried every minute; blocked pipe readers would pile up
        // until the global queue starves and the app hangs.
        let r = ProcessRunner()
        for _ in 0..<80 {
            do { _ = try await r.run(["/nonexistent/tokleak-\(UUID().uuidString)"], timeout: 2); XCTFail("should throw") }
            catch { XCTAssertEqual(error as? CLIError, .notFound) }
        }
        let done = expectation(description: "a normal run still completes")
        Task {
            let out = try await r.run(["/bin/echo", "ok"], timeout: 3)
            XCTAssertEqual(String(decoding: out, as: UTF8.self), "ok\n")
            done.fulfill()
        }
        await fulfillment(of: [done], timeout: 6)
    }

    func testResolverKeepsToolsFoundWhenAnotherIsMissing() async throws {
        // `command -v a b c` exits 1 when any one is missing; the ones found must still count.
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tokleak-resolve-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let node = dir.appendingPathComponent("node")
        try "#!/bin/sh\n".write(to: node, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: node.path)
        // A login shell may put other folders first, so any node counts; tokleak stays missing.
        let p = await PathResolver(shell: "/bin/zsh", override: nil, runner: ProcessRunner(pathPrefix: [dir.path])).resolve()
        XCTAssertNotNil(p.node)
    }

    func testUsesTokleakWhenFound() async throws {
        let runner = FakeRunner(.success(try Fixture.data("usage")))
        let cli = TokleakCLI(paths: ToolPaths(tokleak: "/bin/tokleak", node: nil, npx: "/bin/npx"), runner: runner, pinnedVersion: "0.8.0")
        let u = try await cli.usage()
        XCTAssertEqual(u.window?.requests, 67)
        XCTAssertEqual(runner.calls, [["/bin/tokleak", "usage", "--json"]])
    }

    func testFallsBackToPinnedNpx() async throws {
        let runner = FakeRunner(.success(try Fixture.data("usage")))
        let cli = TokleakCLI(paths: ToolPaths(tokleak: nil, node: nil, npx: "/bin/npx"), runner: runner, pinnedVersion: "0.8.0")
        _ = try await cli.usage()
        XCTAssertEqual(runner.calls, [["/bin/npx", "-y", "tokleak@0.8.0", "usage", "--json"]])
    }

    func testNotFound() async {
        let cli = TokleakCLI(paths: ToolPaths(tokleak: nil, node: nil, npx: nil), runner: FakeRunner(.success(Data())), pinnedVersion: "0.8.0")
        do {
            _ = try await cli.usage()
            XCTFail("expected notFound")
        } catch let e as CLIError {
            XCTAssertEqual(e, .notFound)
        } catch { XCTFail("\(error)") }
    }

    func testTimeoutPropagates() async {
        let cli = TokleakCLI(paths: ToolPaths(tokleak: "/bin/tokleak", node: nil, npx: nil), runner: FakeRunner(.failure(CLIError.timeout)), pinnedVersion: "0.8.0")
        do {
            _ = try await cli.usage()
            XCTFail("expected timeout")
        } catch let e as CLIError {
            XCTAssertEqual(e, .timeout)
        } catch { XCTFail("\(error)") }
    }

    func testBadJSON() async {
        let cli = TokleakCLI(paths: ToolPaths(tokleak: "/bin/tokleak", node: nil, npx: nil), runner: FakeRunner(.success(Data("nope".utf8))), pinnedVersion: "0.8.0")
        do {
            _ = try await cli.usage()
            XCTFail("expected badJSON")
        } catch let e as CLIError {
            guard case .badJSON = e else { return XCTFail("\(e)") }
        } catch { XCTFail("\(error)") }
    }

    func testConfigSetAndInstallArgs() async throws {
        let runner = FakeRunner(.success(Data()))
        let cli = TokleakCLI(paths: ToolPaths(tokleak: "/bin/tokleak", node: nil, npx: nil), runner: runner, pinnedVersion: "0.8.0")
        try await cli.configSet("guards.trim.enabled", "false")
        try await cli.installGuards()
        _ = try? await cli.report24h()
        XCTAssertEqual(runner.calls[0], ["/bin/tokleak", "config", "set", "guards.trim.enabled", "false"])
        XCTAssertEqual(runner.calls[1], ["/bin/tokleak", "guard", "install", "--statusline"])
        XCTAssertEqual(runner.calls[2], ["/bin/tokleak", "--all", "--since", "24h", "--json"])
    }

    func testProcessRunnerRunsAndTimesOut() async throws {
        let out = try await ProcessRunner().run(["/bin/echo", "hi"], timeout: 5)
        XCTAssertEqual(String(decoding: out, as: UTF8.self), "hi\n")
        do {
            _ = try await ProcessRunner().run(["/bin/sleep", "5"], timeout: 0.3)
            XCTFail("expected timeout")
        } catch let e as CLIError {
            XCTAssertEqual(e, .timeout)
        }
        do {
            _ = try await ProcessRunner().run(["/bin/sh", "-c", "echo boom >&2; exit 3"], timeout: 5)
            XCTFail("expected failure")
        } catch let e as CLIError {
            XCTAssertEqual(e, .failed(code: 3, stderr: "boom"))
        }
    }
}
