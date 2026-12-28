// The apps on this Mac, starting one, and opening a file or a web address. The desktop app has
// checked every one of these. No message says which file or app it was about.

import AppKit
import Foundation
import Security
import UniformTypeIdentifiers

private struct InstalledApp {
  let id: String
  let name: String
  let url: URL
}

/// Apple's own Safari. The folders below do not show it where macOS leaves only a hidden link to it, so
/// macOS is asked, and its answer counts only for a copy in Apple's place with Apple's signature.
private func appleSafari() -> URL? {
  let found = NSWorkspace.shared.urlsForApplications(withBundleIdentifier: safariId)
  let real = found.compactMap { realPath($0.path) }.filter(isSafariPlace)
  return real.map { URL(fileURLWithPath: $0, isDirectory: true) }.first(where: isSignedAsSafari)
}

/// Whether Apple signed this app as Safari. Its many resources are not read, only the program itself.
private func isSignedAsSafari(_ app: URL) -> Bool {
  var code: SecStaticCode?
  var requirement: SecRequirement?
  let wanted = "anchor apple and identifier \"\(safariId)\"" as CFString
  guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
    SecRequirementCreateWithString(wanted, [], &requirement) == errSecSuccess, let requirement
  else { return false }
  let flags = SecCSFlags(rawValue: kSecCSDoNotValidateResources)
  return SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess
}

private func installedApps(_ secondsLeft: () -> Double) throws -> [InstalledApp] {
  let files = FileManager.default
  let folders = [
    URL(fileURLWithPath: "/Applications"), URL(fileURLWithPath: "/System/Applications"),
    files.homeDirectoryForCurrentUser.appendingPathComponent("Applications"),
  ]
  func inside(_ folder: URL) -> [URL] {
    (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)) ?? []
  }
  let top = folders.flatMap(inside)
  // Suites and the utilities keep their apps one folder down.
  let nested = top.filter { $0.pathExtension.isEmpty || $0.pathExtension == "localized" }.flatMap(inside)
  let finder = URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")
  let safari = appleSafari()
  var seen: Set<String> = []
  let apps = (top + nested + [finder] + [safari].compactMap { $0 }).filter { $0.pathExtension == "app" }
  return try apps.sorted { isPreferredCopy($0.path, to: $1.path) }.compactMap { url in
    guard secondsLeft() > 0 else {
      throw HelperFailure(code: "input_failed", message: "Reading the installed apps took too long. Nothing was opened.")
    }
    guard let info = CFBundleCopyInfoDictionaryForURL(url as CFURL) as? [String: Any],
      let id = info["CFBundleIdentifier"] as? String, !id.isEmpty, id.utf16.count <= 128, id == oneLine(id),
      // Without windows of their own these cannot be worked in.
      !isSet(info["LSUIElement"]), !isSet(info["LSBackgroundOnly"]),
      // A web page saved as an app does not say which page it is.
      info["CrAppModeShortcutID"] == nil,
      // Another app that says it is Safari is not.
      id != safariId || url.path == safari?.path,
      seen.insert(id).inserted
    else { return nil }
    let name = oneLine(files.displayName(atPath: url.path))
    let plain = name.hasSuffix(".app") ? String(name.dropLast(4)) : name
    return InstalledApp(id: id, name: cut(plain, to: nameLimit), url: url)
  }
}

/// Property lists write yes as true, 1 or "1".
private func isSet(_ value: Any?) -> Bool {
  flag(value) ?? ["1", "yes", "true"].contains((value as? String)?.lowercased())
}

func listInstalledApps(query: String?, _ secondsLeft: () -> Double) throws -> [String: Any] {
  let found = try installedApps(secondsLeft).filter { matches(query, [$0.name]) }
    .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  return [
    "apps": found.prefix(installedAppsLimit).map { ["launchId": $0.id, "name": $0.name, "appId": $0.id] },
    "truncated": found.count > installedAppsLimit,
  ]
}

func launchApp(_ launchId: String, _ permit: Permit) throws -> [String: Any] {
  guard let installed = try installedApps(permit.secondsLeft).first(where: { $0.id == launchId }) else {
    throw HelperFailure(code: "not_found", message: "No such app is installed.")
  }
  let started: NSRunningApplication?
  do {
    started = try opened(permit) {
      NSWorkspace.shared.openApplication(at: installed.url, configuration: $0, completionHandler: $1)
    }
  } catch is NoAnswer {
    // Slow is not failed: a large app can run well before the Mac says that it started.
    started = NSRunningApplication.runningApplications(withBundleIdentifier: launchId).first
    guard started != nil else {
      throw outcomeUnknown("The app may still be starting.")
    }
  }
  let quit = outcomeUnknown("The app started, but it is not running now.")
  guard let app = started, !app.isTerminated else { throw quit }
  // It runs, but one that has only just started has no window to work in yet. `isFinishedLaunching`
  // stays false in a helper without a user interface of its own.
  let process = ProcessRef(pid: app.processIdentifier, appId: launchId)
  _ = waitUntil(min(3, permit.secondsLeft())) {
    (try? frontWindow(applicationNode(process))) != nil || app.isTerminated
  }
  guard !app.isTerminated else { throw quit }
  return appInfo(pid: app.processIdentifier, fallbackName: installed.name)
}

/// Refuses what the desktop app cannot tell from the path it has checked: a path that leads through a
/// link, a folder that opens as one item (an app, or a document kept as a folder), a file on another
/// machine, and once more a file that runs or that leads elsewhere. What cannot be read is refused too.
/// The volume comes first: one that does not answer holds up every other question about the file.
private func checkFile(_ path: String) throws -> URL {
  let elsewhere = unsupported("Links, packages and files on network volumes are not opened.")
  guard isOnLocalVolume(path, volumes()) else { throw elsewhere }
  switch checkSteps(path) {
  case .plain: break
  case .missing: throw HelperFailure(code: "not_found", message: "There is no such file.")
  case .leadsElsewhere: throw elsewhere
  }
  let url = URL(fileURLWithPath: path)
  let facts = try? url.resourceValues(forKeys: [.isAliasFileKey, .volumeIsLocalKey, .contentTypeKey])
  guard facts?.volumeIsLocal == true, facts?.isAliasFile == false, isRealPath(url.path),
    !NSWorkspace.shared.isFilePackage(atPath: url.path)
  else { throw elsewhere }
  // The kind also tells a program without an ending on its name.
  let runs: [UTType] = [.unixExecutable, .application, .shellScript, .appleScript, .internetLocation, .diskImage]
  guard let kind = facts?.contentType, !runs.contains(where: kind.conforms), !runsOrRedirects(url.path) else {
    throw HelperFailure(code: "unsupported", message: "Files that run or that lead elsewhere are not opened.")
  }
  return url
}

/// Where each volume is mounted, as far as the Mac knows without asking any of them.
private func volumes() -> [(path: String, isLocal: Bool)] {
  var list: UnsafeMutablePointer<statfs>?
  let count = getmntinfo(&list, MNT_NOWAIT)
  guard let list else { return [] }
  return (0..<Int(count)).map { index in
    let path = withUnsafePointer(to: &list[index].f_mntonname) {
      $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { String(cString: $0) }
    }
    return (path, list[index].f_flags & UInt32(MNT_LOCAL) != 0)
  }
}

/// Refuses to hand a file to an app that does what it says, a terminal for one.
private func checkOpener(_ app: URL, for file: URL) throws {
  var isFolder: ObjCBool = false
  guard FileManager.default.fileExists(atPath: file.path, isDirectory: &isFolder), !isFolder.boolValue else { return }
  guard let info = CFBundleCopyInfoDictionaryForURL(app as CFURL) as? [String: Any],
    let id = info["CFBundleIdentifier"] as? String
  else { throw unsupported("The app that opens this file cannot be told.") }
  let kinds = info["CFBundleDocumentTypes"] as? [[String: Any]] ?? []
  guard !runsItsFiles(id, roles: kinds.compactMap { $0["CFBundleTypeRole"] as? String }) else {
    throw unsupported("Files are not opened with an app that runs them.")
  }
}

func openTarget(_ target: String, appId: String?, _ permit: Permit) throws -> [String: Any]? {
  let url: URL
  let isFile = target.hasPrefix("/")
  if isFile {
    url = try checkFile(target)
    // The app that is asked for need not be the one made for it, and could run it.
    if appId != nil, isMarkedToRun(url.path) {
      throw unsupported("Files that can be run are not opened with a chosen app.")
    }
  } else {
    guard let address = URL(string: target), let scheme = address.scheme?.lowercased(),
      scheme == "http" || scheme == "https", address.host?.isEmpty == false
    else { throw HelperFailure(code: "invalid_request", message: "Only a file path or a web address can be opened.") }
    url = address
  }
  let app: NSRunningApplication?
  do {
    if let appId {
      guard let opener = try installedApps(permit.secondsLeft).first(where: { $0.id == appId })?.url else {
        throw HelperFailure(code: "not_found", message: "The app to open it with is not installed.")
      }
      if isFile { try checkOpener(opener, for: url) }
      app = try opened(permit) {
        NSWorkspace.shared.open([url], withApplicationAt: opener, configuration: $0, completionHandler: $1)
      }
    } else if isFile {
      guard let opener = NSWorkspace.shared.urlForApplication(toOpen: url) else {
        throw unsupported("No app here opens this kind of file.")
      }
      try checkOpener(opener, for: url)
      // With exactly the app that was checked.
      app = try opened(permit) {
        NSWorkspace.shared.open([url], withApplicationAt: opener, configuration: $0, completionHandler: $1)
      }
    } else {
      app = try opened(permit) { NSWorkspace.shared.open(url, configuration: $0, completionHandler: $1) }
    }
  } catch is NoAnswer {
    throw outcomeUnknown("It may still be opening.")
  }
  return app.map { appInfo(pid: $0.processIdentifier, fallbackName: $0.localizedName) }
}

/// Runs one of NSWorkspace's open calls and waits for its answer. Throws NoAnswer when there is none
/// yet; the desktop app waits ten seconds for this helper.
private func opened(
  _ permit: Permit,
  _ open: (NSWorkspace.OpenConfiguration, @escaping (NSRunningApplication?, Error?) -> Void) -> Void
) throws -> NSRunningApplication? {
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = true
  configuration.addsToRecentItems = false
  // Nobody is asked anything on the screen: what would need a question fails instead.
  configuration.promptsUserIfNeeded = false
  final class Outcome { var app: NSRunningApplication?; var error: Error? }
  let outcome = Outcome()
  let done = DispatchSemaphore(value: 0)
  try permit.check("Nothing was opened.")
  open(configuration) { app, error in
    outcome.app = app
    outcome.error = error
    done.signal()
  }
  guard done.wait(timeout: .now() + permit.secondsLeft()) == .success else { throw NoAnswer() }
  if let error = outcome.error {
    guard provesNothingOpened(error) else { throw outcomeUnknown("The Mac reported a problem while opening it.") }
    throw HelperFailure(code: "input_failed", message: "The Mac could not open it. Nothing was opened.")
  }
  return outcome.app
}
