import SwiftUI
import TokleakBarCore

struct PopoverView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var store: Store
    @State private var showSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("tokleak").font(.headline)
                Spacer()
                Button { showSettings.toggle() } label: { Image(systemName: "gearshape") }
                    .buttonStyle(.borderless)
                    .help("Settings")
            }
            if showSettings {
                SettingsView(model: model, store: store)
            } else {
                content
            }
            if let error = store.lastError {
                Text(error).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(width: 320)
        .task { await store.refreshPopover(force: false) }
    }

    @ViewBuilder private var content: some View {
        LimitsSection(store: store)
        Divider()
        if let r = store.report {
            VStack(alignment: .leading, spacing: 4) {
                Text("Last 24 h  \(usd(r.totals.costUsd))  ·  avoidable \(usd(r.totals.wastedUsd))\(share(r))")
                    .font(.callout)
                if !r.topPatterns.isEmpty {
                    Text("Top waste").font(.caption).foregroundStyle(.secondary)
                    ForEach(r.topPatterns, id: \.pattern) { p in
                        HStack {
                            Text(p.pattern).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Text(usd(p.wastedUsd)).monospacedDigit()
                        }
                        .font(.callout)
                    }
                }
            }
            .opacity(store.isStale ? 0.5 : 1)
        }
        if let g = store.gain, g.installedAt != nil {
            Text("Guards saved  \(usd(g.savedUsd))  ·  \(g.actions) actions").font(.callout)
        }
        Divider()
        GuardsView(store: store)
        Divider()
        HStack {
            Button("Open full report") { model.openFullReport() }
            Spacer()
            Button("Quit") { NSApplication.shared.terminate(nil) }
        }
        .buttonStyle(.borderless)
    }

    private func share(_ r: WasteReport) -> String {
        guard let c = r.totals.costUsd, c > 0, let w = r.totals.wastedUsd else { return "" }
        return " (\(Int((w / c * 100).rounded()))%)"
    }
}

struct LimitsSection: View {
    @ObservedObject var store: Store

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let live = store.live {
                Text("Plan limits").font(.caption).foregroundStyle(.secondary)
                Meter(title: "5h", percent: live.fiveHourPercent, detail: "resets \(time(live.fiveHourResetsAt))")
                Meter(title: "7d", percent: live.weeklyPercent, detail: "resets \(day(live.weeklyResetsAt))")
            } else if let u = store.usage {
                if let e = store.liveError {
                    Text(e).font(.caption).foregroundStyle(.orange)
                }
                Text("Usage (estimate)").font(.caption).foregroundStyle(.secondary)
                if let w = u.window {
                    if let p = u.plan.windowPercent {
                        Meter(title: "5h", percent: p, detail: "\(usd(w.costUsd)) · ends \(time(w.end))")
                    } else {
                        Text("5h window  \(usd(w.costUsd))  ·  ends \(time(w.end))").font(.callout)
                    }
                } else {
                    Text("No open 5-hour window").font(.callout)
                }
                Text("Last 7 days  \(usd(u.week.costUsd))").font(.callout)
                if let l = u.latest {
                    let left = l.expiresAt.timeIntervalSinceNow
                    Text(left > 0 ? "Cache warm for \(Int(ceil(left / 60))) min (\(l.ttl.rawValue))" : "Cache cold: the next prompt re-writes the context")
                        .font(.callout)
                }
            } else {
                Text("No data yet").font(.callout).foregroundStyle(.secondary)
            }
        }
        .opacity(store.isStale ? 0.5 : 1)
    }
}

struct Meter: View {
    let title: String
    let percent: Int
    let detail: String

    var body: some View {
        HStack {
            Text(title).frame(width: 24, alignment: .leading)
            ProgressView(value: min(Double(percent), 100), total: 100)
            Text("\(percent)%").monospacedDigit().frame(width: 40, alignment: .trailing)
        }
        .font(.callout)
        Text(detail).font(.caption).foregroundStyle(.secondary)
    }
}

func usd(_ v: Double?) -> String {
    guard let v else { return "—" }
    return v >= 100 ? String(format: "$%.0f", v) : String(format: "$%.2f", v)
}

func time(_ d: Date) -> String { d.formatted(date: .omitted, time: .shortened) }
func day(_ d: Date) -> String { d.formatted(.dateTime.weekday(.abbreviated).hour().minute()) }
