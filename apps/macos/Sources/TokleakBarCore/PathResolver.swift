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
/// get the shell PATH (nvm, volta, Homebrew). Tries the login shell, then an interactive one (nvm and
/// fnm set PATH in ~/.zshrc), then well-known folders. Caches the answer.
public actor PathResolver {
    let shell: String
    let override: String?
    let runner: CommandRunner
    let home: String
    var cached: ToolPaths?

    public init(
        shell: String = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh",
        override: String?,
        runner: CommandRunner = ProcessRunner(),
        home: String = NSHomeDirectory()
    ) {
        self.shell = shell
        self.override = override?.isEmpty == true ? nil : override
        self.runner = runner
        self.home = home
    }

    public func resolve() async -> ToolPaths {
        if let cached { return cached }
        var paths = await ask(["-lc"])
        if paths.tokleak == nil || paths.node == nil { paths = fill(paths, from: await ask(["-ilc"])) }
        if paths.tokleak == nil || paths.node == nil { paths = fill(paths, from: probe()) }
        if let override { paths.tokleak = override }
        cached = paths
        return paths
    }

    private func ask(_ flags: [String]) async -> ToolPaths {
        // `command -v` exits 1 when any tool is missing; `; true` keeps the ones it found.
        let out = (try? await runner.run([shell] + flags + ["command -v tokleak node npx; true"], timeout: 5)) ?? Data()
        return parseCommandV(String(decoding: out, as: UTF8.self))
    }

    private func fill(_ a: ToolPaths, from b: ToolPaths) -> ToolPaths {
        ToolPaths(tokleak: a.tokleak ?? b.tokleak, node: a.node ?? b.node, npx: a.npx ?? b.npx)
    }

    /// Folders Node version managers and Homebrew install into; the newest nvm version first.
    private func probe() -> ToolPaths {
        let fm = FileManager.default
        var dirs = ["\(home)/.volta/bin", "\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        let nvm = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvm) {
            dirs.insert(contentsOf: versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }.map { "\(nvm)/\($0)/bin" }, at: 0)
        }
        func find(_ name: String) -> String? {
            dirs.map { "\($0)/\(name)" }.first { fm.isExecutableFile(atPath: $0) }
        }
        return ToolPaths(tokleak: find("tokleak"), node: find("node"), npx: find("npx"))
    }
}
