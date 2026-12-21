import Foundation

public struct ToolPaths: Sendable, Equatable {
    public var tokleak: String?
    public var node: String?
    public var npx: String?

    public init(tokleak: String?, node: String?, npx: String?) {
        self.tokleak = tokleak
        self.node = node
        self.npx = npx
    }

    /// Folders of the tools found, for PATH (so `#!/usr/bin/env node` works).
    public var folders: [String] {
        var seen: [String] = []
        for p in [tokleak, node, npx].compactMap({ $0 }) {
            let dir = (p as NSString).deletingLastPathComponent
            if !seen.contains(dir) { seen.append(dir) }
        }
        return seen
    }
}

/// Reads `command -v tokleak node npx` output: one absolute path per tool found.
public func parseCommandV(_ output: String) -> ToolPaths {
    var paths = ToolPaths(tokleak: nil, node: nil, npx: nil)
    for line in output.split(separator: "\n").map({ $0.trimmingCharacters(in: .whitespaces) }) where line.hasPrefix("/") {
        switch (line as NSString).lastPathComponent {
        case "tokleak": paths.tokleak = line
        case "node": paths.node = line
        case "npx": paths.npx = line
        default: break
        }
    }
    return paths
}

/// Finds tokleak, node and npx the way the user's shell does: an app started from Finder does not
/// get the shell PATH (nvm, volta, Homebrew). Runs the login shell once and caches the answer.
public actor PathResolver {
    let shell: String
    let override: String?
    let runner: CommandRunner
    var cached: ToolPaths?

    public init(shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh", override: String?, runner: CommandRunner = ProcessRunner()) {
        self.shell = shell
        self.override = override?.isEmpty == true ? nil : override
        self.runner = runner
    }

    public func resolve() async -> ToolPaths {
        if let cached { return cached }
        // `command -v` exits 1 when any tool is missing; `; true` keeps the ones it found.
        let out = (try? await runner.run([shell, "-lc", "command -v tokleak node npx; true"], timeout: 5)) ?? Data()
        var paths = parseCommandV(String(decoding: out, as: UTF8.self))
        if let override { paths.tokleak = override }
        cached = paths
        return paths
    }
}
