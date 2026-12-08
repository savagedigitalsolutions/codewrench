import type { DirectorWaitingExternalQuestion } from "@t3tools/contracts";
import { externalRepliedSinceAsked } from "@t3tools/shared/calmInbox";

/**
 * Orders open Team Inbox questions for "Waiting on You". Deterministic and conservative: nothing is
 * dropped or closed here, clearing a question stays the owner's click.
 *
 * - Questions on the same conversation become one card: the newest is shown, the rest travel as
 *   `collapsedQuestionIds` so dismissing the card closes all of them. The portal already folds
 *   questions per conversation, so this only matters when it has not (an older portal, or a
 *   cross-channel pair it keeps apart).
 * - A question someone already replied to after it was asked is not urgent and sorts below the
 *   questions still waiting. Otherwise the portal's order is kept.
 * - A reply marker that does not postdate the shown (newest) question is dropped, so no surface
 *   reads it as answered: a reply to an earlier question does not answer a newer one.
 */
export function triageExternalQuestions(
  questions: ReadonlyArray<DirectorWaitingExternalQuestion>,
): ReadonlyArray<DirectorWaitingExternalQuestion> {
  const groups: Array<Array<DirectorWaitingExternalQuestion>> = [];
  const byConversation = new Map<string, Array<DirectorWaitingExternalQuestion>>();
  for (const question of questions) {
    const conversationId = question.conversationId?.trim();
    const existing = conversationId ? byConversation.get(conversationId) : undefined;
    if (existing) {
      existing.push(question);
      continue;
    }
    const group = [question];
    if (conversationId) byConversation.set(conversationId, group);
    groups.push(group);
  }

  const cards = groups.map(mergeGroup).map((card) => {
    if (externalRepliedSinceAsked(card)) return { ...card, urgent: false };
    return card.repliedSinceAsked ? { ...card, repliedSinceAsked: null } : card;
  });
  const waiting = cards.filter((card) => !card.repliedSinceAsked);
  const replied = cards.filter((card) => card.repliedSinceAsked);
  return [...waiting, ...replied];
}

function mergeGroup(
  group: ReadonlyArray<DirectorWaitingExternalQuestion>,
): DirectorWaitingExternalQuestion {
  if (group.length === 1) return group[0]!;
  const newest = group.reduce((latest, question) =>
    Date.parse(question.createdAt) > Date.parse(latest.createdAt) ? question : latest,
  );
  const others = group.filter((question) => question !== newest);
  const collapsedQuestionIds = Array.from(
    new Set([
      ...(newest.collapsedQuestionIds ?? []),
      ...others.flatMap((question) => [question.id, ...(question.collapsedQuestionIds ?? [])]),
    ]),
  ).filter((id) => id !== newest.id);
  const reasons = Array.from(new Set(group.flatMap((question) => question.reasons ?? [])));
  return {
    // The newest question's `repliedSinceAsked` decides; the caller drops it when it predates
    // that question.
    ...newest,
    urgent: group.some((question) => question.urgent),
    ageMinutes: Math.max(...group.map((question) => question.ageMinutes)),
    ...(reasons.length > 0 ? { reasons } : {}),
    collapsedCount: 1 + collapsedQuestionIds.length,
    collapsedQuestionIds,
  };
}

/**
 * The folded questions a No Reply Needed on `card` also closes: all of them when someone replied to
 * the client after the newest question, none otherwise. A dismissal of a card still waiting closes
 * the shown question only, so an older question nobody answered is not closed by accident. Read
 * from the server's own snapshot, never from what a client sends.
 */
export function externalDismissSiblingIds(
  card: DirectorWaitingExternalQuestion | undefined,
): ReadonlyArray<string> {
  if (!card || !externalRepliedSinceAsked(card)) return [];
  return (card.collapsedQuestionIds ?? []).filter((id) => id !== card.id);
}
