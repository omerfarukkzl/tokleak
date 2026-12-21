import Foundation
import Security

/// Reads Claude Code's OAuth access token. Read only: never stored, logged, refreshed or written.
public protocol TokenProvider: Sendable {
    func accessToken() throws -> String
}

public protocol HTTPClient: Sendable {
    func get(_ url: URL, headers: [String: String]) async throws -> (Data, Int)
}

/// Errors carry a reason only, never the token or the response body.
public enum LimitsError: Error, CustomStringConvertible, LocalizedError {
    case noCredentials
    case expired
    case unauthorized
    case rateLimited
    case http(Int)
    case badResponse

    public var description: String {
        switch self {
        case .noCredentials: return "Claude Code sign-in not found"
        case .expired: return "Claude Code sign-in expired; open Claude Code to renew it"
        case .unauthorized: return "Anthropic rejected the sign-in"
        case .rateLimited: return "Anthropic asked to slow down"
        case let .http(code): return "Anthropic returned HTTP \(code)"
        case .badResponse: return "unexpected response from Anthropic"
        }
    }

    public var errorDescription: String? { description }
}

public struct KeychainTokenProvider: TokenProvider {
    public static let service = "Claude Code-credentials"

    public init() {}

    public func accessToken() throws -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecReturnData as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else {
            throw LimitsError.noCredentials
        }
        return try Self.token(from: data, now: Date())
    }

    /// Pulls `claudeAiOauth.accessToken` out of the Keychain JSON. An expired token is not refreshed.
    static func token(from data: Data, now: Date) throws -> String {
        guard
            let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let oauth = root["claudeAiOauth"] as? [String: Any],
            let token = (oauth["accessToken"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !token.isEmpty
        else { throw LimitsError.noCredentials }
        if let ms = oauth["expiresAt"] as? Double, Date(timeIntervalSince1970: ms / 1000) <= now {
            throw LimitsError.expired
        }
        return token
    }
}

public struct URLSessionHTTP: HTTPClient {
    public init() {}

    public func get(_ url: URL, headers: [String: String]) async throws -> (Data, Int) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        headers.forEach { request.setValue($1, forHTTPHeaderField: $0) }
        let (data, response) = try await URLSession.shared.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}

/// Real 5-hour and weekly limits from Anthropic's OAuth usage endpoint (undocumented; the same one
/// Claude Code's /usage reads). Used only when the user turns live limits on.
public final class LiveClaudeLimits: LimitsSource {
    static let url = URL(string: "https://api.anthropic.com/api/oauth/usage")!
    let tokens: TokenProvider
    let http: HTTPClient
    let userAgent: String

    public init(tokens: TokenProvider, http: HTTPClient, userAgent: String = "tokleak-bar") {
        self.tokens = tokens
        self.http = http
        self.userAgent = userAgent
    }

    public func fetch() async throws -> LiveLimits {
        let token = try tokens.accessToken()
        let headers = [
            "Authorization": "Bearer \(token)",
            "Accept": "application/json",
            "anthropic-beta": "oauth-2025-04-20",
            "User-Agent": userAgent,
        ]
        let data: Data
        let status: Int
        do {
            (data, status) = try await http.get(Self.url, headers: headers)
        } catch {
            // URLError text can include the request; keep only its code.
            throw LimitsError.http((error as? URLError)?.errorCode ?? -1)
        }
        switch status {
        case 200: return try parseLimits(data)
        case 401, 403: throw LimitsError.unauthorized
        case 429: throw LimitsError.rateLimited
        default: throw LimitsError.http(status)
        }
    }
}

/// `utilization` is a percentage (0–100); `resets_at` is ISO 8601, sometimes with microseconds.
public func parseLimits(_ data: Data) throws -> LiveLimits {
    struct Window: Decodable {
        let utilization: Double?
        let resets_at: String?
    }
    struct Body: Decodable {
        let five_hour: Window?
        let seven_day: Window?
    }
    guard
        let body = try? JSONDecoder().decode(Body.self, from: data),
        let five = body.five_hour, let week = body.seven_day,
        let fiveUsed = five.utilization, let weekUsed = week.utilization,
        let fiveReset = five.resets_at.flatMap(parseISODate), let weekReset = week.resets_at.flatMap(parseISODate)
    else { throw LimitsError.badResponse }
    return LiveLimits(
        fiveHourPercent: Int(fiveUsed.rounded()),
        weeklyPercent: Int(weekUsed.rounded()),
        fiveHourResetsAt: fiveReset,
        weeklyResetsAt: weekReset
    )
}

/// Parses ISO 8601 with any number of fraction digits (the system parser takes at most three).
func parseISODate(_ s: String) -> Date? {
    var base = s
    var fraction = 0.0
    if let dot = s.firstIndex(of: "."), let end = s[dot...].firstIndex(where: { $0 == "Z" || $0 == "+" || $0 == "-" }) {
        fraction = Double("0" + s[dot..<end]) ?? 0
        base = String(s[..<dot]) + String(s[end...])
    }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: base).map { $0.addingTimeInterval(fraction) }
}
