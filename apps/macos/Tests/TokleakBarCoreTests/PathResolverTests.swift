import XCTest
@testable import TokleakBarCore

struct ScriptedRunner: CommandRunner {
    let answer: @Sendable ([String]) -> String
    func run(_ argv: [String], timeout: TimeInterval) async throws -> Data { Data(answer(argv).utf8) }
}

final class PathResolverTests: XCTestCase {
    func testFallsBackToInteractiveShellForNvm() async {
        // nvm and fnm write to ~/.zshrc, which `zsh -l` does not read.
        let runner = ScriptedRunner { argv in
            argv.contains("-ilc") ? "/Users/x/.nvm/versions/node/v22.1.0/bin/tokleak\n/Users/x/.nvm/versions/node/v22.1.0/bin/node\n" : "/opt/homebrew/bin/npx\n"
        }
        let p = await PathResolver(shell: "/bin/zsh", override: nil, runner: runner, home: "/nonexistent").resolve()
        XCTAssertEqual(p.tokleak, "/Users/x/.nvm/versions/node/v22.1.0/bin/tokleak")
        XCTAssertEqual(p.node, "/Users/x/.nvm/versions/node/v22.1.0/bin/node")
        XCTAssertEqual(p.npx, "/opt/homebrew/bin/npx")
    }

    func testProbesKnownFoldersWhenShellsFindNothing() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("tokleak-home-\(UUID().uuidString)")
        let bin = home.appendingPathComponent(".volta/bin")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        for name in ["tokleak", "node"] {
            let f = bin.appendingPathComponent(name)
            try "#!/bin/sh\n".write(to: f, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: f.path)
        }
        let p = await PathResolver(shell: "/bin/zsh", override: nil, runner: ScriptedRunner { _ in "" }, home: home.path).resolve()
        XCTAssertEqual(p.tokleak, bin.appendingPathComponent("tokleak").path)
        XCTAssertEqual(p.node, bin.appendingPathComponent("node").path)
    }
}
