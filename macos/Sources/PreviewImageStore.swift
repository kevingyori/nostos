import AppKit

final class PreviewImageStore {
    private var previews: [Int: TabPreviewImage] = [:]

    func update(state: SwitcherState) {
        var visibleTabIds = Set<Int>()
        visibleTabIds.reserveCapacity(state.tabs.count)
        for tab in state.tabs {
            if tab.previewCapturedAt != nil {
                visibleTabIds.insert(tab.id)
            }
        }
        previews = previews.filter { visibleTabIds.contains($0.key) }
    }

    @discardableResult
    func update(preview: TabPreviewImage) -> Bool {
        if let currentPreview = previews[preview.tabId],
           currentPreview.capturedAt >= preview.capturedAt {
            return false
        }
        previews[preview.tabId] = preview
        return true
    }

    func image(for tab: TabSummary) -> NSImage? {
        guard tab.previewCapturedAt != nil else {
            return nil
        }
        return previews[tab.id]?.image
    }
}

final class FaviconImageStore {
    private var favicons: [Int: TabFaviconImage] = [:]

    func update(state: SwitcherState) {
        for tab in state.tabs {
            if let current = favicons[tab.id], current.pageUrl != tab.url {
                favicons.removeValue(forKey: tab.id)
            }
        }
        if favicons.count > 100 {
            let activeIds = Set(state.tabs.map(\.id))
            for id in favicons.keys where !activeIds.contains(id) {
                favicons.removeValue(forKey: id)
                if favicons.count <= 100 {
                    break
                }
            }
        }
    }

    @discardableResult
    func update(favicon: TabFaviconImage) -> Bool {
        if let currentFavicon = favicons[favicon.tabId],
           currentFavicon.pageUrl == favicon.pageUrl,
           currentFavicon.image === favicon.image {
            return false
        }
        favicons[favicon.tabId] = favicon
        return true
    }

    func image(for tab: TabSummary) -> NSImage? {
        guard let favicon = favicons[tab.id],
              favicon.pageUrl == tab.url else {
            return nil
        }
        return favicon.image
    }
}
