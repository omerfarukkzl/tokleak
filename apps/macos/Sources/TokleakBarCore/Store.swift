import Foundation

/// What the store needs from the CLI; `TokleakCLI` is the real one.
public protocol TokleakClient: Sendable {
    func usage() async throws -> UsageReport
    func guardStatus() async throws -> GuardStatusReport
    func gain() async throws -> GainReport
    func report24h() async throws -> WasteReport
    func configSet(_ key: String, _ value: String) async throws
    func installGuards() async throws
}

extension TokleakCLI: TokleakClient {}

/// A source of real plan limits (opt-in). Implemented in Limits.swift.
public protocol LimitsSource: Sendable {
    func fetch() async throws -> LiveLimits
}

/// Holds what the menu bar and popover show, and refreshes it from the CLI.
@MainActor
public final class Store: ObservableObject {
    public static let guardIds = ["resume", "trim", "reread", "retry"]
    static let popoverTTL: TimeInterval = 5 * 60
    static let notFoundBackoff: TimeInterval = 60
    static let liveTTL: TimeInterval = 5 * 60

    @Published public private(set) var usage: UsageReport?
    @Published public private(set) var guards: GuardStatusReport?
    @Published public private(set) var gain: GainReport?
    @Published public private(set) var report: WasteReport?
    @Published public internal(set) var live: LiveLimits?
    @Published public var lastError: String?
    /// Why live limits are not shown; separate from `lastError` so a CLI success does not hide it.
    @Published public private(set) var liveError: String?
    /// Called when tokleak is not found, so the app can look for it again (nvm switch, reinstall).
    public var onNotFound: (() -> Void)?
    /// The last refresh failed; the values shown are older.
    @Published public private(set) var isStale = false
    /// Bumped by the app's countdown timer so the label re-renders without calling the CLI.
    @Published public var tick = 0

    var client: TokleakClient
    let clock: () -> Date
    var popoverFetchedAt: Date?
    var liveFetchedAt: Date?
    /// Set only while the user has live limits turned on; nil means never ask Anthropic.
    public var limits: LimitsSource? {
        didSet { if limits == nil { live = nil; liveFetchedAt = nil; liveError = nil } }
    }
    var blockedUntil: Date?

    public init(client: TokleakClient, now: @escaping () -> Date = Date.init) {
        self.client = client
        self.clock = now
    }

    public func setClient(_ client: TokleakClient) {
        self.client = client
        blockedUntil = nil
        popoverFetchedAt = nil
    }

    public var label: (text: String, tint: CacheTint) { menuBarLabel(usage: usage, live: live, now: clock()) }

    public func refreshLabel() async {
        if let until = blockedUntil, clock() < until { return }
        do {
            usage = try await client.usage()
            ok()
        } catch {
            fail(error)
        }
        await refreshLive()
    }

    /// At most once per 5 minutes. The app's timers stop while the screen sleeps, so this does too.
    func refreshLive() async {
        guard let limits else { live = nil; liveError = nil; return }
        if let at = liveFetchedAt, clock().timeIntervalSince(at) < Self.liveTTL { return }
        liveFetchedAt = clock()
        do {
            live = try await limits.fetch()
            liveError = nil
        } catch {
            live = nil
            let reason = (error as? LimitsError)?.description ?? "request failed"
            liveError = "live limits unavailable: \(reason)"
        }
    }

    public func refreshPopover(force: Bool) async {
        if !force, let at = popoverFetchedAt, clock().timeIntervalSince(at) < Self.popoverTTL { return }
        if let until = blockedUntil, clock() < until { return }
        do {
            async let g = client.guardStatus()
            async let n = client.gain()
            async let r = client.report24h()
            (guards, gain, report) = try await (g, n, r)
            popoverFetchedAt = clock()
            ok()
        } catch {
            fail(error)
        }
    }

    public func setGuard(_ id: String, enabled: Bool) async {
        guard Self.guardIds.contains(id) else { return }
        await set("guards.\(id).enabled", enabled ? "true" : "false")
    }

    public func setThreshold(_ key: String, _ value: String) async {
        await set(key, value)
    }

    public func installGuards() async {
        do {
            try await client.installGuards()
            await refreshPopover(force: true)
        } catch {
            fail(error)
        }
    }

    func set(_ key: String, _ value: String) async {
        do {
            try await client.configSet(key, value)
            guards = try? await client.guardStatus()
            ok()
        } catch {
            fail(error)
        }
    }

    func ok() {
        lastError = nil
        isStale = false
        blockedUntil = nil
    }

    func fail(_ error: Error) {
        isStale = usage != nil || guards != nil
        switch error {
        case CLIError.notFound:
            lastError = "tokleak not found"
            blockedUntil = clock().addingTimeInterval(Self.notFoundBackoff)
            onNotFound?()
        case CLIError.timeout:
            lastError = "tokleak took too long"
        case let CLIError.failed(_, stderr):
            lastError = stderr.isEmpty ? "tokleak failed" : String(stderr.prefix(200))
        case CLIError.badJSON:
            lastError = "unexpected output from tokleak (version mismatch?)"
        default:
            lastError = String(describing: error)
        }
    }
}
