# Evaluating Auto-Pilot changes

The quality policy runs in comparison mode. `autoPilotPolicy: "quality-shadow"`
records its recommendation alongside the existing routing decision; `"legacy"`
disables that comparison. Neither setting enables automatic quality-policy
dispatch. Account participation, explicit model choices, paid-use settings and
spending limits continue to govern the existing router.

## Capability evidence

Maintain `autoPilotCapabilities` through the existing authenticated server settings
update operation. It is a replacement map: removing a profile revokes its evidence.
Each profile identifies an exact account and model, its evidence source/reference,
verification date, task-class quality levels, supported tools, attachment media
types, context capacity and reasoning settings. Empty profiles are the default;
do not seed them from model names or prices. Profiles expire after 30 days or their
explicit earlier expiry.

Supported task classes are editing, repository investigation (`repo-investigation`),
debugging, writing, attachments and delegation. Quality levels 1–3 correspond to
basic, standard and advanced work. Tool requirements use `read`, `edit`, `shell`
and `delegate`. Only claim support demonstrated by the cited evidence.

## Validation and promotion

Run the offline suite with:

```sh
vp test run apps/server/src/routing/qualityPolicy.test.ts packages/contracts/src/routingCapabilities.test.ts apps/server/src/routing/RoutingService.test.ts apps/server/src/routing/RoutingDecisionStore.test.ts
```

These tests establish routing correctness, including replay, constraints and
escalation limits. They do not establish that a model completes real work better.
Before enabling a future automatic policy, compare it with the current policy on
the same representative tasks: straightforward edits, repository investigation,
multi-file debugging, writing, attachment interpretation and delegated work.
Keep the input, acceptance checks, model settings, retries, elapsed time and usage
for each result. Require no decline in verified success in any category and no
regression in permission, explicit-selection or spending constraints. Obtain
authorization before adding paid benchmark runs.

Read daily diagnostics as attempt outcomes and routing decisions separately.
Provider completion is not verified task success. Explicit retry feedback records
a correction; a generic failure or a manual model change is not quality evidence.
Verified-success and task-quality-failure evidence requires a trusted verifier;
zero observations mean no evidence was recorded, not that tasks were all successful.

Release through the existing compatible desktop/server update process. Keep the
legacy policy switch available during evaluation and rollback; preserve diagnostics
when changing policy so the comparison remains auditable.
