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
        var pageUrlsByTabId: [Int: String] = [:]
        pageUrlsByTabId.reserveCapacity(state.tabs.count)
        for tab in state.tabs {
            pageUrlsByTabId[tab.id] = tab.url
        }
        favicons = favicons.filter {
            pageUrlsByTabId[$0.key] == $0.value.pageUrl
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
