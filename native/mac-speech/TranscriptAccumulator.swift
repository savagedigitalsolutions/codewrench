import Foundation

// Keep this request-local normalization in step with createUtteranceAccumulator.
// A request ID is not an utterance ID: Apple can start a new passage in one request.
struct TranscriptAccumulator {
  struct AudioRange: Equatable {
    let start: Double
    let end: Double
  }
  private struct Passage {
    var text: String
    let range: AudioRange?
    var sealed: Bool
  }
  private var passages: [Passage] = []
  var text: String { passages.map { $0.text }.joined(separator: " ") }

  mutating func pause() {
    for index in passages.indices { passages[index].sealed = true }
  }

  private func afterSealedOpening(_ prefix: String, _ next: String) -> String? {
    guard !prefix.isEmpty else { return nil }
    let regex = try! NSRegularExpression(pattern: #"[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*"#)
    let before = regex.matches(in: prefix, range: NSRange(prefix.startIndex..., in: prefix))
    let after = regex.matches(in: next, range: NSRange(next.startIndex..., in: next))
    guard !before.isEmpty, !after.isEmpty else { return nil }
    let left = before.map { (prefix as NSString).substring(with: $0.range).lowercased() }
    let right = after.map { (next as NSString).substring(with: $0.range).lowercased() }
    let limit = min(left.count, right.count)
    func tail(_ count: Int) -> String {
      count == right.count ? "" : (next as NSString).substring(from: after[count].range.location)
    }
    if left.prefix(limit).elementsEqual(right.prefix(limit)) { return tail(limit) }
    // Apple may replay a growing phrase without the first words of the request.
    // Only reconcile a multi-word overlap at the pause, never inside a phrase.
    for count in stride(from: limit, through: 3, by: -1) {
      if left.suffix(count).elementsEqual(right.prefix(count)) { return tail(count) }
    }
    return nil
  }

  mutating func update(_ reported: String, range reportedRange: AudioRange?) {
    var range = reportedRange
    var next = reported.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !next.isEmpty else { return }
    let previousPassages = passages
    // Preserve the pause boundary through cumulative previews, including
    // slight drift of their starting timestamps.
    let committed = passages.filter { $0.sealed }
    // Timing may disappear for one preview. Keep the last known boundary
    // while matching all sealed words, including the untimed ones, once.
    var matchedOpening = false
    if let incoming = range, let boundary = committed.last(where: { $0.range != nil })?.range?.end,
       incoming.start < boundary, incoming.end > boundary {
      let suffix = afterSealedOpening(committed.map { $0.text }.joined(separator: " "), next)
      if let suffix = suffix {
        guard !suffix.isEmpty else { return }
        matchedOpening = true
        let opening = next.dropLast(suffix.count).trimmingCharacters(in: .whitespacesAndNewlines)
        if let index = passages.lastIndex(where: { $0.sealed }),
           let end = passages[index].text.last, ".!?".contains(end),
           let newEnd = opening.last, !".!?".contains(newEnd) {
          passages[index].text.removeLast()
        }
        next = suffix
      }
      // Zero-based timestamps can restart with just the new words.
      if suffix != nil || incoming.start == 0 {
        range = AudioRange(start: boundary, end: incoming.end)
      }
    }
    if let range = range {
      // Active speech remains revisable despite timing drift. Sealed speech
      // requires full coverage; partial overlaps cannot safely splice words.
      if passages.contains(where: { passage in
        guard passage.sealed, let previous = passage.range else { return false }
        return range.start < previous.end && range.end > previous.start &&
          (range.start > previous.start || range.end < previous.end)
      }) { return }
      passages = passages.compactMap { passage in
        guard let previous = passage.range else { return passage.sealed ? passage : nil }
        if previous.end <= range.start {
          var kept = passage
          kept.sealed = true
          return kept
        }
        if previous.start >= range.end { return passage }
        return nil
      }
    }
    let index = range.flatMap { incoming in
      passages.firstIndex { passage in
        guard let previous = passage.range else { return false }
        return previous.start >= incoming.end
      }
    } ?? passages.count
    let sealed = passages.prefix(index).filter { $0.sealed }
    let separateAudio = range != nil && sealed.last?.range != nil && range!.start >= sealed.last!.range!.end
    if !matchedOpening && !separateAudio {
      let prefix = sealed.map { $0.text }.joined(separator: " ")
      if let suffix = afterSealedOpening(prefix, next) {
        if suffix.isEmpty {
          passages = previousPassages
          return
        }
        next = suffix
      }
    }
    if range == nil { passages = sealed }
    let sealedPassage = index < passages.count || (range != nil && previousPassages.contains {
      $0.sealed && $0.range?.end == range?.end
    })
    passages.insert(Passage(text: next, range: range, sealed: sealedPassage), at: range == nil ? passages.count : index)
  }
}
