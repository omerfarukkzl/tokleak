import Foundation

/// Decoding for the tokleak CLI's JSON (docs/JSON.md): ISO 8601 dates with or without fractions.
public enum TokleakJSON {
    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            if let ms = try? c.decode(Double.self) { return Date(timeIntervalSince1970: ms / 1000) }
            let s = try c.decode(String.self)
            if let date = isoFractional.date(from: s) ?? isoPlain.date(from: s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "bad date \(s)")
        }
        return try d.decode(type, from: data)
    }

    nonisolated(unsafe) private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    nonisolated(unsafe) private static let isoPlain = ISO8601DateFormatter()
}

public enum CacheTTL: String, Decodable, Sendable {
    case fiveMinutes = "5m"
    case oneHour = "1h"

    public var seconds: TimeInterval { self == .oneHour ? 3600 : 300 }
}

/// `tokleak usage --json`
public struct UsageReport: Decodable, Sendable {
    public struct Window: Decodable, Sendable {
        public var start: Date
        public var end: Date
        public var costUsd: Double
        public var requests: Int
    }

    public struct Week: Decodable, Sendable {
        public var start: Date
        public var costUsd: Double
        public var requests: Int
    }

    public struct Latest: Decodable, Sendable {
        public var sessionId: String
        public var project: String?
        public var lastResponseAt: Date
        public var ttl: CacheTTL
        public var expiresAt: Date
        public var cacheSecondsLeft: Double
        public var contextTokens: Int
    }

    public struct Plan: Decodable, Sendable {
        /// Kept as a string so a plan id added later does not break decoding.
        public var id: String
        public var budgetUsd: Double
        public var windowPercent: Int?
    }

    public var schema: Int
    public var now: Date
    public var window: Window?
    public var week: Week
    public var latest: Latest?
    public var plan: Plan
}

/// `tokleak guard status --json`
public struct GuardStatusReport: Decodable, Sendable {
    public struct User: Decodable, Sendable {
        public var file: String
        public var exists: Bool
        public var hooks: [String]
        public var statusline: Bool
    }

    public var user: User
    public var config: TokleakConfig
    public var interventions: Int

    /// Guards count as installed when any tokleak hook is in the user settings.
    public var installed: Bool { !user.hooks.isEmpty }
}

public struct TokleakConfig: Decodable, Sendable {
    public struct Resume: Decodable, Sendable { public var enabled: Bool; public var minUsd: Double; public var minTokens: Int }
    public struct Trim: Decodable, Sendable { public var enabled: Bool; public var minTokens: Int }
    public struct Reread: Decodable, Sendable { public var enabled: Bool; public var minTokens: Int }
    public struct Retry: Decodable, Sendable { public var enabled: Bool; public var failures: Int }
    public struct Guards: Decodable, Sendable {
        public var resume: Resume
        public var trim: Trim
        public var reread: Reread
        public var retry: Retry
    }

    public struct Plan: Decodable, Sendable {
        public var id: String
        public var budgetUsd: Double
    }

    public var guards: Guards
    public var plan: Plan
}

/// `tokleak gain --json`
public struct GainReport: Decodable, Sendable {
    public struct Guard: Decodable, Sendable {
        public var `guard`: String
        public var count: Int
        public var tokens: Int
        public var usd: Double?
    }

    public var installedAt: Date?
    public var guards: [Guard]

    public var savedUsd: Double { guards.reduce(0) { $0 + ($1.usd ?? 0) } }
    public var actions: Int { guards.reduce(0) { $0 + $1.count } }
}

/// `tokleak --json --since 24h`: only what the popover shows.
public struct WasteReport: Decodable, Sendable {
    public struct Totals: Decodable, Sendable {
        public var costUsd: Double?
        public var wastedUsd: Double?
    }

    public struct Pattern: Decodable, Sendable {
        public var pattern: String
        public var wastedUsd: Double?
    }

    public var totals: Totals
    public var patterns: [Pattern]

    public var topPatterns: [Pattern] { Array(patterns.prefix(3)) }
}

/// Real plan utilization, from the opt-in live source.
public struct LiveLimits: Sendable, Equatable {
    public var fiveHourPercent: Int
    public var weeklyPercent: Int
    public var fiveHourResetsAt: Date
    public var weeklyResetsAt: Date

    public init(fiveHourPercent: Int, weeklyPercent: Int, fiveHourResetsAt: Date, weeklyResetsAt: Date) {
        self.fiveHourPercent = fiveHourPercent
        self.weeklyPercent = weeklyPercent
        self.fiveHourResetsAt = fiveHourResetsAt
        self.weeklyResetsAt = weeklyResetsAt
    }
}
