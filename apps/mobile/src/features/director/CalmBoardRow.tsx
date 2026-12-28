import { DecisionContext } from "./DecisionContext";
import type {
  AgentTaskItem,
  DirectorCommand,
  DirectorEvent,
  DirectorItem,
  WorkspaceAgent,
} from "@t3tools/contracts";
import { calmText, titleCaseLabel, type DecisionUrgencyReason } from "@t3tools/shared/calmInbox";
import {
  answerChoices,
  canReply,
  directorNotNowKey,
  evidenceChips,
  formatUsd,
  handlingLine,
  holdLabel,
  nameAgents,
  plainAsk,
  technicalDetail,
} from "@t3tools/shared/director2Board";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";

import { activitySnoozeKey, ageWords, itemWhen } from "./director.logic";
import { CalmButton, CalmRow } from "./CalmRow";
import type { DirectorCommandRunner, useDirectorDeviceState } from "./useDirector";

type Kind = "question" | "suggestion" | "stopped" | "handling" | "running" | "done";

/** The note a folded check-in keeps when its board item is answered. */
const ANSWERED_ON_ITEM = "Answered on its board item.";

const HOST_ROOT_RE =
  /^(?:Users|home|var|tmp|etc|opt|private|proc|sys|dev|usr|root|srv|mnt|http:|https:|file:)\b/i;

function extractScopeChips(item: DirectorItem): string[] {
  const chips: string[] = [];
  const seen = new Set<string>();
  const addChip = (raw: string) => {
    const clean = raw.trim().replace(/^[`'"]+|[`'",.:;)]+$/g, "");
    if (!clean || clean.length > 64) return;
    if (clean.startsWith("/") || clean.startsWith("~") || HOST_ROOT_RE.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    chips.push(clean);
  };
  const corpus = [item.spec, item.question ?? ""].join("\n");
  for (const match of corpus.matchAll(
    /\b((?:[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]+)|(?:apps|packages|org|src|prisma|scripts)\/[A-Za-z0-9._/-]+)\b/g,
  )) {
    if (match[1]) addChip(match[1]);
    if (chips.length >= 4) break;
  }
  for (const match of corpus.matchAll(/(?:PR\s*|pull\/|#)(\d{2,5})\b/gi)) {
    if (match[1] && chips.length < 5) addChip(`#${match[1]}`);
  }
  return chips;
}

export interface DecisionSession {
  readonly drafts: Map<string, string>;
  readonly submitted: Set<string>;
}

export function CalmBoardRow(props: {
  onSheetClose?: (() => void) | undefined;
  focusNonce?: number | undefined;
  onFocusConsumed?: (() => void) | undefined;
  session?: DecisionSession;
  environmentId?: string;
  kind: Kind;
  item: DirectorItem;
  events: readonly DirectorEvent[];
  agents: ReadonlyMap<string, WorkspaceAgent>;
  names: ReadonlyMap<string, string>;
  nowMs: number;
  command: DirectorCommandRunner;
  device: ReturnType<typeof useDirectorDeviceState>;
  onOpen: (threadId: string) => void;
  onWatch: (threadId: string) => void;
  checkIns?: ReadonlyArray<AgentTaskItem> | undefined;
  urgencyLabel?: string | null | undefined;
  urgencyReason?: DecisionUrgencyReason | null | undefined;
}) {
  const { item, kind, command, device } = props;
  const needsYou = kind === "question" || kind === "suggestion" || kind === "stopped";
  const draftKey = JSON.stringify([
    props.environmentId,
    item.id,
    item.revision,
    item.question,
    item.questionChoices,
  ]);
  const [note, setNote] = useState(() => props.session?.drafts.get(draftKey) ?? "");
  const [localSubmitted] = useState(() => new Set<string>());
  const submitted = props.session?.submitted ?? localSubmitted;
  const answered = kind === "question" && submitted.has(draftKey);
  const disabled = command.pending !== null || answered;
  const title = titleCaseLabel(calmText(item.title, "Director Item"));
  const summary = {
    handling: () => handlingLine(item),
    question: () => plainAsk(item),
    suggestion: () => item.spec,
    running: () => item.liveRun?.step ?? itemWhen(item, props.nowMs),
    done: () => itemWhen(item, props.nowMs),
    stopped: () => "The work stopped. Would you like to try again?",
  };
  const ask = calmText(
    nameAgents(summary[kind](), props.names),
    needsYou ? "The Director is waiting for your decision." : "View the work for details.",
  );
  const facts = item.spec
    .replace(/(?:`{3}|~{3})[\s\S]*?(?:`{3}|~{3}|$)/gu, "\n")
    .split(/\n+/)
    .map((line) => calmText(line, ""))
    .filter((line) => line && line !== ask);
  const scopeChips = extractScopeChips(item);
  const threadId = item.threadId;
  const primaryLabel =
    kind === "question"
      ? "Answer"
      : kind === "stopped"
        ? "Retry"
        : kind === "suggestion"
          ? "Do It"
          : threadId
            ? kind === "running"
              ? "Watch"
              : "Open"
            : "Details";
  const run = async (input: DirectorCommand, key: string, success: string) => {
    const answeringQuestion = input._tag === "item.answer";
    // A second tap or a stale snapshot after reconnect can precede the next board revision.
    if (answeringQuestion && submitted.has(draftKey)) return null;
    if (answeringQuestion) submitted.add(draftKey);
    let result;
    try {
      result = await command.run(input, {
        key: key + ":" + item.id,
        success,
        failure: "Could not save this change",
      });
    } finally {
      if (answeringQuestion) {
        if (result) props.session?.drafts.delete(draftKey);
        else submitted.delete(draftKey);
      }
    }
    if (
      result &&
      input._tag === "item.answer" &&
      props.checkIns?.length &&
      command.dismissCheckIn
    ) {
      for (const checkIn of props.checkIns) {
        if (!checkIn.checkInId) continue;
        void command.dismissCheckIn(checkIn.checkInId, ANSWERED_ON_ITEM);
      }
    }
    return result;
  };
  const start = () =>
    kind === "stopped"
      ? run({ _tag: "item.retry", itemId: item.id }, "retry", "The work will run again.")
      : run({ _tag: "item.dispatch", itemId: item.id }, "dispatch", "Sent the work to the agent.");
  const primary =
    kind === "suggestion" || kind === "stopped"
      ? () => void start()
      : !needsYou && threadId
        ? () => (kind === "running" ? props.onWatch : props.onOpen)(threadId)
        : undefined;
  const close = () => {
    if (kind === "question")
      void run(
        { _tag: "item.answer", itemId: item.id, decision: "cancel" },
        "close",
        "Work closed.",
      );
    else if (kind === "suggestion")
      void run({ _tag: "item.cancel", itemId: item.id }, "close", "Suggestion closed.");
    else device.closeStopped(item);
  };
  const answers = kind === "question" ? answerChoices(item) : [];
  // A question with no one-press answer is answered in the note box, sent as Answer and Continue.
  const answerInWords = answers.some((choice) => choice.needsNote);
  const choices = answers.filter((choice) => choice.key !== "cancel" && !choice.needsNote);
  const chips = evidenceChips(item);
  const tech = [
    technicalDetail(item),
    item.question && calmText(plainAsk(item), "") !== plainAsk(item) && item.question,
    item.spec !== facts.join("\n") && item.spec,
    calmText(item.title, "") !== item.title && item.title,
    item.questionChoices?.some((choice) => !calmText(choice, "")) &&
      item.questionChoices.join("\n"),
    ...chips.map((chip) => chip.title).filter((line) => !calmText(line, "")),
    `Attempts · ${item.attempts} of ${item.maxAttempts}`,
    `Cost · ${formatUsd(item.costUsd + (item.liveRun?.costUsd ?? 0))}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const error =
    command.notice?.tone === "error" && command.notice.key.endsWith(":" + item.id)
      ? command.notice.text
      : null;
  return (
    <View>
      <CalmRow
        onSheetClose={props.onSheetClose}
        focusNonce={props.focusNonce}
        onFocusConsumed={props.onFocusConsumed}
        title={title}
        ask={ask}
        threadTitle={item.threadTitle}
        latestAssistantPreview={item.latestAssistantPreview}
        agent={props.agents.get(item.laneAgentId ?? item.requestedByAgentId ?? "")}
        needsYou={needsYou}
        primaryLabel={primaryLabel}
        onPrimary={primary}
        secondaryAction={
          needsYou && threadId
            ? {
                label: "Open Thread",
                accessibilityLabel: "Open Thread, " + title,
                onPress: () => props.onOpen(threadId),
              }
            : undefined
        }
        urgencyLabel={props.urgencyLabel}
        urgencyReason={props.urgencyReason}
        disabled={disabled}
        onNotNow={() =>
          device.setNotNow(needsYou ? directorNotNowKey(item.id) : activitySnoozeKey(item))
        }
        onCloseItem={close}
        technical={tech}
        evidence={chips.map((chip) => calmText(chip.title, titleCaseLabel(chip.label)))}
        history={props.events.map((event) =>
          [ageWords(event.at, props.nowMs), calmText(event.summary, "Work updated")]
            .filter(Boolean)
            .join(" · "),
        )}
      >
        {(dismiss) => (
          <>
            <DecisionContext item={item} />
            {scopeChips.length > 0 ? (
              <View className="flex-row flex-wrap gap-1.5">
                {scopeChips.map((chip) => (
                  <View
                    key={chip}
                    className="rounded-full border border-border bg-subtle px-2.5 py-0.5"
                  >
                    <Text className="text-xs font-medium text-foreground-muted">{chip}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {facts.map((line, index) => (
              <Text
                // oxlint-disable-next-line react/no-array-index-key -- Static parsed lines of the item spec.
                key={`${index}-${line}`}
                className="text-base text-foreground"
              >
                {line}
              </Text>
            ))}
            {item.holdReason && (
              <Text className="text-sm text-foreground-muted">{holdLabel(item.holdReason)}</Text>
            )}
            {props.checkIns && props.checkIns.length > 0 && (
              <View className="gap-1.5 rounded-xl bg-subtle p-3">
                <Text
                  accessibilityRole="header"
                  className="text-xs font-semibold text-foreground-muted"
                >
                  From the Agent’s Check-In
                </Text>
                {props.checkIns.map((checkIn) => (
                  <Text key={checkIn.key} className="text-sm text-foreground">
                    {calmText(checkIn.detail ?? checkIn.title, checkIn.title)}
                  </Text>
                ))}
              </View>
            )}
            {answered && (
              <Text accessibilityLiveRegion="polite" className="text-base text-foreground-muted">
                Waiting for the board to update.
              </Text>
            )}
            {kind === "question" && !answered && (
              <>
                <Text accessibilityRole="header" className="text-sm font-semibold text-foreground">
                  Your Answer
                </Text>
                {choices.map((choice, index) => (
                  <View key={choice.key} className="gap-0.5">
                    <CalmButton
                      primary={index === 0}
                      disabled={disabled}
                      label={titleCaseLabel(calmText(choice.label, "Option " + (index + 1)))}
                      onPress={async () => {
                        if (
                          await run(
                            {
                              _tag: "item.answer",
                              itemId: item.id,
                              decision: choice.decision,
                              ...(choice.note ? { note: choice.note } : {}),
                            },
                            "answer-" + choice.key,
                            "Sent your answer.",
                          )
                        )
                          dismiss();
                      }}
                    />
                    {choice.hint ? (
                      <Text className="text-xs text-foreground-muted">{choice.hint}</Text>
                    ) : null}
                  </View>
                ))}
                {canReply(item) && (
                  <>
                    <TextInput
                      accessibilityLabel={answerInWords ? "Your Answer" : "Your Note"}
                      placeholder={answerInWords ? "Your Answer" : "Your Note"}
                      placeholderTextColorClassName="accent-placeholder"
                      value={note}
                      onChangeText={(value) => {
                        setNote(value);
                        if (value) props.session?.drafts.set(draftKey, value);
                        else props.session?.drafts.delete(draftKey);
                      }}
                      maxLength={4000}
                      multiline
                      className="min-h-11 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                    />
                    <CalmButton
                      label={answerInWords ? "Answer and Continue" : "Send Note"}
                      primary={answerInWords}
                      disabled={disabled || !note.trim()}
                      onPress={async () => {
                        if (
                          await run(
                            {
                              _tag: "item.answer",
                              itemId: item.id,
                              decision: "retry",
                              note: note.trim(),
                            },
                            "answer-note",
                            "Sent your note.",
                          )
                        ) {
                          setNote("");
                          dismiss();
                        }
                      }}
                    />
                  </>
                )}
              </>
            )}
            {primary && (
              <CalmButton
                label={primaryLabel}
                primary
                disabled={disabled}
                onPress={async () => {
                  if (needsYou) {
                    if (await start()) dismiss();
                  } else {
                    dismiss();
                    primary();
                  }
                }}
              />
            )}
            {needsYou && threadId && (
              <CalmButton
                label="Open Thread"
                onPress={() => {
                  dismiss();
                  props.onOpen(threadId);
                }}
              />
            )}
            {error && (
              <Text accessibilityRole="alert" className="text-danger-foreground">
                {error}
              </Text>
            )}
          </>
        )}
      </CalmRow>
      {error && (
        <Text accessibilityRole="alert" className="px-4 pb-2 text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}
