import AppKit
import SwiftUI
import TokleakBarCore

@main
struct TokleakBarApp: App {
    @StateObject private var model = AppModel()

    var body: some Scene {
        MenuBarExtra {
            PopoverView(model: model, store: model.store)
        } label: {
            MenuBarText(store: model.store)
        }
        .menuBarExtraStyle(.window)
    }
}

struct MenuBarText: View {
    @ObservedObject var store: Store

    var body: some View {
        let label = store.label
        let _ = store.tick
        Text(label.text)
            .monospacedDigit()
            .foregroundStyle(label.tint == .warning ? Color.orange : Color.primary)
    }
}

/// Settings kept in UserDefaults, the path lookup, timers and sleep handling.
@MainActor
final class AppModel: ObservableObject {
    static let pinnedVersion = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.8.0"

    let store: Store
    @Published var paths = ToolPaths(tokleak: nil, node: nil, npx: nil)
    @AppStorage("tokleakPath") var tokleakPath = ""
    /// Off by default. When on, the store asks Anthropic for real plan limits (see Limits.swift).
    @Published var liveLimitsEnabled = UserDefaults.standard.bool(forKey: "liveLimits") {
        didSet {
            UserDefaults.standard.set(liveLimitsEnabled, forKey: "liveLimits")
            applyLiveLimits()
        }
    }

    private var labelTimer: Timer?
    private var tickTimer: Timer?
    private var asleep = false

    init() {
        NSApplication.shared.setActivationPolicy(.accessory)
        let placeholder = TokleakCLI(paths: ToolPaths(tokleak: nil, node: nil, npx: nil), runner: ProcessRunner(), pinnedVersion: Self.pinnedVersion)
        store = Store(client: placeholder)
        store.onNotFound = { [weak self] in
            Task { @MainActor in await self?.lookAgain() }
        }
        applyLiveLimits()
        observeSleep()
        Task { await self.resolvePaths() }
    }

    func resolvePaths() async {
        let resolved = await PathResolver(override: tokleakPath).resolve()
        paths = resolved
        store.setClient(TokleakCLI(paths: resolved, runner: ProcessRunner(pathPrefix: resolved.folders), pinnedVersion: Self.pinnedVersion))
        await store.refreshLabel()
        if let error = store.lastError {
            NSLog("tokleak: %@ (tokleak=%@, node=%@)", error, resolved.tokleak ?? "-", resolved.node ?? "-")
        }
        startTimers()
    }

    private var lookingAgain = false

    /// tokleak vanished (nvm switch, uninstall): resolve the paths again, at most once per backoff.
    func lookAgain() async {
        guard !lookingAgain else { return }
        lookingAgain = true
        defer { lookingAgain = false }
        let resolved = await PathResolver(override: tokleakPath).resolve()
        guard resolved != paths else { return }
        paths = resolved
        store.setClient(TokleakCLI(paths: resolved, runner: ProcessRunner(pathPrefix: resolved.folders), pinnedVersion: Self.pinnedVersion))
        await store.refreshLabel()
    }

    func applyLiveLimits() {
        store.limits = liveLimitsEnabled
            ? LiveClaudeLimits(tokens: KeychainTokenProvider(), http: URLSessionHTTP(), userAgent: "tokleak-bar/\(Self.pinnedVersion)")
            : nil
        Task { await store.refreshLabel() }
    }

    func startTimers() {
        labelTimer?.invalidate()
        tickTimer?.invalidate()
        labelTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.asleep else { return }
                await self.store.refreshLabel()
            }
        }
        tickTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.store.tick += 1 }
        }
    }

    private func observeSleep() {
        let nc = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.asleep = true }
            }
        }
        for name in [NSWorkspace.screensDidWakeNotification, NSWorkspace.sessionDidBecomeActiveNotification] {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.asleep = false
                    await self.store.refreshLabel()
                }
            }
        }
    }

    /// Opens Terminal with the full report for all projects.
    func openFullReport() {
        let command: String
        if let t = paths.tokleak {
            command = "'\(t)' --all"
        } else if let npx = paths.npx {
            command = "'\(npx)' -y tokleak@\(Self.pinnedVersion) --all"
        } else {
            return
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("tokleak-report.command")
        let script = "#!/bin/zsh -l\n\(command)\n"
        do {
            try script.write(to: file, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
            NSWorkspace.shared.open([file], withApplicationAt: URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app"), configuration: NSWorkspace.OpenConfiguration())
        } catch {
            store.lastError = "could not open Terminal"
        }
    }
}
