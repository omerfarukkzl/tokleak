// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TokleakBar",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "TokleakBarCore"),
        .executableTarget(name: "TokleakBar", dependencies: ["TokleakBarCore"]),
        .testTarget(
            name: "TokleakBarCoreTests",
            dependencies: ["TokleakBarCore"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
