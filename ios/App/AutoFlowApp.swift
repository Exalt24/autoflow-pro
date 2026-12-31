import SwiftUI
#if canImport(AutoFlowKit)
import AutoFlowKit
#endif

// The iOS screen: the workflows from the GraphQL API, each with its last run, and a button that starts one.
// build.sh compiles this folder together with Sources/AutoFlowKit into one simulator app.

@main
struct AutoFlowApp: App {
    var body: some Scene {
        WindowGroup {
            WorkflowListView(client: Self.makeClient())
        }
    }

    static func makeClient() -> AutoFlowClient {
        let environment = ProcessInfo.processInfo.environment
        let url = URL(string: environment["AUTOFLOW_GRAPHQL_URL"] ?? "http://127.0.0.1:4000/graphql")!
        return AutoFlowClient(url: url, token: environment["AUTOFLOW_TOKEN"])
    }
}

struct WorkflowListView: View {
    let client: AutoFlowClient
    @State private var workflows: [Workflow] = []
    @State private var message: String?

    var body: some View {
        NavigationStack {
            List {
                if let message {
                    Text(message).foregroundStyle(.red)
                }
                ForEach(workflows) { workflow in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(workflow.name).font(.headline)
                        if let run = workflow.lastRun {
                            ProgressView(value: run.progress)
                            Text("\(run.state.lowercased()), \(run.completedSteps.count) of \(run.totalSteps) steps")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Text("No runs yet").font(.caption).foregroundStyle(.secondary)
                        }
                        Button("Start run") {
                            Task { await start(workflow) }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(.vertical, 4)
                }
            }
            .navigationTitle("Workflows")
            .task { await poll() }
        }
    }

    private func poll() async {
        while !Task.isCancelled {
            await load()
            try? await Task.sleep(for: .seconds(2))
        }
    }

    private func load() async {
        do {
            workflows = try await client.listWorkflows()
            message = nil
        } catch {
            message = "Could not load workflows: \(error)"
        }
    }

    private func start(_ workflow: Workflow) async {
        do {
            _ = try await client.startRun(workflowID: workflow.id)
            await load()
        } catch {
            message = "Could not start \(workflow.name): \(error)"
        }
    }
}
