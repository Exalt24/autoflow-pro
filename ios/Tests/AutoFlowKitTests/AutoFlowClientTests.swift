import XCTest
@testable import AutoFlowKit

private final class Recorder: @unchecked Sendable {
    var requests: [URLRequest] = []
}

final class AutoFlowClientTests: XCTestCase {
    private let url = URL(string: "http://127.0.0.1:4000/graphql")!

    private func client(status: Int = 200, body: String, token: String? = nil, recorder: Recorder = Recorder()) -> AutoFlowClient {
        AutoFlowClient(url: url, token: token) { request in
            recorder.requests.append(request)
            return (Data(body.utf8), status)
        }
    }

    func testListsWorkflowsWithTheirLastRun() async throws {
        let body = #"{"data":{"workflows":{"edges":[{"node":{"id":"w1","name":"Nightly","description":null,"runCount":2,"lastRun":{"id":"r1","state":"RUNNING","completedSteps":["a"],"totalSteps":4,"error":null}}}]}}}"#
        let workflows = try await client(body: body).listWorkflows()
        XCTAssertEqual(workflows.map(\.name), ["Nightly"])
        XCTAssertEqual(workflows.first?.lastRun?.progress, 0.25)
    }

    func testSendsTheBearerToken() async throws {
        let recorder = Recorder()
        _ = try await client(body: #"{"data":{"workflows":{"edges":[]}}}"#, token: "abc", recorder: recorder).listWorkflows()
        XCTAssertEqual(recorder.requests.first?.value(forHTTPHeaderField: "authorization"), "Bearer abc")
    }

    func testARefusedCallReadsAsUnauthenticated() async {
        await assertThrows(APIError.unauthenticated) { try await self.client(status: 401, body: "").listWorkflows() }
    }

    func testAServerErrorKeepsItsStatus() async {
        await assertThrows(APIError.http(503)) { try await self.client(status: 503, body: "").listWorkflows() }
    }

    func testGraphQLErrorsAreReported() async {
        await assertThrows(APIError.graphql("boom")) { try await self.client(body: #"{"errors":[{"message":"boom"}]}"#).listWorkflows() }
    }

    func testAUserErrorFromStartRunIsRejected() async {
        let body = #"{"data":{"startRun":{"__typename":"ConflictError","message":"A run is already active","code":"CONFLICT"}}}"#
        await assertThrows(APIError.rejected("A run is already active")) { try await self.client(body: body).startRun(workflowID: "w1") }
    }

    private func assertThrows<T>(_ expected: APIError, _ work: () async throws -> T, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await work()
            XCTFail("expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? APIError, expected, file: file, line: line)
        }
    }
}
