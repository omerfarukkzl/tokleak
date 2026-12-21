import XCTest
@testable import TokleakBarCore

final class LabelTests: XCTestCase {
    let now = iso("2026-12-01T12:00:00.000Z")

    func usage(cost: Double?, expiresIn seconds: Double?, ttl: CacheTTL = .fiveMinutes) -> UsageReport {
        let window = cost.map {
            UsageReport.Window(start: now.addingTimeInterval(-3600), end: now.addingTimeInterval(4 * 3600), costUsd: $0, requests: 3)
        }
        let latest = seconds.map {
            UsageReport.Latest(sessionId: "s", project: nil, lastResponseAt: now, ttl: ttl, expiresAt: now.addingTimeInterval($0), cacheSecondsLeft: max(0, $0), contextTokens: 1000)
        }
        return UsageReport(schema: 1, now: now, window: window, week: .init(start: now, costUsd: 0, requests: 0), latest: latest, plan: .init(id: "none", budgetUsd: 0, windowPercent: nil))
    }

    func testCostAndCache() {
        let l = menuBarLabel(usage: usage(cost: 12.4, expiresIn: 170), live: nil, now: now)
        XCTAssertEqual(l.text, "$12 · 3m")
        XCTAssertEqual(l.tint, .normal)
    }

    func testWarningInLastFifthOfTTL() {
        let l = menuBarLabel(usage: usage(cost: 12.4, expiresIn: 50), live: nil, now: now)
        XCTAssertEqual(l.text, "$12 · 1m")
        XCTAssertEqual(l.tint, .warning)
    }

    func testExpiredCacheIsHidden() {
        XCTAssertEqual(menuBarLabel(usage: usage(cost: 12.4, expiresIn: -10), live: nil, now: now).text, "$12")
        XCTAssertEqual(menuBarLabel(usage: usage(cost: 12.4, expiresIn: 0), live: nil, now: now).text, "$12")
    }

    func testOneHourCache() {
        let l = menuBarLabel(usage: usage(cost: 12.4, expiresIn: 1200, ttl: .oneHour), live: nil, now: now)
        XCTAssertEqual(l.text, "$12 · 20m")
        XCTAssertEqual(l.tint, .normal)
        XCTAssertEqual(menuBarLabel(usage: usage(cost: 1, expiresIn: 600, ttl: .oneHour), live: nil, now: now).tint, .warning)
    }

    func testLiveLimitsShowPercent() {
        let live = LiveLimits(fiveHourPercent: 62, weeklyPercent: 31, fiveHourResetsAt: now, weeklyResetsAt: now)
        XCTAssertEqual(menuBarLabel(usage: usage(cost: 12.4, expiresIn: 170), live: live, now: now).text, "62% · 3m")
        XCTAssertEqual(menuBarLabel(usage: nil, live: live, now: now).text, "62%")
    }

    func testIdle() {
        XCTAssertEqual(menuBarLabel(usage: nil, live: nil, now: now).text, "—")
        XCTAssertEqual(menuBarLabel(usage: usage(cost: nil, expiresIn: nil), live: nil, now: now).text, "—")
    }

    func testIdleWindowButWarmCache() {
        XCTAssertEqual(menuBarLabel(usage: usage(cost: nil, expiresIn: 170), live: nil, now: now).text, "— · 3m")
    }
}
