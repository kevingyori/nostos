import AppKit
import Darwin
import Foundation

private struct TestFailure: Error, CustomStringConvertible {
    let description: String
}

private func expect(
    _ condition: @autoclosure () -> Bool,
    _ message: String
) throws {
    if !condition() {
        throw TestFailure(description: message)
    }
}

private let testSourceId = "test-source"
private let testProfileId = "test-profile"

private func snapshot(
    tabCount: Int,
    activeTabId: Int
) -> TabsSnapshot {
    TabsSnapshot(
        type: "tabs-snapshot",
        sourceId: testSourceId,
        profileId: testProfileId,
        revision: 1,
        generatedAt: 1,
        activeTabId: activeTabId,
        tabs: (1...tabCount).map {
            tab(id: $0, active: $0 == activeTabId)
        }
    )
}

private func tab(id: Int, active: Bool = false) -> TabSummary {
    TabSummary(
        id: id,
        windowId: 1,
        index: id - 1,
        active: active,
        pinned: false,
        title: "Tab \(id)",
        url: "https://\(id).example.com",
        favIconUrl: nil,
        previewCapturedAt: nil,
        lastAccessed: Double(100 - id)
    )
}

private func imageDataUrl(width: Int, height: Int) throws -> String {
    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        throw TestFailure(description: "Test image context must be created.")
    }
    context.setFillColor(
        CGColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1)
    )
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    guard let image = context.makeImage(),
          let data = NSBitmapImageRep(cgImage: image).representation(
            using: .png,
            properties: [:]
          ) else {
        throw TestFailure(description: "Test image must be encoded.")
    }
    return "data:image/png;base64,\(data.base64EncodedString())"
}

private func testUsesOnlyFiveTabsAndSelectsPrevious() throws {
    var state = SwitcherState()
    state.update(snapshot(tabCount: 12, activeTabId: 1))

    try expect(
        state.tabs.map(\.id) == Array(1...5),
        "Switcher must keep exactly the five most recent tabs by default."
    )
    try expect(state.begin(), "Switcher should start with another tab present.")
    try expect(
        state.selectedTab?.id == 2,
        "Initial selection must be the previous MRU tab."
    )
}

private func testMaximumTabsCanChange() throws {
    var state = SwitcherState(maximumTabs: 5)
    let twelveTabs = snapshot(tabCount: 12, activeTabId: 1)
    state.update(twelveTabs)
    try expect(
        state.tabs.map(\.id) == Array(1...5),
        "Configured maximum must limit visible tabs."
    )

    state.setMaximumTabs(15, snapshot: twelveTabs)
    try expect(
        state.tabs.map(\.id) == Array(1...12),
        "Increasing the maximum must immediately restore snapshot tabs."
    )
}

private func testOverflowUsesCenteredBalancedRows() throws {
    let layout = SwitcherLayout.calculate(
        tabCount: 10,
        availableWidth: 1_400
    )

    try expect(
        layout.rowRanges == [0..<5, 5..<10],
        "Ten overflowing cards must balance into two centered rows."
    )
    try expect(
        layout.width == 1_154,
        "Panel width must hug the widest centered row."
    )
}

private func testNavigationWraps() throws {
    var state = SwitcherState()
    state.update(snapshot(tabCount: 3, activeTabId: 1))
    try expect(state.begin(), "Switcher should start.")

    state.move(by: -1)
    try expect(state.selectedTab?.id == 1, "Backward should reach current tab.")
    state.move(by: -1)
    try expect(state.selectedTab?.id == 3, "Backward should wrap.")
    state.move(by: 1)
    try expect(state.selectedTab?.id == 1, "Forward should wrap.")
}

private func testPointerSelectionUsesKeyboardSelectionState() throws {
    var state = SwitcherState()
    state.update(snapshot(tabCount: 4, activeTabId: 1))
    try expect(state.begin(), "Switcher should start.")

    try expect(
        state.select(tabId: 4),
        "Hovering a different card must change selection."
    )
    try expect(
        state.selectedTab?.id == 4,
        "Hover selection must use the shared selected tab state."
    )
    try expect(
        state.finish() == 4,
        "Releasing Control must activate the hovered tab."
    )
}

private func testHoverRequiresPointerMovement() throws {
    var gate = PointerHoverGate()
    gate.arm(at: CGPoint(x: 100, y: 100))

    try expect(
        !gate.allowsHover(at: CGPoint(x: 100, y: 100)),
        "A stationary pointer must not allow hover."
    )
    try expect(
        !gate.allowsHover(at: CGPoint(x: 100.5, y: 100.5)),
        "Pointer jitter below the threshold must not allow hover."
    )
    try expect(
        gate.allowsHover(at: CGPoint(x: 102, y: 100)),
        "Pointer movement must allow hover."
    )
    try expect(
        gate.allowsHover(at: CGPoint(x: 100, y: 100)),
        "Hover must stay enabled after the pointer has moved."
    )

    gate.arm(at: CGPoint(x: 200, y: 200))
    try expect(
        !gate.allowsHover(at: CGPoint(x: 200, y: 200)),
        "Re-arming must require fresh pointer movement."
    )
}

private func testRefreshKeepsSelection() throws {
    var state = SwitcherState()
    state.update(snapshot(tabCount: 3, activeTabId: 1))
    try expect(state.begin(), "Switcher should start.")
    state.move(by: 1)

    state.update(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: testSourceId,
            profileId: testProfileId,
            revision: 2,
            generatedAt: 2,
            activeTabId: 1,
            tabs: [
                tab(id: 1, active: true),
                tab(id: 3),
                tab(id: 2)
            ]
        )
    )

    try expect(
        state.selectedTab?.id == 3,
        "Snapshot refresh must preserve the selected tab."
    )
    try expect(
        state.finish() == 3,
        "Finishing must activate the selected tab."
    )
}

private func testOpenSwitcherKeepsRenderedTabsStable() throws {
    var state = SwitcherState()
    let initialSnapshot = TabsSnapshot(
        type: "tabs-snapshot",
        sourceId: testSourceId,
        profileId: testProfileId,
        revision: 1,
        generatedAt: 1,
        activeTabId: 1,
        tabs: [
            tab(id: 1, active: true),
            tab(id: 2),
            tab(id: 3)
        ]
    )
    state.update(initialSnapshot)
    try expect(state.begin(), "Switcher should start.")
    let renderedTabs = state.tabs

    state.update(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: testSourceId,
            profileId: testProfileId,
            revision: 2,
            generatedAt: 2,
            activeTabId: 2,
            tabs: [
                tab(id: 2, active: true),
                tab(id: 1),
                tab(id: 3)
            ]
        )
    )

    try expect(
        state.tabs == renderedTabs,
        "An open popup must not reorder or replace rendered tabs."
    )
    try expect(
        state.activeTabId == 1,
        "An open popup must retain its initial active-tab marker."
    )
}

private func testPreviewFieldsDecode() throws {
    let data = Data(
        """
        {
          "id": 7,
          "windowId": 1,
          "index": 0,
          "active": true,
          "pinned": false,
          "title": "Preview",
          "url": "https://preview.example",
          "favIconUrl": "https://preview.example/favicon.ico",
          "previewCapturedAt": 42,
          "lastAccessed": 41
        }
        """.utf8
    )
    let tab = try JSONDecoder().decode(TabSummary.self, from: data)

    try expect(
        tab.previewCapturedAt == 42,
        "Swift must decode the preview cache identity."
    )
    let preview = try JSONDecoder().decode(
        TabPreview.self,
        from: Data(
            """
            {
              "type": "tab-preview",
              "tabId": 7,
              "capturedAt": 42,
              "dataUrl": "data:image/jpeg;base64,cHJldmlldw=="
            }
            """.utf8
        )
    )
    try expect(
        preview.tabId == 7 && preview.capturedAt == 42,
        "Swift must decode one-time tab preview messages."
    )
    let favicon = try JSONDecoder().decode(
        TabFavicon.self,
        from: Data(
            """
            {
              "type": "tab-favicon",
              "tabId": 7,
              "pageUrl": "https://preview.example",
              "dataUrl": "data:image/png;base64,cHJldmlldw=="
            }
            """.utf8
        )
    )
    try expect(
        favicon.tabId == 7
            && favicon.pageUrl == "https://preview.example",
        "Swift must decode locally supplied favicon messages."
    )
}

private func testGroupFieldsDecodeAndReencode() throws {
    let data = Data(
        """
        {
          "type": "tabs-snapshot",
          "sourceId": "source-1",
          "profileId": "profile-1",
          "revision": 2,
          "generatedAt": 3,
          "activeTabId": 7,
          "groups": [
            {
              "id": 4,
              "windowId": 1,
              "title": "Work",
              "color": "blue",
              "collapsed": true
            }
          ],
          "tabs": [
            {
              "id": 7,
              "windowId": 1,
              "index": 0,
              "active": true,
              "pinned": false,
              "groupId": 4,
              "muted": true,
              "audible": false,
              "discarded": true,
              "title": "Grouped",
              "url": "https://grouped.example",
              "lastAccessed": 5
            },
            {
              "id": 8,
              "windowId": 1,
              "index": 1,
              "active": false,
              "pinned": true,
              "groupId": null,
              "title": "Ungrouped",
              "url": "https://ungrouped.example",
              "lastAccessed": 4
            }
          ]
        }
        """.utf8
    )
    let snapshot = try JSONDecoder().decode(TabsSnapshot.self, from: data)
    try expect(
        snapshot.groups?.count == 1
            && snapshot.groups?.first
                == TabGroup(
                    id: 4,
                    windowId: 1,
                    title: "Work",
                    color: "blue",
                    collapsed: true
                ),
        "Swift must decode the tab group list."
    )
    let grouped = snapshot.tabs[0]
    try expect(
        grouped.groupId == 4
            && grouped.muted
            && !grouped.audible
            && grouped.discarded,
        "Swift must decode per-tab group, audio, and discard state."
    )
    let ungrouped = snapshot.tabs[1]
    try expect(
        ungrouped.groupId == nil && !ungrouped.muted,
        "Swift must default optional tab state for old extensions."
    )

    // The app re-encodes snapshots for CLI consumers, so the group list and
    // an explicit null group id must survive the round trip.
    let encoded = try JSONEncoder().encode(snapshot)
    guard let object = try JSONSerialization.jsonObject(with: encoded)
        as? [String: Any],
        let encodedTabs = object["tabs"] as? [[String: Any]] else {
        throw TestFailure(description: "Encoded snapshot must be an object.")
    }
    try expect(
        object["groups"] != nil,
        "Re-encoding must keep the group list."
    )
    try expect(
        encodedTabs.count == 2
            && encodedTabs[0]["groupId"] as? Int == 4
            && encodedTabs[1]["groupId"] as? NSNull != nil,
        "Re-encoding must keep null group ids for ungrouped tabs."
    )
}

private func testPreviewStoreRetainsImageUntilReplacement() throws {
    let firstImage = NSImage(size: NSSize(width: 1, height: 1))
    let secondImage = NSImage(size: NSSize(width: 2, height: 2))
    let store = PreviewImageStore()
    let firstPreview = TabPreviewImage(
        tabId: 1,
        capturedAt: 1,
        image: firstImage
    )
    store.update(preview: firstPreview)

    var firstTab = tab(id: 1)
    firstTab = TabSummary(
        id: firstTab.id,
        windowId: firstTab.windowId,
        index: firstTab.index,
        active: firstTab.active,
        pinned: firstTab.pinned,
        title: firstTab.title,
        url: firstTab.url,
        favIconUrl: firstTab.favIconUrl,
        previewCapturedAt: 2,
        lastAccessed: firstTab.lastAccessed
    )
    let updatingState = TabsSnapshot(
        type: "tabs-snapshot",
        sourceId: testSourceId,
        profileId: testProfileId,
        revision: 2,
        generatedAt: 2,
        activeTabId: 1,
        tabs: [firstTab]
    )
    var state = SwitcherState()
    state.update(updatingState)
    store.update(state: state)
    try expect(
        store.image(for: firstTab) === firstImage,
        "Old preview must remain visible until replacement decoding finishes."
    )

    store.update(
        preview: TabPreviewImage(
            tabId: 1,
            capturedAt: 2,
            image: secondImage
        )
    )
    try expect(
        store.image(for: firstTab) === secondImage,
        "Decoded replacement must atomically replace the old preview."
    )
}

private func testFaviconStoreMatchesCurrentPage() throws {
    let image = NSImage(size: NSSize(width: 16, height: 16))
    let store = FaviconImageStore()
    let currentTab = tab(id: 1)
    store.update(
        favicon: TabFaviconImage(
            tabId: 1,
            pageUrl: currentTab.url,
            image: image
        )
    )
    try expect(
        store.image(for: currentTab) === image,
        "Loaded favicon must be available before popup rendering."
    )

    let navigatedTab = TabSummary(
        id: currentTab.id,
        windowId: currentTab.windowId,
        index: currentTab.index,
        active: currentTab.active,
        pinned: currentTab.pinned,
        title: currentTab.title,
        url: "https://different.example",
        favIconUrl: nil,
        previewCapturedAt: nil,
        lastAccessed: currentTab.lastAccessed
    )
    try expect(
        store.image(for: navigatedTab) == nil,
        "A favicon must not leak across tab navigation."
    )
}

private func connectClient(to socketPath: String) throws -> Int32 {
    let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    try expect(descriptor >= 0, "Test client socket must open.")

    var address = sockaddr_un()
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    address.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8CString)
    withUnsafeMutableBytes(of: &address.sun_path) { destination in
        pathBytes.withUnsafeBytes { source in
            destination.copyBytes(from: source)
        }
    }
    let connectResult = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(
                descriptor,
                $0,
                socklen_t(MemoryLayout<sockaddr_un>.size)
            )
        }
    }
    try expect(connectResult == 0, "Test client must connect to bridge.")
    return descriptor
}

private func sendLine(_ line: String, to descriptor: Int32) throws {
    var data = Data(line.utf8)
    data.append(0x0A)
    let writeResult = data.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress, data.count)
    }
    try expect(
        writeResult == data.count,
        "Test client must send a complete message."
    )
}

private func sendMessage<Message: Encodable>(
    _ message: Message,
    to descriptor: Int32
) throws {
    let data = try JSONEncoder().encode(message)
    try sendLine(String(decoding: data, as: UTF8.self), to: descriptor)
}

private var testReadBuffers: [Int32: Data] = [:]

private func readLine(
    from descriptor: Int32,
    timeout: TimeInterval
) throws -> String? {
    var buffer = testReadBuffers[descriptor] ?? Data()
    let deadline = Date().addingTimeInterval(timeout)
    while true {
        if let newline = buffer.firstIndex(of: 0x0A) {
            let line = String(decoding: buffer[..<newline], as: UTF8.self)
            let remainder = buffer[buffer.index(after: newline)...]
            testReadBuffers[descriptor] = Data(remainder)
            return line
        }
        if Date() >= deadline {
            testReadBuffers[descriptor] = buffer
            return nil
        }
        var pollDescriptor = pollfd(
            fd: descriptor,
            events: Int16(POLLIN),
            revents: 0
        )
        let pollResult = Darwin.poll(&pollDescriptor, 1, 50)
        if pollResult > 0,
           pollDescriptor.revents & Int16(POLLIN) != 0 {
            var chunk = [UInt8](repeating: 0, count: 4_096)
            let count = Darwin.read(descriptor, &chunk, chunk.count)
            if count > 0 {
                buffer.append(contentsOf: chunk.prefix(count))
            }
        }
    }
}

private func readMessage<Message: Decodable>(
    _ type: Message.Type,
    from descriptor: Int32,
    timeout: TimeInterval = 1
) throws -> Message? {
    guard let line = try readLine(from: descriptor, timeout: timeout) else {
        return nil
    }
    return try JSONDecoder().decode(Message.self, from: Data(line.utf8))
}

private func producerHello(sourceId: String) -> HelloMessage {
    HelloMessage(
        type: "hello",
        role: "producer",
        protocolRange: ProtocolRange(min: 1, max: 1),
        client: ClientInfo(
            name: "test-host",
            version: "1",
            instanceId: "host-1"
        ),
        source: SourceInfo(
            sourceId: sourceId,
            profileId: "profile-1",
            extensionVersion: "4.6.0"
        ),
        publish: ["tabs-snapshot", "tab-preview", "tab-favicon"],
        commands: [
            "activate-tab",
            "close-tabs",
            "create-group",
            "add-to-group",
            "move-tabs",
            "move-group",
            "ungroup-tabs",
            "update-group",
            "update-tabs"
        ]
    )
}

private func consumerHello() -> HelloMessage {
    HelloMessage(
        type: "hello",
        role: "cli",
        protocolRange: ProtocolRange(min: 1, max: 1),
        client: ClientInfo(
            name: "test-cli",
            version: "1",
            instanceId: "cli-1"
        ),
        receive: ["tabs-snapshot"]
    )
}

private func waitForSnapshot(
    _ received: @autoclosure () -> TabsSnapshot?,
    timeout: TimeInterval = 1
) throws -> TabsSnapshot {
    let deadline = Date().addingTimeInterval(timeout)
    while let snapshot = received(), Date() < deadline {
        return snapshot
    }
    while received() == nil && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    guard let snapshot = received() else {
        throw TestFailure(description: "Timed out waiting for a snapshot.")
    }
    return snapshot
}

private func switchLogEntries(
    _ log: SwitchLog,
    count: Int,
    timeout: TimeInterval = 1
) throws -> [[String: Any]] {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if let contents = try? String(contentsOf: log.logFileURL, encoding: .utf8) {
            let lines = contents.split(separator: "\n")
            if lines.count >= count {
                return try lines.map { line in
                    guard let entry = try JSONSerialization.jsonObject(
                        with: Data(line.utf8)
                    ) as? [String: Any] else {
                        throw TestFailure(
                            description: "Switch log entries must be JSON objects."
                        )
                    }
                    return entry
                }
            }
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    throw TestFailure(
        description: "Timed out waiting for \(count) switch log entries."
    )
}

private func testBridgeServesV1ToolClients() throws {
    let socketPath = "/tmp/nostos-swift-tool-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    var receivedSnapshot: TabsSnapshot?
    bridge.onSnapshot = { receivedSnapshot = $0 }
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    guard let hostResult = try readMessage(
        HelloResultMessage.self,
        from: host
    ) else {
        throw TestFailure(description: "Bridge must answer the producer hello.")
    }
    try expect(
        hostResult.ok && hostResult.version == 1,
        "Bridge must negotiate version 1 with producers."
    )
    try expect(
        hostResult.limits?.maxInFlightCommands == 64,
        "Bridge must publish its in-flight command limit."
    )

    let sentSnapshot = TabsSnapshot(
        type: "tabs-snapshot",
        sourceId: "source-1",
        profileId: "profile-1",
        revision: 1,
        generatedAt: 1,
        activeTabId: 1,
        tabs: (1...3).map { tab(id: $0, active: $0 == 1) }
    )
    try sendMessage(sentSnapshot, to: host)
    let accepted = try waitForSnapshot(receivedSnapshot)
    try expect(
        accepted == sentSnapshot,
        "Bridge must accept identity-bearing snapshots from version 1 producers."
    )

    let tool = try connectClient(to: socketPath)
    defer { Darwin.close(tool) }
    try sendMessage(consumerHello(), to: tool)
    guard let toolResult = try readMessage(
        HelloResultMessage.self,
        from: tool
    ) else {
        throw TestFailure(description: "Bridge must answer the consumer hello.")
    }
    try expect(
        toolResult.ok && toolResult.version == 1,
        "Bridge must negotiate version 1 with consumers."
    )
    try expect(
        toolResult.source?.sourceId == "source-1"
            && toolResult.source?.commands?.contains("close-tabs") == true
            && toolResult.source?.revision == 1,
        "Bridge must report the connected source on consumer hello-results."
    )
    guard let replay = try readMessage(TabsSnapshot.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must replay the latest snapshot to consumers."
        )
    }
    try expect(
        replay == sentSnapshot,
        "Bridge must replay the source snapshot unchanged."
    )

    try sendMessage(
        ActivateTab(tabId: 2, requestId: "request-1", sourceId: "source-1"),
        to: tool
    )
    guard let forwarded = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must forward version 1 commands to the producer."
        )
    }
    try expect(
        forwarded.tabId == 2
            && forwarded.requestId == "request-1"
            && forwarded.sourceId == "source-1",
        "Bridge must preserve request and source identity."
    )

    let result = CommandResult(
        requestId: "request-1",
        command: "activate-tab",
        sourceId: "source-1",
        ok: true,
        result: .object([:])
    )
    try sendMessage(result, to: host)
    guard let toolCommandResult = try readMessage(
        CommandResult.self,
        from: tool
    ) else {
        throw TestFailure(
            description: "Bridge must relay command results to the origin."
        )
    }
    try expect(
        toolCommandResult == result,
        "Bridge must relay the producer result unchanged."
    )
}

private struct CloseTabsCommand: Codable, Equatable {
    let type: String
    let requestId: String
    let sourceId: String
    let tabIds: [Int]
}

private func testBridgeRoutesGenericCommands() throws {
    let socketPath = "/tmp/nostos-swift-commands-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [tab(id: 1, active: true), tab(id: 2)]
        ),
        to: host
    )

    let tool = try connectClient(to: socketPath)
    defer { Darwin.close(tool) }
    try sendMessage(consumerHello(), to: tool)
    _ = try readMessage(HelloResultMessage.self, from: tool)
    _ = try readMessage(TabsSnapshot.self, from: tool)

    let command = CloseTabsCommand(
        type: "close-tabs",
        requestId: "close-1",
        sourceId: "source-1",
        tabIds: [1, 2]
    )
    try sendMessage(command, to: tool)
    guard let forwarded = try readMessage(
        CloseTabsCommand.self,
        from: host
    ) else {
        throw TestFailure(
            description: "Bridge must forward generic commands to the producer."
        )
    }
    try expect(
        forwarded == command,
        "Bridge must forward command payloads unchanged."
    )

    let result = CommandResult(
        requestId: "close-1",
        command: "close-tabs",
        sourceId: "source-1",
        ok: false,
        result: .object([
            "tabs": .array([
                .object(["tabId": .number(1), "ok": .bool(true)]),
                .object([
                    "tabId": .number(2),
                    "ok": .bool(false),
                    "error": .object([
                        "code": .string("tab-not-found"),
                        "message": .string("No tab with id 2."),
                        "retryable": .bool(false)
                    ])
                ])
            ])
        ]),
        error: ProtocolFailure(
            code: "partial-failure",
            message: "1 of 2 tabs failed.",
            retryable: false
        )
    )
    try sendMessage(result, to: host)
    guard let relayed = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must relay generic command results."
        )
    }
    try expect(
        relayed == result,
        "Bridge must relay per-item results unchanged."
    )

    // A command the producer never advertised is rejected before dispatch.
    let unsupported = CloseTabsCommand(
        type: "launch-missiles",
        requestId: "missile-1",
        sourceId: "source-1",
        tabIds: [1]
    )
    try sendMessage(unsupported, to: tool)
    guard let rejection = try readMessage(
        CommandResult.self,
        from: tool
    ) else {
        throw TestFailure(
            description: "Bridge must reject unsupported commands."
        )
    }
    try expect(
        !rejection.ok && rejection.error?.code == "invalid-message",
        "Unsupported commands must fail with invalid-message."
    )
}

private func testBridgeCommandPreconditions() throws {
    let socketPath = "/tmp/nostos-swift-command-failures-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    try bridge.start()
    defer { bridge.stop() }

    let tool = try connectClient(to: socketPath)
    defer { Darwin.close(tool) }
    try sendMessage(consumerHello(), to: tool)
    _ = try readMessage(HelloResultMessage.self, from: tool)

    // Without a producer there is nothing to route to.
    let first = CloseTabsCommand(
        type: "close-tabs",
        requestId: "close-1",
        sourceId: "source-1",
        tabIds: [1]
    )
    try sendMessage(first, to: tool)
    guard let noSource = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must reject commands without a source."
        )
    }
    try expect(
        !noSource.ok && noSource.error?.code == "source-disconnected",
        "Commands without a connected producer must fail with source-disconnected."
    )

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [tab(id: 1, active: true), tab(id: 2)]
        ),
        to: host
    )
    // The consumer subscribed before the source existed, so it receives the
    // broadcast snapshot before any command result.
    _ = try readMessage(TabsSnapshot.self, from: tool)

    // A duplicate requestId is rejected while the first is in flight.
    try sendMessage(first, to: tool)
    guard try readMessage(CloseTabsCommand.self, from: host) != nil else {
        throw TestFailure(description: "Bridge must dispatch the first command.")
    }
    try sendMessage(first, to: tool)
    guard let duplicate = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must reject duplicate request ids."
        )
    }
    try expect(
        !duplicate.ok && duplicate.error?.code == "invalid-message",
        "A duplicate in-flight requestId must fail with invalid-message."
    )

    let completion = CommandResult(
        requestId: "close-1",
        command: "close-tabs",
        sourceId: "source-1",
        ok: true,
        result: .object([:])
    )
    try sendMessage(completion, to: host)
    guard let relayed = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must answer the original command."
        )
    }
    try expect(
        relayed == completion,
        "The original command must still complete after a duplicate was rejected."
    )

    // The in-flight cap is 64 per consumer; the 65th command is rejected.
    for index in 0..<64 {
        try sendMessage(
            CloseTabsCommand(
                type: "close-tabs",
                requestId: "cap-\(index)",
                sourceId: "source-1",
                tabIds: [1]
            ),
            to: tool
        )
    }
    try sendMessage(
        CloseTabsCommand(
            type: "close-tabs",
            requestId: "cap-overflow",
            sourceId: "source-1",
            tabIds: [1]
        ),
        to: tool
    )
    guard let overflow = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must reject commands over the in-flight cap."
        )
    }
    try expect(
        !overflow.ok && overflow.error?.code == "too-many-commands",
        "The command after the in-flight cap must fail with too-many-commands."
    )
}

private func testBridgeRoutesResultsOnlyToOrigin() throws {
    let socketPath = "/tmp/nostos-swift-origin-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [tab(id: 1, active: true), tab(id: 2)]
        ),
        to: host
    )

    let first = try connectClient(to: socketPath)
    defer { Darwin.close(first) }
    let second = try connectClient(to: socketPath)
    defer { Darwin.close(second) }
    for tool in [first, second] {
        try sendMessage(consumerHello(), to: tool)
        _ = try readMessage(HelloResultMessage.self, from: tool)
        _ = try readMessage(TabsSnapshot.self, from: tool)
    }

    try sendMessage(
        ActivateTab(tabId: 2, requestId: "request-a", sourceId: "source-1"),
        to: first
    )
    _ = try readMessage(ActivateTab.self, from: host)
    try sendMessage(
        CommandResult(
            requestId: "request-a",
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object([:])
        ),
        to: host
    )
    guard try readMessage(CommandResult.self, from: first) != nil else {
        throw TestFailure(description: "Origin must receive its result.")
    }
    let quiet = try readLine(from: second, timeout: 0.2)
    try expect(
        quiet == nil,
        "Non-origin consumers must not receive command results."
    )
}

private func testBridgeReportsUnknownOutcomes() throws {
    let socketPath = "/tmp/nostos-swift-unknown-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [tab(id: 1, active: true), tab(id: 2)]
        ),
        to: host
    )

    let tool = try connectClient(to: socketPath)
    defer { Darwin.close(tool) }
    try sendMessage(consumerHello(), to: tool)
    _ = try readMessage(HelloResultMessage.self, from: tool)
    _ = try readMessage(TabsSnapshot.self, from: tool)

    try sendMessage(
        ActivateTab(tabId: 2, requestId: "request-x", sourceId: "source-1"),
        to: tool
    )
    guard try readMessage(ActivateTab.self, from: host) != nil else {
        throw TestFailure(description: "Bridge must dispatch the command.")
    }

    Darwin.close(host)
    guard let result = try readMessage(CommandResult.self, from: tool) else {
        throw TestFailure(
            description: "Bridge must report unknown outcomes when the source drops."
        )
    }
    try expect(
        !result.ok && result.error?.code == "outcome-unknown",
        "A disconnected producer must yield an outcome-unknown error."
    )
}

private func testSwitchLogWritesAndRotates() throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("nostos-switch-log-\(UUID().uuidString)")
    defer {
        try? FileManager.default.removeItem(at: directory)
    }

    let log = SwitchLog(directoryURL: directory, maxBytes: 4_096)
    log.record(["tabId": 1, "ok": true, "totalMs": 42.5])
    log.record([
        "tabId": 2,
        "ok": false,
        "totalMs": 310.2,
        "extensionPhases": ["get": 3.0, "activate": 280.1]
    ])

    let contents = try String(contentsOf: log.logFileURL, encoding: .utf8)
    let lines = contents.split(separator: "\n").map(String.init)
    try expect(
        lines.count == 2,
        "Switch log must append one JSON line per entry."
    )
    let first = try JSONSerialization.jsonObject(
        with: Data(lines[0].utf8)
    ) as? [String: Any]
    try expect(
        first?["tabId"] as? Int == 1
            && first?["ok"] as? Bool == true
            && first?["time"] is String,
        "Switch log entries must carry tab, result, and time."
    )
    let second = try JSONSerialization.jsonObject(
        with: Data(lines[1].utf8)
    ) as? [String: Any]
    try expect(
        second?["extensionPhases"] != nil,
        "Switch log entries must keep nested timings."
    )

    let rotating = SwitchLog(directoryURL: directory, maxBytes: 180)
    for index in 0..<20 {
        rotating.record(["tabId": index, "ok": true, "totalMs": 10.0])
    }
    let rotated = directory.appendingPathComponent("switcher.log.1")
    try expect(
        FileManager.default.fileExists(atPath: rotated.path),
        "A full switch log must rotate to switcher.log.1."
    )
    let size = try FileManager.default
        .attributesOfItem(atPath: rotating.logFileURL.path)[.size] as? Int ?? 0
    try expect(
        size <= 180,
        "The current switch log must stay under its cap."
    )
}

private func testBridgeLogsSwitcherActivations() throws {
    let socketPath = "/tmp/nostos-swift-switchlog-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("nostos-bridge-switch-log-\(UUID().uuidString)")
    defer {
        try? FileManager.default.removeItem(at: directory)
    }

    let log = SwitchLog(directoryURL: directory)
    let bridge = TabBridge(socketPath: socketPath, switchLog: log)
    var receivedSnapshot: TabsSnapshot?
    bridge.onSnapshot = { receivedSnapshot = $0 }
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [tab(id: 1, active: true), tab(id: 2)]
        ),
        to: host
    )
    _ = try waitForSnapshot(receivedSnapshot)

    bridge.activate(tabId: 2, windowId: 1)
    guard let forwarded = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must dispatch the switcher activation."
        )
    }
    try expect(
        forwarded.windowId == 1,
        "Switcher activations must carry the tab's window."
    )
    try sendMessage(
        CommandResult(
            requestId: forwarded.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object([
                "tabId": .number(2),
                "windowId": .number(1),
                "discarded": .bool(true),
                "timings": .object([
                    "get": .number(3),
                    "focus": .number(4),
                    "activate": .number(250),
                    "total": .number(257)
                ])
            ])
        ),
        to: host
    )

    let logURL = log.logFileURL
    let deadline = Date().addingTimeInterval(1)
    while !FileManager.default.fileExists(atPath: logURL.path)
        && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    let contents = try String(contentsOf: logURL, encoding: .utf8)
    guard let line = contents.split(separator: "\n").first else {
        throw TestFailure(
            description: "Bridge must log switcher activations."
        )
    }
    let entry = try JSONSerialization.jsonObject(
        with: Data(line.utf8)
    ) as? [String: Any]
    try expect(
        entry?["tabId"] as? Int == 2
            && entry?["ok"] as? Bool == true
            && entry?["discarded"] as? Bool == true,
        "The switch log must record the tab and restore state."
    )
    let phases = entry?["extensionPhases"] as? [String: Any]
    try expect(
        phases?["activate"] as? Double == 250,
        "The switch log must keep extension phase timings."
    )
    try expect(
        (entry?["totalMs"] as? Double ?? 0) > 0,
        "The switch log must record the app round trip."
    )
}

private func testBridgeCoalescesRapidSwitcherActivations() throws {
    let socketPath = "/tmp/nostos-swift-coalesce-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("nostos-bridge-coalesce-\(UUID().uuidString)")
    defer {
        try? FileManager.default.removeItem(at: directory)
    }

    let log = SwitchLog(directoryURL: directory)
    let bridge = TabBridge(socketPath: socketPath, switchLog: log)
    var receivedSnapshot: TabsSnapshot?
    bridge.onSnapshot = { receivedSnapshot = $0 }
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    defer { Darwin.close(host) }
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: [
                tab(id: 1, active: true),
                tab(id: 2),
                tab(id: 3),
                tab(id: 4),
                tab(id: 5)
            ]
        ),
        to: host
    )
    _ = try waitForSnapshot(receivedSnapshot)

    bridge.activate(tabId: 2, windowId: 1)
    guard let first = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must dispatch the first activation."
        )
    }
    try expect(first.tabId == 2, "The first activation must reach Chrome.")

    // A burst while the first switch is unanswered keeps only the newest
    // target instead of forwarding every press.
    bridge.activate(tabId: 3, windowId: 1)
    bridge.activate(tabId: 4, windowId: 1)
    bridge.activate(tabId: 5, windowId: 1)
    let waiting = try readLine(from: host, timeout: 0.3)
    try expect(
        waiting == nil,
        "Queued activations must wait for the in-flight switch."
    )

    try sendMessage(
        CommandResult(
            requestId: first.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object(["tabId": .number(2)])
        ),
        to: host
    )
    guard let replay = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must replay the newest queued activation."
        )
    }
    try expect(
        replay.tabId == 5 && replay.windowId == 1,
        "Only the newest activation of a burst must replay."
    )
    try sendMessage(
        CommandResult(
            requestId: replay.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object(["tabId": .number(5)])
        ),
        to: host
    )
    let drained = try readLine(from: host, timeout: 0.3)
    try expect(
        drained == nil,
        "Superseded activations must not be replayed."
    )

    let entries = try switchLogEntries(log, count: 2)
    try expect(
        entries.count == 2
            && entries[0]["tabId"] as? Int == 2
            && entries[1]["tabId"] as? Int == 5,
        "The switch log must record only the switches that ran."
    )
}

private func testBridgeSkipsRedundantAndDropsQueuedActivations() throws {
    let socketPath = "/tmp/nostos-swift-dedupe-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("nostos-bridge-dedupe-\(UUID().uuidString)")
    defer {
        try? FileManager.default.removeItem(at: directory)
    }

    let log = SwitchLog(directoryURL: directory)
    let bridge = TabBridge(socketPath: socketPath, switchLog: log)
    var receivedSnapshot: TabsSnapshot?
    bridge.onSnapshot = { receivedSnapshot = $0 }
    try bridge.start()
    defer { bridge.stop() }

    let host = try connectClient(to: socketPath)
    try sendMessage(producerHello(sourceId: "source-1"), to: host)
    _ = try readMessage(HelloResultMessage.self, from: host)
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-1",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 1,
            activeTabId: 1,
            tabs: (1...5).map { tab(id: $0, active: $0 == 1) }
        ),
        to: host
    )
    _ = try waitForSnapshot(receivedSnapshot)

    // A repeated press for the tab that is already activating needs no
    // replay once the in-flight switch succeeds.
    bridge.activate(tabId: 2, windowId: 1)
    guard let first = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must dispatch the first activation."
        )
    }
    try expect(first.tabId == 2, "The first activation must reach Chrome.")
    bridge.activate(tabId: 2, windowId: 1)
    try sendMessage(
        CommandResult(
            requestId: first.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object(["tabId": .number(2)])
        ),
        to: host
    )
    let redundant = try readLine(from: host, timeout: 0.3)
    try expect(
        redundant == nil,
        "A redundant activation must not replay after success."
    )

    // A failed switch replays the newest queued target.
    bridge.activate(tabId: 3, windowId: 1)
    guard let failing = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must dispatch the failing activation."
        )
    }
    try expect(failing.tabId == 3, "The failing activation must reach Chrome.")
    bridge.activate(tabId: 3, windowId: 1)
    try sendMessage(
        CommandResult(
            requestId: failing.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: false,
            error: ProtocolFailure.tabNotFound("No tab with id 3.")
        ),
        to: host
    )
    guard let retry = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must replay the queued activation after a failure."
        )
    }
    try expect(
        retry.tabId == 3,
        "A queued activation must replay after a failed switch."
    )
    try sendMessage(
        CommandResult(
            requestId: retry.requestId,
            command: "activate-tab",
            sourceId: "source-1",
            ok: true,
            result: .object(["tabId": .number(3)])
        ),
        to: host
    )
    let settled = try readLine(from: host, timeout: 0.3)
    try expect(
        settled == nil,
        "A successful replay must not trigger more activations."
    )

    // A switch still queued when Chrome disconnects is dropped, and the
    // bridge recovers when a new source connects.
    bridge.activate(tabId: 4, windowId: 1)
    guard let inFlight = try readMessage(ActivateTab.self, from: host) else {
        throw TestFailure(
            description: "Bridge must dispatch the last activation."
        )
    }
    try expect(inFlight.tabId == 4, "The last activation must reach Chrome.")
    bridge.activate(tabId: 5, windowId: 1)
    Darwin.close(host)

    let entries = try switchLogEntries(log, count: 5)
    try expect(
        entries.count == 5
            && entries[3]["tabId"] as? Int == 4
            && (entries[3]["error"] as? [String: Any])?["code"]
                as? String == "outcome-unknown"
            && entries[4]["tabId"] as? Int == 5
            && (entries[4]["error"] as? [String: Any])?["code"]
                as? String == "source-disconnected",
        "Disconnecting must close out the in-flight switch and drop the queued one."
    )

    let nextHost = try connectClient(to: socketPath)
    defer { Darwin.close(nextHost) }
    try sendMessage(producerHello(sourceId: "source-2"), to: nextHost)
    _ = try readMessage(HelloResultMessage.self, from: nextHost)
    receivedSnapshot = nil
    try sendMessage(
        TabsSnapshot(
            type: "tabs-snapshot",
            sourceId: "source-2",
            profileId: "profile-1",
            revision: 1,
            generatedAt: 2,
            activeTabId: 1,
            tabs: (1...5).map { tab(id: $0, active: $0 == 1) }
        ),
        to: nextHost
    )
    _ = try waitForSnapshot(receivedSnapshot)

    bridge.activate(tabId: 2, windowId: 1)
    guard let recovered = try readMessage(ActivateTab.self, from: nextHost) else {
        throw TestFailure(
            description: "Bridge must activate through a new source."
        )
    }
    try expect(
        recovered.tabId == 2 && recovered.sourceId == "source-2",
        "The bridge must recover after the source reconnects."
    )
    try sendMessage(
        CommandResult(
            requestId: recovered.requestId,
            command: "activate-tab",
            sourceId: "source-2",
            ok: true,
            result: .object(["tabId": .number(2)])
        ),
        to: nextHost
    )
}

private func testBridgeRoundTrip() throws {
    let socketPath = "/tmp/nostos-swift-test-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    var receivedSnapshot: TabsSnapshot?
    var receivedPreview: TabPreviewImage?
    var receivedFavicon: TabFaviconImage?
    bridge.onSnapshot = { snapshot in
        receivedSnapshot = snapshot
    }
    bridge.onPreview = { preview in
        receivedPreview = preview
    }
    bridge.onFavicon = { favicon in
        receivedFavicon = favicon
    }
    try bridge.start()
    defer { bridge.stop() }

    let descriptor = try connectClient(to: socketPath)
    defer { Darwin.close(descriptor) }
    try sendMessage(producerHello(sourceId: testSourceId), to: descriptor)
    guard try readMessage(HelloResultMessage.self, from: descriptor) != nil
    else {
        throw TestFailure(description: "Bridge must answer the producer hello.")
    }

    let sentSnapshot = snapshot(tabCount: 3, activeTabId: 1)
    var snapshotData = try JSONEncoder().encode(sentSnapshot)
    snapshotData.append(0x0A)
    let writeResult = snapshotData.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress, snapshotData.count)
    }
    try expect(
        writeResult == snapshotData.count,
        "Test client must send a complete snapshot."
    )

    let deadline = Date().addingTimeInterval(1)
    while receivedSnapshot == nil && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    try expect(
        receivedSnapshot == sentSnapshot,
        "Bridge must decode snapshots from the native host."
    )

    let preview = TabPreview(
        type: "tab-preview",
        tabId: 2,
        capturedAt: 42,
        dataUrl: try imageDataUrl(width: 1_200, height: 800)
    )
    var previewData = try JSONEncoder().encode(preview)
    previewData.append(0x0A)
    let previewWriteResult = previewData.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress, previewData.count)
    }
    try expect(
        previewWriteResult == previewData.count,
        "Test client must send a complete preview."
    )
    let previewDeadline = Date().addingTimeInterval(1)
    while receivedPreview == nil && Date() < previewDeadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    try expect(
        receivedPreview?.tabId == 2
            && receivedPreview?.capturedAt == 42,
        "Bridge must decode preview images off the switching path."
    )
    try expect(
        receivedPreview?.image.size.width ?? .infinity <= 404
            && receivedPreview?.image.size.height ?? .infinity <= 404,
        "Bridge must downsample previews to display-sized images."
    )

    let favicon = TabFavicon(
        type: "tab-favicon",
        tabId: 2,
        pageUrl: "https://2.example.com",
        dataUrl: try imageDataUrl(width: 256, height: 256)
    )
    var faviconData = try JSONEncoder().encode(favicon)
    faviconData.append(0x0A)
    let faviconWriteResult = faviconData.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress, faviconData.count)
    }
    try expect(
        faviconWriteResult == faviconData.count,
        "Test client must send a complete favicon."
    )
    let faviconDeadline = Date().addingTimeInterval(1)
    while receivedFavicon == nil && Date() < faviconDeadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    try expect(
        receivedFavicon?.tabId == 2
            && receivedFavicon?.pageUrl == "https://2.example.com",
        "Bridge must decode favicon images before popup rendering."
    )
    try expect(
        receivedFavicon?.image.size.width ?? .infinity <= 64
            && receivedFavicon?.image.size.height ?? .infinity <= 64,
        "Bridge must downsample favicons to display-sized images."
    )

    bridge.activate(tabId: 2, windowId: 1)
    var response = [UInt8](repeating: 0, count: 256)
    let responseLength = Darwin.read(
        descriptor,
        &response,
        response.count
    )
    try expect(responseLength > 0, "Bridge must send activation requests.")
    let responseObject = try JSONSerialization.jsonObject(
        with: Data(response.prefix(responseLength))
    ) as? [String: Any]
    try expect(
        responseObject?["type"] as? String == "activate-tab"
            && responseObject?["tabId"] as? Int == 2
            && responseObject?["windowId"] as? Int == 1
            && responseObject?["requestId"] != nil
            && responseObject?["sourceId"] as? String == testSourceId,
        "Activation requests must carry request, source, and window identity."
    )
}

private func testBridgeAcceptsImagesBeforeFirstSnapshot() throws {
    let socketPath = "/tmp/nostos-swift-early-images-\(getpid()).sock"
    defer {
        try? FileManager.default.removeItem(atPath: socketPath)
    }

    let bridge = TabBridge(socketPath: socketPath)
    var receivedSnapshot: TabsSnapshot?
    var receivedPreview: TabPreviewImage?
    var receivedFavicon: TabFaviconImage?
    bridge.onSnapshot = { receivedSnapshot = $0 }
    bridge.onPreview = { receivedPreview = $0 }
    bridge.onFavicon = { receivedFavicon = $0 }
    try bridge.start()
    defer { bridge.stop() }

    let descriptor = try connectClient(to: socketPath)
    defer { Darwin.close(descriptor) }
    try sendMessage(producerHello(sourceId: testSourceId), to: descriptor)
    guard try readMessage(HelloResultMessage.self, from: descriptor) != nil
    else {
        throw TestFailure(description: "Bridge must answer the producer hello.")
    }

    let messages = [
        try JSONEncoder().encode(
            TabPreview(
                type: "tab-preview",
                tabId: 1,
                capturedAt: 42,
                dataUrl: try imageDataUrl(width: 1_200, height: 800)
            )
        ),
        try JSONEncoder().encode(
            TabFavicon(
                type: "tab-favicon",
                tabId: 1,
                pageUrl: "https://1.example.com",
                dataUrl: try imageDataUrl(width: 32, height: 32)
            )
        ),
        try JSONEncoder().encode(snapshot(tabCount: 3, activeTabId: 1))
    ]
    for message in messages {
        var data = message
        data.append(0x0A)
        let writeResult = data.withUnsafeBytes {
            Darwin.write(descriptor, $0.baseAddress, data.count)
        }
        try expect(
            writeResult == data.count,
            "Test client must send complete messages."
        )
    }

    let deadline = Date().addingTimeInterval(1)
    while (
        receivedPreview == nil
            || receivedFavicon == nil
            || receivedSnapshot == nil
    ) && Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    try expect(
        receivedSnapshot != nil,
        "Bridge must decode a snapshot from a reconnecting host."
    )
    try expect(
        receivedSnapshot?.sourceId == testSourceId,
        "Bridge must accept identity-bearing snapshots after a hello."
    )
    try expect(
        receivedPreview?.tabId == 1,
        "Bridge must keep previews sent before the first snapshot."
    )
    try expect(
        receivedFavicon?.tabId == 1,
        "Bridge must keep favicons sent before the first snapshot."
    )
}

private func testKeyboardRouting() throws {
    try expect(
        keyboardIntent(
            kind: .keyDown,
            keyCode: SwitcherKeyCode.tab,
            controlPressed: true,
            shiftPressed: false,
            isSwitching: false,
            isChromeFrontmost: true
        ) == .begin,
        "Control+Tab in Chrome must begin switching."
    )
    try expect(
        keyboardIntent(
            kind: .keyDown,
            keyCode: SwitcherKeyCode.tab,
            controlPressed: true,
            shiftPressed: true,
            isSwitching: true,
            isChromeFrontmost: true
        ) == .move(-1),
        "Shift+Tab must move backward."
    )
    try expect(
        keyboardIntent(
            kind: .keyDown,
            keyCode: SwitcherKeyCode.rightArrow,
            controlPressed: true,
            shiftPressed: false,
            isSwitching: true,
            isChromeFrontmost: true
        ) == .move(1),
        "Right Arrow must move forward."
    )
    try expect(
        keyboardIntent(
            kind: .flagsChanged,
            keyCode: 0,
            controlPressed: false,
            shiftPressed: false,
            isSwitching: true,
            isChromeFrontmost: true
        ) == .finish,
        "Releasing Control must finish switching."
    )
    try expect(
        keyboardIntent(
            kind: .keyDown,
            keyCode: SwitcherKeyCode.tab,
            controlPressed: true,
            shiftPressed: false,
            isSwitching: false,
            isChromeFrontmost: false
        ) == .passThrough,
        "Control+Tab outside Chrome must remain untouched."
    )
}

do {
    try testUsesOnlyFiveTabsAndSelectsPrevious()
    try testMaximumTabsCanChange()
    try testOverflowUsesCenteredBalancedRows()
    try testNavigationWraps()
    try testPointerSelectionUsesKeyboardSelectionState()
    try testHoverRequiresPointerMovement()
    try testRefreshKeepsSelection()
    try testOpenSwitcherKeepsRenderedTabsStable()
    try testPreviewFieldsDecode()
    try testGroupFieldsDecodeAndReencode()
    try testSwitchLogWritesAndRotates()
    try testBridgeLogsSwitcherActivations()
    try testBridgeCoalescesRapidSwitcherActivations()
    try testBridgeSkipsRedundantAndDropsQueuedActivations()
    try testPreviewStoreRetainsImageUntilReplacement()
    try testFaviconStoreMatchesCurrentPage()
    try testBridgeRoundTrip()
    try testBridgeAcceptsImagesBeforeFirstSnapshot()
    try testBridgeServesV1ToolClients()
    try testBridgeRoutesGenericCommands()
    try testBridgeCommandPreconditions()
    try testBridgeRoutesResultsOnlyToOrigin()
    try testBridgeReportsUnknownOutcomes()
    try testKeyboardRouting()
    print("Swift switcher model tests passed.")
} catch {
    FileHandle.standardError.write(
        Data("Swift switcher model tests failed: \(error)\n".utf8)
    )
    exit(1)
}
