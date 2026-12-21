import XCTest
@testable import TokleakBarCore

final class ModelsTests: XCTestCase {
    func testUsageDecodes() throws {
        let u = try TokleakJSON.decode(UsageReport.self, from: Fixture.data("usage"))
        XCTAssertEqual(u.schema, 1)
        XCTAssertEqual(u.window?.requests, 67)
        XCTAssertEqual(u.window?.costUsd ?? 0, 0.9791, accuracy: 1e-9)
        XCTAssertEqual(u.window?.start, iso("2026-12-01T10:00:00.000Z"))
        XCTAssertEqual(u.latest?.ttl, .oneHour)
        XCTAssertEqual(u.latest?.expiresAt, iso("2026-12-01T11:02:20.000Z"))
        XCTAssertEqual(u.latest?.project, "shop-api")
        XCTAssertNil(u.plan.windowPercent)
    }

    func testEmptyUsageDecodes() throws {
        let u = try TokleakJSON.decode(UsageReport.self, from: Fixture.data("usage-empty"))
        XCTAssertNil(u.window)
        XCTAssertNil(u.latest)
        XCTAssertEqual(u.week.requests, 0)
    }

    func testGuardStatusDecodes() throws {
        let g = try TokleakJSON.decode(GuardStatusReport.self, from: Fixture.data("guard-status"))
        XCTAssertEqual(g.user.hooks, [])
        XCTAssertFalse(g.installed)
        XCTAssertEqual(g.config.guards.trim.minTokens, 4000)
        XCTAssertTrue(g.config.guards.resume.enabled)
        XCTAssertEqual(g.config.guards.resume.minUsd, 1)
        XCTAssertEqual(g.config.guards.retry.failures, 3)
        XCTAssertEqual(g.config.plan.id, "none")
        XCTAssertEqual(g.interventions, 0)
    }

    func testGainDecodes() throws {
        let empty = try TokleakJSON.decode(GainReport.self, from: Fixture.data("gain"))
        XCTAssertNil(empty.installedAt)
        XCTAssertEqual(empty.savedUsd, 0)
        let full = try TokleakJSON.decode(GainReport.self, from: Fixture.data("gain-full"))
        XCTAssertEqual(full.savedUsd, 12.0, accuracy: 1e-9)
        XCTAssertEqual(full.actions, 51)
        XCTAssertEqual(full.installedAt, Date(timeIntervalSince1970: 1_765_900_800))
    }

    func testReportDecodes() throws {
        let r = try TokleakJSON.decode(WasteReport.self, from: Fixture.data("report"))
        XCTAssertEqual(r.totals.costUsd ?? 0, 0.9791, accuracy: 1e-9)
        XCTAssertEqual(r.totals.wastedUsd ?? 0, 0.7319, accuracy: 1e-9)
        XCTAssertEqual(r.topPatterns.count, 3)
        XCTAssertEqual(r.topPatterns.first?.pattern, "Bash: npm test")
    }
}
