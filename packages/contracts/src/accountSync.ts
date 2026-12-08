import * as Schema from "effect/Schema";
import { ManagedSkillManifest } from "./managedSkills.ts";
import { RoutingMode, RoutingPreference } from "./settings.ts";

export const AccountSyncIdentity = Schema.Struct({
  cloudUserId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  relayIssuer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
});
export type AccountSyncIdentity = typeof AccountSyncIdentity.Type;
export const accountSyncSubject = (identity: AccountSyncIdentity) =>
  `cloud-connect:${encodeURIComponent(identity.relayIssuer)}:${encodeURIComponent(identity.cloudUserId)}`;
export const AccountSyncExportRequest = Schema.Struct({
  ...AccountSyncIdentity.fields,
  cursor: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 }))),
});
export type AccountSyncExportRequest = typeof AccountSyncExportRequest.Type;
export const AccountSyncSkill = Schema.Struct({
  manifest: ManagedSkillManifest,
  enabled: Schema.Boolean,
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String.check(
          Schema.isPattern(/^(?!.*(?:^|\/)\.\.?(?:\/|$))[a-zA-Z0-9_. -]+(?:\/[a-zA-Z0-9_. -]+)*$/),
          Schema.isMaxLength(512),
        ),
        executable: Schema.Boolean,
        content: Schema.String.check(Schema.isMaxLength(2_800_000)),
      }),
    ).check(Schema.isMaxLength(256)),
  ),
});
export type AccountSyncSkill = typeof AccountSyncSkill.Type;
export const ACCOUNT_SYNC_MAX_SKILL_BYTES = 4 * 1024 * 1024;
export const accountSyncSkillBytes = (skill: AccountSyncSkill): number =>
  new TextEncoder().encode(JSON.stringify(skill)).length;
export const AccountSyncSnapshot = Schema.Struct({
  identity: AccountSyncIdentity,
  // Redaction keeps credentials out of Effect diagnostics. Never persist this snapshot in clients.
  openRouterKey: Schema.NullOr(
    Schema.Redacted(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
  ),
  routing: Schema.Struct({
    routingMode: RoutingMode,
    routingPreference: RoutingPreference,
    routingPacing: Schema.Boolean,
  }),
  skills: Schema.Array(AccountSyncSkill).check(
    Schema.isMaxLength(1024),
    Schema.makeFilter(
      (skills) =>
        skills.reduce((bytes, skill) => bytes + accountSyncSkillBytes(skill), 0) <=
        ACCOUNT_SYNC_MAX_SKILL_BYTES,
    ),
  ),
  skippedSkills: Schema.Number,
  nextCursor: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 }))),
});
export type AccountSyncSnapshot = typeof AccountSyncSnapshot.Type;
export const AccountSyncResult = Schema.Struct({
  credentialRestored: Schema.Boolean,
  skillsAdded: Schema.Number,
  skippedSkills: Schema.Number,
});
export type AccountSyncResult = typeof AccountSyncResult.Type;
