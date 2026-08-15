// swift-tools-version: 5.10

import PackageDescription

let package = Package(
    name: "NostosSwitcher",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "NostosSwitcher", targets: ["NostosSwitcher"]),
        .executable(name: "NostosNativeHost", targets: ["NostosNativeHost"])
    ],
    targets: [
        .executableTarget(
            name: "NostosSwitcher",
            path: "Sources"
        ),
        .executableTarget(
            name: "NostosNativeHost",
            path: "NativeHostSources"
        )
    ],
    swiftLanguageVersions: [.v5]
)
