import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        ExportFiles().clear()
        return true
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = ShellViewController(baseURL: Bundle.main.baseURL)
        window.makeKeyAndVisible()
        self.window = window
    }
}

extension Bundle {
    var baseURL: URL { URL(string: infoDictionary!["StreetSweepBaseURL"] as! String)! }
    var version: String { infoDictionary!["CFBundleShortVersionString"] as! String }
}
