import Foundation

enum SwitcherPreferences {
    static let maximumTabOptions = [5, 10, 15, 20]

    private static let maximumTabsKey = "maximumTabs"

    static var maximumTabs: Int {
        get {
            let storedValue = UserDefaults.standard.integer(
                forKey: maximumTabsKey
            )
            return maximumTabOptions.contains(storedValue)
                ? storedValue
                : SwitcherState.defaultMaximumTabs
        }
        set {
            guard maximumTabOptions.contains(newValue) else {
                return
            }
            UserDefaults.standard.set(newValue, forKey: maximumTabsKey)
        }
    }
}
