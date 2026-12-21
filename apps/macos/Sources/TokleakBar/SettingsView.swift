import SwiftUI
import TokleakBarCore

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var store: Store
    @State private var budget = ""

    private let plans = [("none", "Not set"), ("pro", "Pro"), ("max5x", "Max 5x"), ("max20x", "Max 20x"), ("custom", "Custom budget")]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("tokleak path").font(.caption).foregroundStyle(.secondary)
            HStack {
                TextField(model.paths.tokleak ?? "not found", text: $model.tokleakPath)
                Button("Apply") { Task { await model.resolvePaths() } }
            }
            Text(model.paths.tokleak.map { "Using \($0)" } ?? (model.paths.npx != nil ? "Using npx (slower). Install globally: npm i -g tokleak" : "Install Node 22+ and run: npm i -g tokleak"))
                .font(.caption).foregroundStyle(.secondary)

            Divider()
            Text("Plan").font(.caption).foregroundStyle(.secondary)
            Picker("", selection: Binding(
                get: { store.guards?.config.plan.id ?? "none" },
                set: { id in Task { await store.setThreshold("plan.id", id) } }
            )) {
                ForEach(plans, id: \.0) { Text($0.1).tag($0.0) }
            }
            .labelsHidden()
            HStack {
                Text("5-hour budget $").font(.caption)
                TextField("0", text: $budget).frame(width: 70).onSubmit { Task { await store.setThreshold("plan.budgetUsd", budget) } }
            }
            Text("Anthropic does not publish plan limits. Enter your own budget to see a percentage.")
                .font(.caption).foregroundStyle(.secondary)

            Divider()
            Toggle("Show real plan limits", isOn: $model.liveLimitsEnabled)
            Text("Off by default. When on, the app reads Claude Code's sign-in from the Keychain (read only) and asks Anthropic for your 5-hour and weekly usage, at most every 5 minutes. macOS asks once to allow the Keychain read. The token is never saved or logged, and nothing else leaves your Mac.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .onAppear { budget = store.guards.map { $0.config.plan.budgetUsd > 0 ? String($0.config.plan.budgetUsd) : "" } ?? "" }
    }
}
