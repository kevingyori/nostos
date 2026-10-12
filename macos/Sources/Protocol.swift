import Foundation

/// Wire contract shared with `docs/protocol.md`. Version 1 is the hello
/// protocol; components update together and there is no version 0 translation.
enum ProtocolVersion {
    static let current = 1
    static let maxLineBytes = 8 * 1024 * 1024
    static let maxConnectionQueueBytes = 16 * 1024 * 1024
    static let maxInFlightCommands = 64
}

struct ProtocolRange: Codable, Equatable {
    var min: Int
    var max: Int
}

struct ProtocolLimits: Codable, Equatable {
    var maxLineBytes: Int
    var maxInFlightCommands: Int
}

struct ProtocolFailure: Codable, Equatable {
    var code: String
    var message: String
    var retryable: Bool

    static func sourceDisconnected(_ message: String) -> ProtocolFailure {
        ProtocolFailure(code: "source-disconnected", message: message, retryable: true)
    }

    static func outcomeUnknown(_ message: String) -> ProtocolFailure {
        ProtocolFailure(code: "outcome-unknown", message: message, retryable: false)
    }

    static func tabNotFound(_ message: String) -> ProtocolFailure {
        ProtocolFailure(code: "tab-not-found", message: message, retryable: false)
    }

    static func invalidMessage(_ message: String) -> ProtocolFailure {
        ProtocolFailure(code: "invalid-message", message: message, retryable: false)
    }

    static func tooManyCommands() -> ProtocolFailure {
        ProtocolFailure(
            code: "too-many-commands",
            message: "Too many commands are already in flight.",
            retryable: true
        )
    }
}

struct ClientInfo: Codable, Equatable {
    var name: String
    var version: String
    var instanceId: String
}

struct SourceInfo: Codable, Equatable {
    var sourceId: String
    var profileId: String?
    var extensionVersion: String?
}

struct HelloMessage: Codable, Equatable {
    var type: String
    var role: String
    var protocolRange: ProtocolRange
    var client: ClientInfo
    var source: SourceInfo? = nil
    var receive: [String]? = nil
    var publish: [String]? = nil
    var commands: [String]? = nil

    private enum CodingKeys: String, CodingKey {
        case type
        case role
        case protocolRange = "protocol"
        case client
        case source
        case receive
        case publish
        case commands
    }
}

struct SourceStatus: Codable, Equatable {
    var sourceId: String
    var profileId: String?
    var extensionVersion: String?
    var revision: Int?
    var commands: [String]?
}

struct HelloResultMessage: Codable, Equatable {
    var type: String
    var ok: Bool
    var version: Int?
    var hubVersion: String?
    var limits: ProtocolLimits?
    var source: SourceStatus?
    var error: ProtocolFailure?

    static func success(
        _ version: Int,
        source: SourceStatus? = nil
    ) -> HelloResultMessage {
        HelloResultMessage(
            type: "hello-result",
            ok: true,
            version: version,
            hubVersion: Self.hubVersion,
            limits: ProtocolLimits(
                maxLineBytes: ProtocolVersion.maxLineBytes,
                maxInFlightCommands: ProtocolVersion.maxInFlightCommands
            ),
            source: source
        )
    }

    static func failure(_ error: ProtocolFailure) -> HelloResultMessage {
        HelloResultMessage(type: "hello-result", ok: false, error: error)
    }

    static var hubVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
            ?? "4.8.0"
    }
}

func negotiateProtocolVersion(_ range: ProtocolRange) -> Int? {
    let version = Swift.min(range.max, ProtocolVersion.current)
    if version < Swift.max(range.min, ProtocolVersion.current) {
        return nil
    }
    return version
}

/// Minimal dynamic JSON value for command results, which carry arbitrary
/// per-command payloads.
enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case let .bool(value):
            try container.encode(value)
        case let .number(value):
            try container.encode(value)
        case let .string(value):
            try container.encode(value)
        case let .array(value):
            try container.encode(value)
        case let .object(value):
            try container.encode(value)
        }
    }
}

struct TabGroup: Codable, Equatable {
    let id: Int
    let windowId: Int
    let title: String
    let color: String
    let collapsed: Bool
}

struct TabSummary: Codable, Equatable, Identifiable {
    let id: Int
    let windowId: Int
    let index: Int
    let active: Bool
    let pinned: Bool
    let groupId: Int?
    let muted: Bool
    let audible: Bool
    let discarded: Bool
    let title: String
    let url: String
    let favIconUrl: String?
    let previewCapturedAt: Double?
    let lastAccessed: Double

    init(
        id: Int,
        windowId: Int,
        index: Int,
        active: Bool,
        pinned: Bool,
        title: String,
        url: String,
        favIconUrl: String?,
        previewCapturedAt: Double?,
        lastAccessed: Double,
        groupId: Int? = nil,
        muted: Bool = false,
        audible: Bool = false,
        discarded: Bool = false
    ) {
        self.id = id
        self.windowId = windowId
        self.index = index
        self.active = active
        self.pinned = pinned
        self.title = title
        self.url = url
        self.favIconUrl = favIconUrl
        self.previewCapturedAt = previewCapturedAt
        self.lastAccessed = lastAccessed
        self.groupId = groupId
        self.muted = muted
        self.audible = audible
        self.discarded = discarded
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case windowId
        case index
        case active
        case pinned
        case groupId
        case muted
        case audible
        case discarded
        case title
        case url
        case favIconUrl
        case previewCapturedAt
        case lastAccessed
    }

    /// Version 1 additions are optional, so decode them defensively; a
    /// snapshot from an extension that has not been reloaded yet must still
    /// work.
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(Int.self, forKey: .id)
        windowId = try container.decode(Int.self, forKey: .windowId)
        index = try container.decode(Int.self, forKey: .index)
        active = try container.decode(Bool.self, forKey: .active)
        pinned = try container.decode(Bool.self, forKey: .pinned)
        groupId = try container.decodeIfPresent(Int.self, forKey: .groupId)
        muted = try container.decodeIfPresent(Bool.self, forKey: .muted)
            ?? false
        audible = try container.decodeIfPresent(Bool.self, forKey: .audible)
            ?? false
        discarded = try container.decodeIfPresent(
            Bool.self,
            forKey: .discarded
        ) ?? false
        title = try container.decode(String.self, forKey: .title)
        url = try container.decode(String.self, forKey: .url)
        favIconUrl = try container.decodeIfPresent(
            String.self,
            forKey: .favIconUrl
        )
        previewCapturedAt = try container.decodeIfPresent(
            Double.self,
            forKey: .previewCapturedAt
        )
        lastAccessed = try container.decode(Double.self, forKey: .lastAccessed)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(windowId, forKey: .windowId)
        try container.encode(index, forKey: .index)
        try container.encode(active, forKey: .active)
        try container.encode(pinned, forKey: .pinned)
        // `groupId` stays present as null when ungrouped; encode the optional
        // directly instead of using encodeIfPresent.
        try container.encode(groupId, forKey: .groupId)
        try container.encode(muted, forKey: .muted)
        try container.encode(audible, forKey: .audible)
        try container.encode(discarded, forKey: .discarded)
        try container.encode(title, forKey: .title)
        try container.encode(url, forKey: .url)
        try container.encodeIfPresent(favIconUrl, forKey: .favIconUrl)
        try container.encodeIfPresent(
            previewCapturedAt,
            forKey: .previewCapturedAt
        )
        try container.encode(lastAccessed, forKey: .lastAccessed)
    }

    var displayHost: String {
        guard let host = URL(string: url)?.host(), !host.isEmpty else {
            return URL(string: url)?.scheme ?? url
        }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    var monogram: String {
        let source = displayHost.isEmpty ? title : displayHost
        return String(source.prefix(1)).uppercased()
    }

    var faviconURL: URL? {
        guard let favIconUrl, !favIconUrl.isEmpty else {
            return nil
        }
        return URL(string: favIconUrl)
    }
}

struct TabsSnapshot: Codable, Equatable {
    let type: String
    let sourceId: String
    let profileId: String?
    let revision: Int
    let generatedAt: Double
    let activeTabId: Int?
    let groups: [TabGroup]?
    let tabs: [TabSummary]

    init(
        type: String,
        sourceId: String,
        profileId: String? = nil,
        revision: Int,
        generatedAt: Double,
        activeTabId: Int?,
        tabs: [TabSummary],
        groups: [TabGroup]? = nil
    ) {
        self.type = type
        self.sourceId = sourceId
        self.profileId = profileId
        self.revision = revision
        self.generatedAt = generatedAt
        self.activeTabId = activeTabId
        self.groups = groups
        self.tabs = tabs
    }
}

struct ActivateTab: Codable, Equatable {
    let type: String
    let requestId: String
    let sourceId: String
    let tabId: Int
    /// The window that owns `tabId`, resolved from the client's snapshot. It
    /// lets the extension skip its own tab lookup; a nil window falls back to
    /// one before the switch.
    let windowId: Int?

    init(tabId: Int, windowId: Int? = nil, requestId: String, sourceId: String) {
        type = "activate-tab"
        self.requestId = requestId
        self.sourceId = sourceId
        self.tabId = tabId
        self.windowId = windowId
    }
}

/// The routing envelope every phase 2 command shares. The app forwards the
/// original payload bytes to the producer, so it never has to understand
/// command-specific fields.
struct CommandMessage: Decodable, Equatable {
    let type: String
    let requestId: String
    let sourceId: String
}

struct CommandResult: Codable, Equatable {
    let type: String
    let requestId: String
    let command: String
    let sourceId: String
    let ok: Bool
    let result: JSONValue?
    let error: ProtocolFailure?

    init(
        requestId: String,
        command: String,
        sourceId: String,
        ok: Bool,
        result: JSONValue? = nil,
        error: ProtocolFailure? = nil
    ) {
        type = "command-result"
        self.requestId = requestId
        self.command = command
        self.sourceId = sourceId
        self.ok = ok
        self.result = result
        self.error = error
    }
}

struct TabPreview: Codable, Equatable {
    let type: String
    let tabId: Int
    let capturedAt: Double
    let dataUrl: String
}

struct TabFavicon: Codable, Equatable {
    let type: String
    let tabId: Int
    let pageUrl: String
    let dataUrl: String
}

/// A bounded output queue with two priority classes and coalescing.
/// Urgent lines (commands, results, handshakes) leave before normal lines
/// (snapshots and images). Replaceable state coalesces by key so it never
/// queues up behind itself.
final class BoundedLineQueue {
    private final class Item {
        let data: Data
        let coalesceKey: String?
        var stale = false

        init(data: Data, coalesceKey: String?) {
            self.data = data
            self.coalesceKey = coalesceKey
        }
    }

    private var urgent: [Item] = []
    private var normal: [Item] = []
    private var keyed: [String: Item] = [:]
    private(set) var bytes = 0

    let maxBytes: Int

    init(maxBytes: Int = ProtocolVersion.maxConnectionQueueBytes) {
        self.maxBytes = maxBytes
    }

    var isEmpty: Bool {
        urgent.isEmpty && normal.isEmpty
    }

    /// Returns false when the queue would exceed its cap.
    func enqueue(_ data: Data, urgent: Bool, coalesceKey: String? = nil) -> Bool {
        if let coalesceKey, let existing = keyed[coalesceKey] {
            existing.stale = true
            bytes -= existing.data.count
        }
        guard bytes + data.count <= maxBytes else {
            return false
        }

        let item = Item(data: data, coalesceKey: coalesceKey)
        if urgent {
            self.urgent.append(item)
        } else {
            normal.append(item)
        }
        bytes += data.count
        if let coalesceKey {
            keyed[coalesceKey] = item
        }
        return true
    }

    func dequeue() -> Data? {
        let item = shiftItem(from: &urgent) ?? shiftItem(from: &normal)
        guard let item else {
            return nil
        }
        bytes -= item.data.count
        if let coalesceKey = item.coalesceKey {
            keyed.removeValue(forKey: coalesceKey)
        }
        return item.data
    }

    func clear() {
        urgent.removeAll()
        normal.removeAll()
        keyed.removeAll()
        bytes = 0
    }

    private func shiftItem(from items: inout [Item]) -> Item? {
        while !items.isEmpty {
            let item = items.removeFirst()
            if !item.stale {
                return item
            }
        }
        return nil
    }
}
