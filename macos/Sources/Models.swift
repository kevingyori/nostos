import Foundation

struct TabSummary: Codable, Equatable, Identifiable {
    let id: Int
    let windowId: Int
    let index: Int
    let active: Bool
    let pinned: Bool
    let title: String
    let url: String
    let favIconUrl: String?
    let previewCapturedAt: Double?
    let lastAccessed: Double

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
    let generatedAt: Double
    let activeTabId: Int?
    let tabs: [TabSummary]
}

struct ActivateTab: Codable, Equatable {
    let type: String
    let tabId: Int

    init(tabId: Int) {
        type = "activate-tab"
        self.tabId = tabId
    }
}

struct ActivationResult: Codable, Equatable {
    let type: String
    let tabId: Int
    let ok: Bool
    let error: String?

    init(tabId: Int, ok: Bool, error: String? = nil) {
        type = "activation-result"
        self.tabId = tabId
        self.ok = ok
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

struct SwitcherState: Equatable {
    static let defaultMaximumTabs = 5

    private(set) var tabs: [TabSummary] = []
    private(set) var activeTabId: Int?
    private(set) var selectedIndex: Int?
    private(set) var isSwitching = false
    private(set) var maximumTabs: Int

    init(maximumTabs: Int = Self.defaultMaximumTabs) {
        self.maximumTabs = maximumTabs
    }

    var selectedTab: TabSummary? {
        guard let selectedIndex, tabs.indices.contains(selectedIndex) else {
            return nil
        }
        return tabs[selectedIndex]
    }

    mutating func update(_ snapshot: TabsSnapshot) {
        guard !isSwitching else {
            return
        }

        let selectedTabId = selectedTab?.id
        tabs = Array(snapshot.tabs.prefix(maximumTabs))
        activeTabId = snapshot.activeTabId

        if isSwitching,
           let selectedTabId,
           let retainedIndex = tabs.firstIndex(where: { $0.id == selectedTabId }) {
            selectedIndex = retainedIndex
        } else {
            selectedIndex = initialSelectionIndex()
        }
    }

    mutating func begin() -> Bool {
        guard tabs.contains(where: { $0.id != activeTabId }) else {
            return false
        }

        isSwitching = true
        selectedIndex = initialSelectionIndex()
        return selectedIndex != nil
    }

    mutating func setMaximumTabs(
        _ maximumTabs: Int,
        snapshot: TabsSnapshot?
    ) {
        self.maximumTabs = maximumTabs
        if let snapshot {
            update(snapshot)
        } else if tabs.count > maximumTabs {
            tabs = Array(tabs.prefix(maximumTabs))
            selectedIndex = initialSelectionIndex()
        }
    }

    mutating func move(by offset: Int) {
        guard isSwitching, !tabs.isEmpty else {
            return
        }

        let currentIndex = selectedIndex ?? 0
        selectedIndex = (currentIndex + offset + tabs.count) % tabs.count
    }

    @discardableResult
    mutating func select(tabId: Int) -> Bool {
        guard isSwitching,
              let index = tabs.firstIndex(where: { $0.id == tabId }),
              selectedIndex != index else {
            return false
        }

        selectedIndex = index
        return true
    }

    mutating func finish() -> Int? {
        guard isSwitching else {
            return nil
        }

        isSwitching = false
        let selectedTabId = selectedTab?.id
        selectedIndex = initialSelectionIndex()
        return selectedTabId
    }

    private func initialSelectionIndex() -> Int? {
        tabs.firstIndex(where: { $0.id != activeTabId })
    }
}
