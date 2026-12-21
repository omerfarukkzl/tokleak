import XCTest
@testable import TokleakBarCore

final class FakeClient: TokleakClient, @unchecked Sendable {
    var usageResult: Result<UsageReport, Error>
    // Store runs some calls in parallel (async let), so recording must be locked.
    private let lock = NSLock()
    private var recorded: [String] = []
    var calls: [String] { lock.lock(); defer { lock.unlock() }; return recorded }

    init(usage: Result<UsageReport, Error>) { usageResult = usage }
    private func record(_ c: String) { lock.lock(); recorded.append(c); lock.unlock() }

    func usage() async throws -> UsageReport { record("usage"); return try usageResult.get() }
    func guardStatus() async throws -> GuardStatusReport {
        record("guardStatus")
        return try TokleakJSON.decode(GuardStatusReport.self, from: Fixture.data("guard-status"))
    }
    func gain() async throws -> GainReport { record("gain"); return try TokleakJSON.decode(GainReport.self, from: Fixture.data("gain-full")) }
    func report24h() async throws -> WasteReport { record("report"); return try TokleakJSON.decode(WasteReport.self, from: Fixture.data("report")) }
    func configSet(_ key: String, _ value: String) async throws { record("set \(key)=\(value)") }
    func installGuards() async throws { record("install") }
}

final class TestClock: @unchecked Sendable {
    var now = iso("2026-12-01T10:05:00.000Z")
    func advance(_ s: TimeInterval) { now = now.addingTimeInterval(s) }
}

extension Store {
    convenience init(client: TokleakClient, clock: TestClock) {
        self.init(client: client, now: { clock.now })
    }
}

@MainActor
final class StoreTests: XCTestCase {
    func usageFixture() throws -> UsageReport { try TokleakJSON.decode(UsageReport.self, from: Fixture.data("usage")) }

    func testRefreshLabelSetsUsage() async throws {
        let store = Store(client: FakeClient(usage: .success(try usageFixture())), clock: TestClock())
        await store.refreshLabel()
        XCTAssertEqual(store.usage?.window?.requests, 67)
        XCTAssertNil(store.lastError)
        XCTAssertEqual(store.label.text, "$1 · 58m")
    }

    func testFailureKeepsLastGoodValue() async throws {
        let client = FakeClient(usage: .success(try usageFixture()))
        let store = Store(client: client, clock: TestClock())
        await store.refreshLabel()
        client.usageResult = .failure(CLIError.timeout)
        await store.refreshLabel()
        XCTAssertEqual(store.usage?.window?.requests, 67)
        XCTAssertNotNil(store.lastError)
        XCTAssertTrue(store.isStale)
    }

    func testPopoverDataIsCachedForFiveMinutes() async throws {
        let client = FakeClient(usage: .success(try usageFixture()))
        let clock = TestClock()
        let store = Store(client: client, clock: clock)
        await store.refreshPopover(force: false)
        clock.advance(60)
        await store.refreshPopover(force: false)
        XCTAssertEqual(client.calls.filter { $0 == "report" }.count, 1)
        clock.advance(5 * 60)
        await store.refreshPopover(force: false)
        XCTAssertEqual(client.calls.filter { $0 == "report" }.count, 2)
        XCTAssertEqual(store.gain?.actions, 51)
        XCTAssertEqual(store.report?.topPatterns.count, 3)
        XCTAssertEqual(store.guards?.installed, false)
    }

    func testNotFoundAsksTheAppToLookAgain() async throws {
        let store = Store(client: FakeClient(usage: .failure(CLIError.notFound)), clock: TestClock())
        var asked = 0
        store.onNotFound = { asked += 1 }
        await store.refreshLabel()
        XCTAssertEqual(asked, 1)
    }

    func testToggleGuardCallsConfigSet() async throws {
        let client = FakeClient(usage: .success(try usageFixture()))
        let store = Store(client: client, clock: TestClock())
        await store.setGuard("trim", enabled: false)
        await store.setThreshold("guards.trim.minTokens", "6000")
        XCTAssertTrue(client.calls.contains("set guards.trim.enabled=false"))
        XCTAssertTrue(client.calls.contains("set guards.trim.minTokens=6000"))
    }

    func testRejectsUnknownGuard() async throws {
        let client = FakeClient(usage: .success(try usageFixture()))
        let store = Store(client: client, clock: TestClock())
        await store.setGuard("../../x", enabled: false)
        XCTAssertFalse(client.calls.contains { $0.hasPrefix("set") })
    }

    func testNotFoundBacksOffForAMinute() async throws {
        let client = FakeClient(usage: .failure(CLIError.notFound))
        let clock = TestClock()
        let store = Store(client: client, clock: clock)
        await store.refreshLabel()
        XCTAssertEqual(store.lastError, "tokleak not found")
        clock.advance(30)
        await store.refreshLabel()
        XCTAssertEqual(client.calls.filter { $0 == "usage" }.count, 1)
        clock.advance(31)
        await store.refreshLabel()
        XCTAssertEqual(client.calls.filter { $0 == "usage" }.count, 2)
    }

    func testIdleLabelWithoutData() {
        let store = Store(client: FakeClient(usage: .failure(CLIError.timeout)), clock: TestClock())
        XCTAssertEqual(store.label.text, "—")
    }
}
