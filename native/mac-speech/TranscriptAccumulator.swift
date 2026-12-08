import Foundation

// Keep this request-local normalization in step with createUtteranceAccumulator.
// A request ID is not an utterance ID: Apple can start a new passage in one request.
struct TranscriptAccumulator {
  struct AudioRange: Equatable {
    let start: Double
    let end: Double
  }
  private struct Passage {
    let text: String
    let range: AudioRange?
    var sealed: Bool
  }
  private var passages: [Passage] = []
  var text: String { passages.map { $0.text }.joined(separator: " ") }

  mutating func pause() {
    for index in passages.indices { passages[index].sealed = true }
  }

  mutating func update(_ reported: String, range: AudioRange?) {
    var next = reported.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !next.isEmpty else { return }
    let previousPassages = passages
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
    if !separateAudio {
      let prefix = sealed.map { $0.text }.joined(separator: " ")
      let regex = try! NSRegularExpression(pattern: #"[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*"#)
      let before = regex.matches(in: prefix, range: NSRange(prefix.startIndex..., in: prefix))
      let after = regex.matches(in: next, range: NSRange(next.startIndex..., in: next))
      let shared = !before.isEmpty && !after.isEmpty && zip(before, after).allSatisfy {
        (prefix as NSString).substring(with: $0.0.range).lowercased() ==
          (next as NSString).substring(with: $0.1.range).lowercased()
      }
      if shared {
        if after.count <= before.count {
          passages = previousPassages
          return
        }
        next = (next as NSString).substring(from: after[before.count].range.location)
      }
    }
    if range == nil { passages = sealed }
    let sealedPassage = index < passages.count || (range != nil && previousPassages.contains {
      $0.sealed && $0.range?.end == range?.end
    })
    passages.insert(Passage(text: next, range: range, sealed: sealedPassage), at: range == nil ? passages.count : index)
  }
}
