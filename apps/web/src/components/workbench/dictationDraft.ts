/** One recording's footprint in a draft: what was there before, and what dictation last wrote. */
export interface DictationSession {
  /** The draft before any dictated words were added. */
  readonly base: string;
  /** The dictated piece last appended, including its separator. */
  readonly piece: string;
  /** The whole draft as dictation last wrote it. */
  readonly written: string;
  /** The draft was sent or emptied mid-recording; later words are dropped. */
  readonly detached: boolean;
  /** Cumulative recognizer text, independent of the user's spelling and corrections. */
  readonly sourceText: string;
  /** Words already accepted as manual text after editing inside the dictated range. */
  readonly frozenWords: number;
}

const join = (base: string, text: string) => {
  const piece = base.trim() ? `\n${text}` : text;
  return { piece, prompt: base.trim() ? `${base}${piece}` : piece };
};

/**
 * Puts the words heard so far (or the final transcript) into the draft,
 * replacing what the same recording wrote before. `pendingFrom` is where the
 * dictated words start, for tinting them while they are provisional.
 *
 * Edits before the dictated passage are retained. Editing the passage itself
 * freezes the words already shown; only new words are appended after the user's edit.
 * Emptying or sending the draft also detaches it from later recognition results.
 */
export function applyDictatedText(
  session: DictationSession | null,
  current: string,
  text: string,
): { session: DictationSession; prompt: string | null; pendingFrom: number | null } {
  if (session?.detached) return { session, prompt: null, pendingFrom: null };
  let base = session?.base ?? current;
  let frozenWords = session?.frozenWords ?? 0;
  if (session && current !== session.written) {
    if (current.trim() === "" && session.written.trim() !== "") {
      return { session: { ...session, detached: true }, prompt: null, pendingFrom: null };
    }
    if (current.endsWith(session.piece)) {
      base = current.slice(0, current.length - session.piece.length);
    } else {
      // The user owns their correction. Only words beyond what they already saw may
      // be appended; replaying the full hypothesis here duplicates the edited speech.
      base = current;
      frozenWords = Math.max(frozenWords, session.sourceText.trim().split(/\s+/u).length);
    }
  }
  const editable = frozenWords ? text.trim().split(/\s+/u).slice(frozenWords).join(" ") : text;
  const { piece, prompt } = editable ? join(base, editable) : { piece: "", prompt: base };
  return {
    session: { base, piece, written: prompt, detached: false, sourceText: text, frozenWords },
    prompt,
    pendingFrom: editable ? prompt.length - editable.length : null,
  };
}

/** The draft with this recording's words removed, or null when the user has edited since. */
export function withoutDictatedText(session: DictationSession, current: string): string | null {
  if (session.detached || current !== session.written) return null;
  return session.base;
}
