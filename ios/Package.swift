// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AutoFlowKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "AutoFlowKit", targets: ["AutoFlowKit"])],
    targets: [
        .target(name: "AutoFlowKit"),
        .testTarget(name: "AutoFlowKitTests", dependencies: ["AutoFlowKit"])
    ]
)
