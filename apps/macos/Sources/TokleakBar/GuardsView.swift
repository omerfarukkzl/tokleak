import SwiftUI
import TokleakBarCore

struct GuardsView: View {
    @ObservedObject var store: Store
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let g = store.guards {
                if !g.installed {
                    Text("Guards are not installed.").font(.callout)
                    Button("Install guards") { Task { await store.installGuards() } }
                } else {
                    HStack {
                        Text("Guards").font(.caption).foregroundStyle(.secondary)
                        Spacer()
                        Button(expanded ? "Done" : "Thresholds") { expanded.toggle() }.buttonStyle(.borderless).font(.caption)
                    }
                    let c = g.config.guards
                    toggle("Resume", "resume", c.resume.enabled)
                    if expanded { field("hold above $", "guards.resume.minUsd", c.resume.minUsd) }
                    toggle("Trim output", "trim", c.trim.enabled)
                    if expanded { field("trim above tokens", "guards.trim.minTokens", Double(c.trim.minTokens)) }
                    toggle("Re-read", "reread", c.reread.enabled)
                    if expanded { field("files above tokens", "guards.reread.minTokens", Double(c.reread.minTokens)) }
                    toggle("Retry", "retry", c.retry.enabled)
                    if expanded { field("after failures", "guards.retry.failures", Double(c.retry.failures)) }
                    Text("Changes apply to new Claude Code sessions.").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func toggle(_ title: String, _ id: String, _ on: Bool) -> some View {
        Toggle(title, isOn: Binding(get: { on }, set: { v in Task { await store.setGuard(id, enabled: v) } }))
            .toggleStyle(.switch)
            .controlSize(.small)
    }

    private func field(_ title: String, _ key: String, _ value: Double) -> some View {
        ThresholdField(title: title, value: value) { text in Task { await store.setThreshold(key, text) } }
    }
}

struct ThresholdField: View {
    let title: String
    let value: Double
    let commit: (String) -> Void
    @State private var text = ""

    var body: some View {
        HStack {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Spacer()
            TextField("", text: $text)
                .frame(width: 80)
                .multilineTextAlignment(.trailing)
                .onSubmit { commit(text) }
        }
        .padding(.leading, 16)
        .onAppear { text = value == value.rounded() ? String(Int(value)) : String(value) }
    }
}
