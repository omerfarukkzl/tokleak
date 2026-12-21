import XCTest
@testable import TokleakBarCore

struct FakeTokens: TokenProvider {
    var token = "sk-test-SECRET"
    var error: Error?
    func accessToken() throws -> String {
        if let error { throw error }
        return token
    }
}

final class FakeHTTP: HTTPClient, @unchecked Sendable {
    var status = 200
    var body = Data()
    private(set) var seen: [(URL, [String: String])] = []
    func get(_ url: URL, headers: [String: String]) async throws -> (Data, Int) {
        seen.append((url, headers))
        return (body, status)
    }
}

final class CountingLimits: LimitsSource, @unchecked Sendable {
    var count = 0
    var result: Result<LiveLimits, Error> = .success(LiveLimits(fiveHourPercent: 62, weeklyPercent: 19, fiveHourResetsAt: iso("2026-12-01T13:00:00.000Z"), weeklyResetsAt: iso("2026-12-05T08:00:00.000Z")))
    func fetch() async throws -> LiveLimits { count += 1; return try result.get() }
}

final class LimitsTests: XCTestCase {
    func testParsesPercentsAndResets() throws {
        let l = try parseLimits(Fixture.data("limits"))
        XCTAssertEqual(l.fiveHourPercent, 62)
        XCTAssertEqual(l.weeklyPercent, 19)
        XCTAssertEqual(l.fiveHourResetsAt.timeIntervalSince1970, iso("2026-12-01T13:00:00.123Z").timeIntervalSince1970, accuracy: 0.001)
        XCTAssertEqual(l.weeklyResetsAt, iso("2026-12-05T08:00:00.000Z"))
    }

    func testRejectsMissingWindows() {
        XCTAssertThrowsError(try parseLimits(Data("{}".utf8)))
    }

    func testSendsTokenAndBetaHeader() async throws {
        let http = FakeHTTP()
        http.body = try Fixture.data("limits")
        let l = try await LiveClaudeLimits(tokens: FakeTokens(), http: http).fetch()
        XCTAssertEqual(l.fiveHourPercent, 62)
        XCTAssertEqual(http.seen.first?.0.absoluteString, "https://api.anthropic.com/api/oauth/usage")
        XCTAssertEqual(http.seen.first?.1["Authorization"], "Bearer sk-test-SECRET")
        XCTAssertEqual(http.seen.first?.1["anthropic-beta"], "oauth-2025-04-20")
    }

    func testUnauthorizedErrorNeverContainsToken() async throws {
        let http = FakeHTTP()
        http.status = 401
        http.body = Data("{\"error\":\"bad token sk-test-SECRET\"}".utf8)
        do {
            _ = try await LiveClaudeLimits(tokens: FakeTokens(), http: http).fetch()
            XCTFail("expected throw")
        } catch {
            XCTAssertFalse(String(describing: error).contains("sk-test-SECRET"))
            XCTAssertFalse(error.localizedDescription.contains("sk-test-SECRET"))
        }
    }

    func testKeychainPayloadParsing() throws {
        let json = Data(#"{"claudeAiOauth":{"accessToken":"sk-test-SECRET","expiresAt":4102444800000}}"#.utf8)
        XCTAssertEqual(try KeychainTokenProvider.token(from: json, now: iso("2026-12-01T00:00:00.000Z")), "sk-test-SECRET")
        let expired = Data(#"{"claudeAiOauth":{"accessToken":"sk-test-SECRET","expiresAt":1000}}"#.utf8)
        XCTAssertThrowsError(try KeychainTokenProvider.token(from: expired, now: iso("2026-12-01T00:00:00.000Z"))) { e in
            XCTAssertFalse(String(describing: e).contains("sk-test-SECRET"))
        }
        XCTAssertThrowsError(try KeychainTokenProvider.token(from: Data("{}".utf8), now: Date()))
    }
}

@MainActor
final class StoreLimitsTests: XCTestCase {
    func usage() throws -> UsageReport { try TokleakJSON.decode(UsageReport.self, from: Fixture.data("usage")) }

    func testSettingOffNeverFetches() async throws {
        let store = Store(client: FakeClient(usage: .success(try usage())), clock: TestClock())
        await store.refreshLabel()
        XCTAssertNil(store.live)
    }

    func testFetchesAtMostEveryFiveMinutes() async throws {
        let limits = CountingLimits()
        let clock = TestClock()
        let store = Store(client: FakeClient(usage: .success(try usage())), clock: clock)
        store.limits = limits
        await store.refreshLabel()
        clock.advance(60)
        await store.refreshLabel()
        XCTAssertEqual(limits.count, 1)
        XCTAssertEqual(store.live?.fiveHourPercent, 62)
        XCTAssertEqual(store.label.text, "62% · 57m") // clock moved 1 min
        clock.advance(5 * 60)
        await store.refreshLabel()
        XCTAssertEqual(limits.count, 2)
    }

    func testFailureFallsBackToEstimate() async throws {
        let limits = CountingLimits()
        limits.result = .failure(LimitsError.unauthorized)
        let store = Store(client: FakeClient(usage: .success(try usage())), clock: TestClock())
        store.limits = limits
        await store.refreshLabel()
        XCTAssertNil(store.live)
        XCTAssertTrue(store.liveError?.contains("live limits unavailable") ?? false)
        XCTAssertEqual(store.label.text, "$1 · 58m")
    }

    func testLiveErrorStaysUntilAFetchSucceeds() async throws {
        let limits = CountingLimits()
        limits.result = .failure(LimitsError.unauthorized)
        let clock = TestClock()
        let store = Store(client: FakeClient(usage: .success(try usage())), clock: clock)
        store.limits = limits
        await store.refreshLabel()
        clock.advance(30)
        await store.refreshLabel() // CLI succeeds, live fetch skipped by the 5-min TTL
        XCTAssertNotNil(store.liveError)
        limits.result = CountingLimits().result
        clock.advance(5 * 60)
        await store.refreshLabel()
        XCTAssertNil(store.liveError)
        XCTAssertNotNil(store.live)
    }

    func testTurningOffClearsLive() async throws {
        let store = Store(client: FakeClient(usage: .success(try usage())), clock: TestClock())
        store.limits = CountingLimits()
        await store.refreshLabel()
        XCTAssertNotNil(store.live)
        store.limits = nil
        await store.refreshLabel()
        XCTAssertNil(store.live)
    }
}
