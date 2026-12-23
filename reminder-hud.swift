import AppKit
import Foundation

final class HudController: NSObject {
  let panel: NSPanel
  let openUrl: URL?
  var dismissWorkItem: DispatchWorkItem?

  init(title: String, subtitle: String, body: String, openUrlString: String, duration: Double) {
    self.openUrl = URL(string: openUrlString)

    let width: CGFloat = 390
    let padding: CGFloat = 14

    let container = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: 180))
    container.material = .popover
    container.blendingMode = .behindWindow
    container.state = .active
    container.wantsLayer = true
    container.layer?.cornerRadius = 14
    container.layer?.masksToBounds = true
    container.layer?.borderWidth = 1
    container.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.6).cgColor

    let stack = NSStackView()
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 6
    stack.translatesAutoresizingMaskIntoConstraints = false

    let headerRow = NSStackView()
    headerRow.orientation = .horizontal
    headerRow.alignment = .centerY
    headerRow.spacing = 8
    headerRow.translatesAutoresizingMaskIntoConstraints = false

    let titleLabel = NSTextField(labelWithString: title)
    titleLabel.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
    titleLabel.textColor = NSColor.labelColor
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)

    let closeBtn = NSButton(title: "✕", target: nil, action: nil)
    closeBtn.isBordered = false
    closeBtn.font = NSFont.systemFont(ofSize: 12, weight: .medium)
    closeBtn.contentTintColor = NSColor.secondaryLabelColor

    headerRow.addArrangedSubview(titleLabel)
    headerRow.addArrangedSubview(closeBtn)

    stack.addArrangedSubview(headerRow)

    if !subtitle.isEmpty {
      let subLabel = NSTextField(labelWithString: subtitle)
      subLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
      subLabel.textColor = NSColor.secondaryLabelColor
      subLabel.lineBreakMode = .byTruncatingTail
      stack.addArrangedSubview(subLabel)
    }

    if !body.isEmpty {
      let bodyLabel = NSTextField(wrappingLabelWithString: body)
      bodyLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
      bodyLabel.textColor = NSColor.labelColor
      bodyLabel.preferredMaxLayoutWidth = width - padding * 2
      bodyLabel.maximumNumberOfLines = 7
      bodyLabel.lineBreakMode = .byTruncatingTail
      stack.addArrangedSubview(bodyLabel)
    }

    let btnRow = NSStackView()
    btnRow.orientation = .horizontal
    btnRow.alignment = .centerY
    btnRow.spacing = 8
    btnRow.translatesAutoresizingMaskIntoConstraints = false

    let openBtn = NSButton(title: "Open Board", target: nil, action: nil)
    openBtn.bezelStyle = .rounded
    openBtn.keyEquivalent = "\r"
    openBtn.controlSize = .small

    let dismissBtn = NSButton(title: "Dismiss", target: nil, action: nil)
    dismissBtn.bezelStyle = .rounded
    dismissBtn.controlSize = .small

    btnRow.addArrangedSubview(openBtn)
    btnRow.addArrangedSubview(dismissBtn)
    stack.addArrangedSubview(btnRow)

    container.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: container.topAnchor, constant: padding),
      stack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -padding),
      stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: padding),
      stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -padding),
      headerRow.widthAnchor.constraint(equalTo: stack.widthAnchor),
    ])

    container.layoutSubtreeIfNeeded()
    let fittingHeight = max(110, min(280, container.fittingSize.height))
    container.frame = NSRect(x: 0, y: 0, width: width, height: fittingHeight)

    let screen = NSScreen.main ?? NSScreen.screens.first
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let x = visible.maxX - width - 16
    let y = visible.maxY - fittingHeight - 16

    let p = NSPanel(
      contentRect: NSRect(x: x, y: y, width: width, height: fittingHeight),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    p.contentView = container
    p.isFloatingPanel = true
    p.hidesOnDeactivate = false
    p.becomesKeyOnlyIfNeeded = true
    p.level = .statusBar
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = true
    p.alphaValue = 0

    self.panel = p
    super.init()

    closeBtn.target = self
    closeBtn.action = #selector(dismissNow)
    dismissBtn.target = self
    dismissBtn.action = #selector(dismissNow)
    openBtn.target = self
    openBtn.action = #selector(openBoard)

    p.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { ctx in
      ctx.duration = 0.2
      p.animator().alphaValue = 1
    }

    let work = DispatchWorkItem { [weak self] in
      self?.dismissNow()
    }
    self.dismissWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + max(3, duration), execute: work)
  }

  @objc func openBoard() {
    if let url = openUrl {
      NSWorkspace.shared.open(url)
    }
    dismissNow()
  }

  @objc func dismissNow() {
    dismissWorkItem?.cancel()
    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.18
      panel.animator().alphaValue = 0
    }, completionHandler: {
      NSApp.terminate(nil)
    })
  }
}

let args = CommandLine.arguments
let title = args.count > 1 ? args[1] : "Task Registry Reminder"
let subtitle = args.count > 2 ? args[2] : ""
let body = args.count > 3 ? args[3] : ""
let openUrl = args.count > 4 ? args[4] : "http://localhost/task-registry/"
let duration = args.count > 5 ? (Double(args[5]) ?? 18.0) : 18.0

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = HudController(
  title: title,
  subtitle: subtitle,
  body: body,
  openUrlString: openUrl,
  duration: duration
)
withExtendedLifetime(controller) {
  app.run()
}
