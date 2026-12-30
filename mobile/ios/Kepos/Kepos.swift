import SwiftUI
import WebKit

@main
struct KeposApp: App {
    @State private var reading = false
    @Environment(\.scenePhase) var phase

    var body: some Scene {
        WindowGroup {
            ZStack {
                Color.black.ignoresSafeArea()
                Client(reading: $reading).ignoresSafeArea(.keyboard)
                if phase != .active {
                    Color.black.ignoresSafeArea()
                    Text("Kepos").font(.largeTitle).foregroundStyle(.mint)
                }
            }
            .preferredColorScheme(.dark)
            .statusBarHidden(reading)
            .persistentSystemOverlays(reading ? .hidden : .automatic)
        }
    }
}

private struct Client: UIViewControllerRepresentable {
    @Binding var reading: Bool
    func makeUIViewController(context: Context) -> HomeController {
        let host = HomeController()
        host.onFlow = { reading = $0 }
        return host
    }
    func updateUIViewController(_ controller: HomeController, context: Context) {}
}

// Reject public/captive DNS answers before showing a pairing form.
private func resolvesToTailnet(_ host: String) -> Bool {
    var first: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, nil, &first) == 0, let first else { return false }
    defer { freeaddrinfo(first) }
    var current: UnsafeMutablePointer<addrinfo>? = first
    while let address = current?.pointee {
        guard let socket = address.ai_addr else { return false }
        switch address.ai_family {
        case AF_INET:
            let ip = socket.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
            guard UInt32(bigEndian: ip.s_addr) & 0xffc00000 == 0x64400000 else { return false }
        case AF_INET6:
            let ip = socket.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
            guard withUnsafeBytes(of: ip, { $0.starts(with: [0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0]) }) else {
                return false
            }
        default: return false
        }
        current = address.ai_next
    }
    return true
}

private final class HomeController: UIViewController, WKNavigationDelegate {
    var onFlow: ((Bool) -> Void)?
    private var titleObservation: NSKeyValueObservation?
    private let server = URL(string: Bundle.main.object(forInfoDictionaryKey: "KeposServer") as! String)!
    private let status = UILabel()
    private let retry = UIButton(type: .system)
    private var web: WKWebView?
    private var attempt = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let title = UILabel()
        title.text = "Kepos"
        title.font = UIFont(name: "Georgia", size: 40)
        title.textColor = .systemMint
        status.numberOfLines = 0
        status.textAlignment = .center
        status.font = .preferredFont(forTextStyle: .body)
        let host = UILabel()
        host.text = server.host
        host.font = .preferredFont(forTextStyle: .footnote)
        host.textColor = .secondaryLabel
        host.adjustsFontSizeToFitWidth = true
        retry.setTitle(NSLocalizedString("reconnect", comment: "Retry the connection"), for: .normal)
        retry.tintColor = .systemMint
        retry.addTarget(self, action: #selector(connect), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [title, status, host, retry])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 18
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -48),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 400)
        ])
        connect()
    }

    @objc private func connect() {
        attempt += 1
        let token = attempt
        retry.isHidden = true
        status.text = NSLocalizedString("connecting_home", comment: "Connecting to Mac")
        let host = server.host!
        Task {
            let available = await Task.detached { resolvesToTailnet(host) }.value
            guard token == attempt else { return }
            if available { open() } else { failed() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            if self?.attempt == token { self?.failed() }
        }
    }

    private func open() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let page = WKWebView(frame: .zero, configuration: config)
        page.navigationDelegate = self
        page.allowsLinkPreview = false
        page.scrollView.contentInsetAdjustmentBehavior = .never
        page.isOpaque = false
        page.backgroundColor = .black
        page.translatesAutoresizingMaskIntoConstraints = false
        page.isHidden = true
        view.addSubview(page)
        NSLayoutConstraint.activate([
            page.topAnchor.constraint(equalTo: view.topAnchor),
            page.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            page.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            page.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        web = page
        titleObservation = page.observe(\.title, options: [.new]) { [weak self] page, _ in
            DispatchQueue.main.async {
                guard let self, self.web === page else { return }
                self.onFlow?(page.title == "Kepos · Flow")
            }
        }
        page.load(URLRequest(url: server, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    private func failed() {
        titleObservation = nil
        onFlow?(false)
        attempt += 1
        web?.navigationDelegate = nil
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
        status.text = NSLocalizedString("mac_unavailable", comment: "Connection failed")
        retry.isHidden = false
    }

    func webView(_ page: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let same = url?.scheme == server.scheme && url?.host == server.host && url?.port == server.port
        decisionHandler(same && action.targetFrame != nil && url?.user == nil && url?.password == nil ? .allow : .cancel)
    }

    func webView(_ page: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse,
           !(200...299).contains(http.statusCode) {
            decisionHandler(.cancel)
            failed()
        } else { decisionHandler(.allow) }
    }

    func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
        attempt += 1
        page.isHidden = false
    }

    func webView(_ page: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { failed() }
    }

    func webView(_ page: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { failed() }
    }

    func webViewWebContentProcessDidTerminate(_ page: WKWebView) { failed() }
}
