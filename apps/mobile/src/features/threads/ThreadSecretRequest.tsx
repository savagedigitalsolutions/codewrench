import { useEffect, useState } from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { useIsFocused } from "@react-navigation/native";
import type { AgentSecretRequest, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  answerableRequests,
  parseAllowedOrigins,
  secretErrorMessage,
  secretValueProblem,
} from "@t3tools/client-runtime/operations/agent-secrets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Redacted from "effect/Redacted";
import { AppText as Text } from "../../components/AppText";
import { ThreadContextSnippet } from "../../components/ThreadContextSnippet";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function ThreadSecretRequest({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const focused = useIsFocused();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!focused) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [focused]);
  const query = useEnvironmentQuery(
    focused ? serverEnvironment.agentSecretRequestsLive({ environmentId, input: {} }) : null,
  );
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const requests = answerableRequests(query.data?.requests ?? [], now).filter(
    (r) => r.threadId === threadId,
  );
  const request = requests.find((r) => !dismissed.has(r.id));
  if (!focused) return null;
  if (!request)
    return requests.length ? (
      <Pressable
        accessibilityRole="button"
        className="absolute bottom-36 left-4 right-4 z-50 rounded-xl border border-border bg-screen p-3"
        onPress={() => setDismissed(new Set())}
      >
        <Text>Credentials requested ({requests.length})</Text>
      </Pressable>
    ) : null;
  return (
    <CredentialDialog
      key={`${environmentId}:${request.id}`}
      environmentId={environmentId}
      request={request}
      onDismiss={() => setDismissed((current) => new Set([...current, request.id]))}
    />
  );
}

function CredentialDialog({
  environmentId,
  request,
  onDismiss,
}: {
  environmentId: EnvironmentId;
  request: AgentSecretRequest;
  onDismiss: () => void;
}) {
  const provide = useAtomCommand(serverEnvironment.agentSecretRequestsProvide, {
    reportFailure: false,
    reportDefect: false,
  });
  const decline = useAtomCommand(serverEnvironment.agentSecretRequestsDecline, {
    reportFailure: false,
    reportDefect: false,
  });
  const [value, setValue] = useState("");
  const [sites, setSites] = useState(request.suggestedOrigin ?? "");
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") {
        setValue("");
        setShown(false);
      }
    });
    return () => subscription.remove();
  }, []);
  const close = () => {
    if (!busy) {
      setValue("");
      setShown(false);
      onDismiss();
    }
  };
  const submit = async (save: boolean) => {
    if (busy) return;
    const origins = request.replaces ? null : parseAllowedOrigins(sites);
    if (save) {
      const problem = secretValueProblem(value);
      if (problem) {
        setError(problem);
        return;
      }
      if (origins && !origins.ok) {
        setError(origins.message);
        return;
      }
    }
    const secret = Redacted.make(value);
    setValue("");
    setShown(false);
    setBusy(true);
    setError(null);
    const result = save
      ? await provide({
          environmentId,
          input: {
            requestId: request.id,
            value: secret,
            ...(origins?.ok ? { allowedOrigins: origins.origins } : {}),
          },
        })
      : await decline({ environmentId, input: { requestId: request.id } });
    setBusy(false);
    if (result._tag === "Failure") setError(secretErrorMessage(squashAtomCommandFailure(result)));
    else onDismiss();
  };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 justify-center bg-black/60 p-5"
      >
        <ScrollView
          className="max-h-[85%] rounded-2xl bg-screen p-5"
          style={{ flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: 24 }}
        >
          <Text accessibilityRole="header" className="text-xl font-semibold">
            {request.label}
          </Text>
          <Text className="mt-2">
            Saved on the connected machine, outside chat. Agents with shell access there can read
            it.
          </Text>
          <Text className="mt-4 font-semibold">The agent says</Text>
          <Text>{request.reason}</Text>
          <ThreadContextSnippet
            threadTitle={request.threadTitle}
            latestAssistantPreview={request.latestAssistantPreview}
            dedupeAgainst={request.reason}
          />
          <Text className="mt-2">{request.name}</Text>
          {request.replaces && <Text className="mt-2">This replaces the saved credential.</Text>}
          <Text className="mt-4">Value</Text>
          <TextInput
            accessibilityLabel="Credential value"
            value={value}
            onChangeText={setValue}
            secureTextEntry={!shown}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            textContentType="none"
            editable={!busy}
            className="mt-2 rounded-lg border border-border p-3 text-foreground"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={shown ? "Hide value" : "Show value"}
            onPress={() => setShown((v) => !v)}
            disabled={busy}
            className="py-3"
          >
            <Text>{shown ? "Hide value" : "Show value"}</Text>
          </Pressable>
          {!request.replaces && (
            <>
              <Text>Only type it on this site (optional)</Text>
              <TextInput
                accessibilityLabel="Allowed site"
                value={sites}
                onChangeText={setSites}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!busy}
                placeholder="https://example.com"
                className="mt-2 rounded-lg border border-border p-3 text-foreground"
              />
            </>
          )}
          {error && (
            <Text accessibilityRole="alert" className="mt-3">
              {error}
            </Text>
          )}
          <View className="mt-5 flex-row flex-wrap gap-4">
            <Pressable accessibilityRole="button" disabled={busy} onPress={close} className="py-3">
              <Text>Later</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void submit(false)}
              className="py-3"
            >
              <Text>Decline</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy || !value}
              onPress={() => void submit(true)}
              className="rounded-lg bg-primary px-4 py-3"
            >
              <Text className="text-primary-foreground">{busy ? "Saving…" : "Save securely"}</Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}
