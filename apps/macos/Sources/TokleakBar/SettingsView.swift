import SwiftUI
import TokleakBarCore

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var store: Store
    @State private var budget = ""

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
            Text("5-hour budget").font(.caption).foregroundStyle(.secondary)
            HStack {
                Text("5-hour budget $").font(.caption)
                TextField("0", text: $budget).frame(width: 70).onSubmit {
                    Task {
                        await store.setThreshold("plan.budgetUsd", budget.isEmpty ? "0" : budget)
                        await store.setThreshold("plan.id", (Double(budget) ?? 0) > 0 ? "custom" : "none")
                    }
                }
            }
            Text("Anthropic does not publish plan limits in dollars. Enter a budget you choose to see the window as a percentage, or turn on real plan limits below.")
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
