import Foundation

public enum CacheTint: Sendable, Equatable {
    case normal
    /// Last 20% of the cache lifetime: a prompt now still hits the cache.
    case warning
}

/// The menu bar text: `$12 · 3m` (window cost · cache left), `62% · 3m` with live limits, `—` when idle.
public func menuBarLabel(usage: UsageReport?, live: LiveLimits?, now: Date) -> (text: String, tint: CacheTint) {
    let head: String
    if let live {
        head = "\(live.fiveHourPercent)%"
    } else if let w = usage?.window {
        head = "$\(Int(w.costUsd.rounded()))"
    } else {
        head = "—"
    }

    guard let latest = usage?.latest else { return (head, .normal) }
    let left = latest.expiresAt.timeIntervalSince(now)
    guard left > 0 else { return (head, .normal) }
    let minutes = Int(ceil(min(left, latest.ttl.seconds) / 60))
    let tint: CacheTint = left <= 0.2 * latest.ttl.seconds ? .warning : .normal
    return ("\(head) · \(minutes)m", tint)
}
