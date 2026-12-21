// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "automerge-eval-swift",
    platforms: [.macOS(.v13)],
    dependencies: [.package(url: "https://github.com/automerge/automerge-swift.git", exact: "0.7.2")],
    targets: [
        .executableTarget(
            name: "automerge-eval-swift",
            dependencies: [.product(name: "Automerge", package: "automerge-swift")],
            path: "Sources"
        )
    ]
)
