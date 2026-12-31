import Foundation

// A small typed client for the autoflow-pro GraphQL API (backend/src/graphql/schema.graphql), the Swift
// counterpart of mobile/src/api.ts.

public struct Run: Codable, Equatable, Sendable {
    public let id: String
    public let state: String
    public let completedSteps: [String]
    public let totalSteps: Int
    public let error: String?

    /// Share of steps finished, from 0 to 1. A workflow with no steps reads as 0.
    public var progress: Double {
        guard totalSteps > 0 else { return 0 }
        return min(1, Double(completedSteps.count) / Double(totalSteps))
    }
}

public struct Workflow: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let description: String?
    public let runCount: Int
    public let lastRun: Run?
}

public enum APIError: Error, Equatable {
    case unauthenticated
    case http(Int)
    case graphql(String)
    case badBody
    case rejected(String)
}

/// The shape every GraphQL answer comes in.
private struct Envelope<D: Decodable>: Decodable {
    struct Failure: Decodable { let message: String }
    let data: D?
    let errors: [Failure]?
}

public struct AutoFlowClient: Sendable {
    public typealias Transport = @Sendable (URLRequest) async throws -> (Data, Int)

    public let url: URL
    public let token: String?
    private let transport: Transport

    public init(url: URL, token: String? = nil, transport: @escaping Transport = AutoFlowClient.urlSession) {
        self.url = url
        self.token = token
        self.transport = transport
    }

    public static let urlSession: Transport = { request in
        let (data, response) = try await URLSession.shared.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    private static let runFields = "id state completedSteps totalSteps error"

    public func listWorkflows() async throws -> [Workflow] {
        struct Payload: Decodable {
            struct Connection: Decodable {
                struct Edge: Decodable { let node: Workflow }
                let edges: [Edge]
            }
            let workflows: Connection
        }
        let query = "query { workflows(first: 50) { edges { node { id name description runCount lastRun { \(Self.runFields) } } } } }"
        let payload: Payload = try await send(query: query, variables: [:])
        return payload.workflows.edges.map(\.node)
    }

    public func startRun(workflowID: String) async throws -> Run {
        struct Payload: Decodable {
            struct Result: Decodable {
                let typename: String
                let id: String?
                let state: String?
                let completedSteps: [String]?
                let totalSteps: Int?
                let error: String?
                let message: String?

                enum CodingKeys: String, CodingKey {
                    case typename = "__typename"
                    case id, state, completedSteps, totalSteps, error, message
                }
            }
            let startRun: Result
        }
        let mutation = "mutation ($input: StartRunInput!) { startRun(input: $input) { __typename ... on Run { \(Self.runFields) } ... on UserError { message code } } }"
        let payload: Payload = try await send(query: mutation, variables: ["input": ["workflowId": workflowID]])
        let result = payload.startRun
        guard result.typename == "Run", let id = result.id, let state = result.state else {
            throw APIError.rejected(result.message ?? result.typename)
        }
        return Run(id: id, state: state, completedSteps: result.completedSteps ?? [], totalSteps: result.totalSteps ?? 0, error: result.error)
    }

    private func send<T: Decodable>(query: String, variables: [String: Any]) async throws -> T {
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: ["query": query, "variables": variables])

        let (data, status) = try await transport(request)
        if status == 401 { throw APIError.unauthenticated }
        guard (200..<300).contains(status) else { throw APIError.http(status) }
        guard let envelope = try? JSONDecoder().decode(Envelope<T>.self, from: data) else { throw APIError.badBody }
        if let errors = envelope.errors, !errors.isEmpty {
            throw APIError.graphql(errors.map(\.message).joined(separator: "; "))
        }
        guard let value = envelope.data else { throw APIError.badBody }
        return value
    }
}
