# infra

The AWS CDK app for Billboard: 15 stacks in one AWS account and region. The entry point is `bin/billboard-infra.ts`.
Lambda code comes from `../services` as a release (zips plus a manifest), the share site from `../website`, and the
release types from `../contracts`.

This app is what production runs: `.github/workflows/deploy.yml` deploys it from `main` once the project's maintainers
approve the run ([../docs/DEPLOYING.md](../docs/DEPLOYING.md)). Its configuration holds the production values, except
the AWS account ID, which the deploy workflow passes from a secret.

## Commands

Run `npm run setup` once at the repository root (it runs `npm ci` here), then, from this directory:

| Command | What it does | AWS |
|---|---|---|
| `npm test` | Jest suites in `test/`: every stack synthesized offline and checked, the release flow, `security.test.ts` (deletion protection, encryption, TLS, WAF, route authorization, IAM) | none |
| `npm run typecheck` | `tsc --noEmit` | none |
| `npm run synth` | `cdk synth --quiet --no-lookups --no-notices` into `cdk.out/` | none, if no credentials are loaded (below) |
| `npm run release:check-deploy-guard -- --diff <cdk-diff.txt> --templates cdk.out` | Fails if a `cdk diff` replaces or deletes a Cognito pool or client, a table, a bucket, a secret or the feedback stream mapping (`--allow <Stack>/<LogicalId>` for an intended one) | none |
| `npx cdk diff` | Compares the synthesized stacks with a deployed account | reads |
| `npx cdk deploy` | Deploys stacks | **writes** |
| `npm run release:sync-prod-alias-versions -- --templates cdk.out` | Copies each live `prod` alias version into its SSM pin (`--dry-run` only reads) | **writes** |
| `npm run release:deploy-lambdas -- --outputs cdk-outputs.json` | Starts CodeDeploy for every changed `prod` alias and waits | **writes** |

The last four act on whatever account your credentials point at. `npm test` also checks the repository's workflows
(`test/workflows.test.ts`, `test/deploy-workflow.test.ts`).

**Offline synth.** `bin/billboard-infra.ts` uses `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION` when set and falls
back to the account and region in `lib/config/deployment-identity.ts` (AWS's documentation example account; the deploy
workflow sets `CDK_DEFAULT_ACCOUNT` to the real one). With credentials, a profile or a region loaded,
the CDK CLI calls STS and fills those in from your environment. The app looks nothing up. To be sure synth stays
offline:

```bash
env -u AWS_PROFILE -u AWS_DEFAULT_REGION AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null npm run synth
```

### Synth inputs

| Input | Kind | Effect |
|---|---|---|
| `BILLBOARD_RELEASE_MANIFEST_FILE`, `BILLBOARD_RELEASE_ID` | env | Build Lambda code from that release. Each artifact's key must be `artifacts/<logicalName>/<sha256>.zip`; a deploy run given `release_id` checks each zip's hash before synth. Without them the templates point at `<handler>.zip` keys |
| `BILLBOARD_STRICT_RELEASE=true` | env | Fail unless every Lambda comes from the manifest and every manifest artifact is used (root `npm run release:synth` sets it) |
| `BILLS_API_POLLER_RESERVED_CONCURRENCY` | env | Unset: reserve 1; `off`: none; an integer ≥ 1: that many |
| `FETCH_RAW_BILLS_RESERVED_CONCURRENCY`, `ENRICH_OFFICIAL_VOTES_RESERVED_CONCURRENCY`, `BILL_SUMMARIZER_RESERVED_CONCURRENCY` | env | Optional reservations, unset by default |
| `shareSiteSourcePath` | context | Site directory; defaults to `../website` |
| `shareSiteCustomDomain` (or the flat `shareSite*` keys) | context | The share site's custom domain |
| `monitoringSlackWorkspaceId`, `monitoringSlackChannelId` | context | Slack channel for alarms (AWS Chatbot); unset, the values in `lib/config/deployment-identity.ts`; an empty string for either turns the Chatbot configurations off |
| `monitoringSlackPageChannelId` | context | Optional second Slack channel for pages; unset, pages go to the alarm channel |
| `userApiSmokeTestSecretName`, `userApiSmokeTestFixturesSecretName`, `userApiSmokeTestWriteChecksEnabled` | context | Turn on the canary's signed-in checks (a secret holding a test account's sign-in) |

## Configuration modules

| File | What it holds |
|---|---|
| `lib/config/deployment-identity.ts` | The AWS account and region, the Route 53 hosted zone, the Slack workspace and channel, the GitHub repository allowed to deploy (`GitHubOidcStack`), and the fixed S3 bucket names. The production values, except the account: AWS's documentation example stands in for it |
| `lib/config/abuse-limits.ts` | Every anti-abuse limit, throttle, alarm threshold and switch (App Attest, the account-integrity modes, the sign-up filter and its daily check, the WAF rate rules, the vote export's route throttle, the unconfirmed sign-up cleanup), with the values production runs. `services/src/shared/abuseLimits.ts` mirrors some of them and `test/abuse-limits.test.ts` checks both |
| `lib/config/*-constants.ts`, `bedrock-models.ts`, `email-constants.ts` | Table, queue and function names, schedules, capacity settings, the Bedrock models, the email domain |

Every switch is read by its handler from the environment, and a value the handler does not recognise means the mild
mode (`watch`, or `plan` for the vote re-stamp), never the stricter one. A switch change is a constant change in a
pull request, with the test that pins it, plus a deploy.

## Stacks

In creation order (`bin/billboard-infra.ts`). Every Lambda has a `prod` alias, an error alarm and a CodeDeploy
deployment group in its stack.

| Stack | What it holds |
|---|---|
| `SharedInfraStack` | The Lambda artifacts bucket; the notification-type and member-stats queues (with DLQs) shared across stacks; the scheduled-job failure queue |
| `EmailStack` | The SES domain identity (Easy DKIM, custom MAIL FROM), its DNS records in the existing hosted zone, the domain's DMARC record and the configuration set for account email |
| `CongressIntegrationServiceStack` | Ingestion from congress.gov: `BillsApiPoller`, `FetchRawBill`, `EnrichOfficialVotes`, `FetchCongressMembersList`, `FetchRawCongressMembers`, their queues and the poller cursor |
| `PriorityServiceStack` | `BillPriorityResolver` (Amazon Bedrock, hourly) and the `BillPriority` table |
| `UserAPIServiceStack` | The Cognito user pool and app clients, the API Gateway REST API with its web ACL, the user-facing Lambdas (votes, preferences, district verification, App Attest, the pre-sign-up check, digests, account deletion and cleanup), and the canary |
| `ShareSiteStack` | The private site bucket, the CloudFront distribution with WAF, the SPA rewrite function, a `/public/*` behaviour proxied to the user API, a `/.well-known/security.txt` behaviour that serves it as `text/plain; charset=utf-8`, the certificate, DNS records and the upload of `../website` |
| `NotificationServiceStack` | The notification pipeline (`NotificationType`, `UserMatcher`, `NotificationFanout`, `NotificationDispatcher`, `UserNotifier`), its queues and table, and the SNS platform application for APNs |
| `SummarizerServiceStack` | `BillDiffer`, `BillSummarizer` (Amazon Bedrock), `CongressMemberSummarizer` |
| `UserStoreStack` | The user tables |
| `AnalyticsServiceStack` | `CongressMemberStats`, `BillStatsAggregator` and its `UserFeedback` stream mapping |
| `CongressStoreStack` | The bill and member buckets, `BillsManifest` and `CongressMembersManifest` and the functions that build them |
| `AggregateDataStoreStack` | The member stats and profile tables, and the members' roll-call record (`CongressMemberVoteRecord`, UX-39d) |
| `MonitoringStack` | The alarm and page topics, the Slack channel configurations (AWS Chatbot), the `BillboardOps` dashboard, the operational alarms (149 metric alarms and 3 composites) and a monthly cost budget |
| `GitHubOidcStack` | Two roles `.github/workflows/deploy.yml` assumes through the account's existing GitHub OIDC provider, trusted only from this repository's `main`: one that publishes Lambda releases to the artifacts bucket, one that deploys through the CDK bootstrap roles |
| `SecurityBaselineStack` | A multi-region CloudTrail trail and its bucket, and cost-allocation tags on every stack |

Store stacks own tables, buckets and queues but grant nothing: each service stack grants its own functions access by
fixed name (`lib/stacks/helpers/data-store-refs.ts`).

## Lambda release flow

CloudFormation creates each Lambda's function, versions, `prod` alias, error alarm and CodeDeploy deployment group,
but it does not move `prod` aliases. Each alias is pinned to its live version through the SSM parameter
`/billboard/prod/lambda-alias-versions/<function>/prod`, which the template resolves at deploy time. A deploy runs:

1. `npm run release:build` at the root (deterministic zips and a manifest) and an upload of the release to the
   artifacts bucket (`../scripts/ci/publish-release.sh`);
2. `npx cdk synth --quiet` with the strict release variables;
3. `npm run release:sync-prod-alias-versions -- --templates cdk.out`;
4. `npx cdk deploy --app cdk.out --all --require-approval never --outputs-file cdk-outputs.json`;
5. `npm run release:deploy-lambdas -- --outputs cdk-outputs.json`.

Step 5 shifts API handlers 10% for 10 minutes, then 100%; queue, stream and scheduled workers shift all at once. A
function's alias error alarm rolls it back during its shift. Deterministic builds make unchanged Lambdas no-ops. For the
production service, `.github/workflows/deploy.yml` runs these steps after a `cdk diff` and the deploy guard
([../docs/DEPLOYING.md](../docs/DEPLOYING.md)).

## Monitoring

Alerts go to Slack only, through AWS Chatbot, in two tiers. Six metric alarms page: `Billboard-API-5XXError`,
`Billboard-Canary-SuccessPercent`, `Billboard-Page-BillsManifestSnapshotStale`,
`Billboard-Heartbeat-NotificationDispatcher`, `Billboard-Notifications-ApnsDeliveryFailures` and
`Billboard-Page-NotificationTypeQueueStalled`. Each notifies `BillboardPageTopic` on ALARM and on OK through `page()`,
and nothing else, so an incident posts once. Every other alarm in `MonitoringStack` notifies `BillboardAlarmTopic`
through `notify()` in `lib/stacks/monitoring.ts`. With `monitoringSlackPageChannelId` unset, the one alarm channel
takes both topics. Nothing in code subscribes an email address, or any other endpoint, to either topic.

The composites `Billboard-Page-AppBroken` (the first three pages: the app is broken) and `Billboard-Page-PushesDown`
(the last three: pushes are down) group the pages on the dashboard. Like `Billboard-Ingest-Unhealthy`, they are a
status view with no action of their own. The members page, not the composites, because Slack's AWS app rejects
CloudWatch composite-alarm notifications ("Event received is not supported"): the paging drill on 2026-11-19 found
that a composite's notification reached `BillboardPageTopic` but never the channel, while metric-alarm
notifications post.

The alarms: 149 metric alarms and 3 composites in `MonitoringStack`, and 206 in the app with the 54 of the service
stacks (each Lambda alias's error alarm, which its CodeDeploy deployment group watches, the API deployment groups' own
5XX and canary alarms, and the WAF sign-up alarm). `test/monitoring.test.ts` pins these totals: a pull request that
adds an alarm changes both places in this file.

## The Sign in with Apple trial

A throwaway copy of the planned sign-in (UX-40), to try on a real iPhone before any of it goes near production:
`AppleSignInTrialStack` (`lib/stacks/apple-sign-in-trial.ts`), with its own user pool, table, HTTP API and two functions
(`../services/src/trials/appleSignIn/`). It holds no real accounts and uses none of production's resources, except the
email sender while `realSender` is on (below). It shares only the AWS account, with its quotas, and the CDK bootstrap
bucket its code passes through. So the trial pool has production's settings but not its sign-up checks (throwaway
addresses, App Attest), which need production's tables.

It is not one of the 15 stacks. It has an app of its own, `bin/apple-sign-in-trial.ts`, which no workflow, npm script or
`cdk.json` names, so the production deploy cannot create, change or delete it. The project's maintainers run it by hand.

**Not yet:** it refuses to build until the checks it needs are joined to it (`../services/src/trials/appleSignIn/checks.ts`
says how).

**Before creating it**, in the Apple Developer account: a test app ID with Sign in with Apple turned on, and a key for it.
Then, with your AWS sign-in and region loaded, store the key and delete its file. The pipe is on purpose: it leaves no
second copy of the key on disk, where one could be committed by mistake.

```bash
jq -n --arg keyId <key ID> --arg teamId <team ID> --rawfile privateKeyPem <file>.p8 '$ARGS.named' |
  aws secretsmanager create-secret --name Billboard/AppleSignInTrialKey --secret-string file:///dev/stdin
rm <file>.p8   # once it is in the password manager
```

**Create it**, from this directory, and again after each change of a switch:

```bash
scripts/apple-sign-in-trial.sh create <test app ID> appleSteps=off   # first: the pool as production's is today
scripts/apple-sign-in-trial.sh create <test app ID>                  # then with the ticket steps, changed in place
```

CDK lists the roles it will create and asks before it does. The outputs are the pool, the client and the API address for
the test app, and `AppleNoticesUrl`, the address to give Apple for its notices.

| Switch | Normally | The other position |
|---|---|---|
| `appleSteps` | `on` | `off`: the pool with production's settings and no ticket steps, to compare with |
| `signUpStep` | `on` | `off`: as when production's sign-up check is switched off. No new Apple account can start, and connected people can still sign in |
| `realSender` | `off` (Cognito's own sender) | `on`: codes come from the real no-reply address, to test that they reach a hidden address. Register the sending domains with Apple first. A bounce counts against the sender that carries real codes and puts the address on the account's do-not-send list, so send a few, stop at the first bounce, and turn it off again |

**What it costs:** about 40 cents a month, for the one secret. The rest is priced by use, and a trial's few hundred
requests come to less than a cent.

**Remove it:** delete the trial accounts in the test app first, so that Apple hears of it. Someone who began with Apple
and never finished has no account to delete, and can take the test app off their iPhone's Sign in with Apple list. Then:

```bash
scripts/apple-sign-in-trial.sh remove   # `check` alone lists what is left, and changes nothing
```

It deletes the stack with everything in it, every version of the uploaded code, and the secret, at once and for good. Then
it looks for anything named after the trial, and fails if it finds something. AWS itself keeps a record that the stack
existed for 90 days. What no script can remove: at Apple, revoke the test key and delete the test app ID; and in SES,
take any test address that bounced off the do-not-send list.

## Deploying your own copy

1. Replace `lib/config/deployment-identity.ts` with your account, region, hosted zone, Slack IDs, GitHub repository
   and globally unique bucket names (the operator scripts in `../services/scripts` and
   `../scripts/ci/build-release.sh` default to the bucket names too). Review `lib/config/abuse-limits.ts`: it holds the
   production service's limits and switch positions.
2. Change the domain in `lib/config/email-constants.ts` and the share site's domain, and the App Attest app ID
   (team and bundle ID) in `../services/src/shared/appAttest/config.ts`.
3. Bootstrap the account (`npx cdk bootstrap`), create a GitHub OIDC provider if you deploy from Actions, and
   authorize your Slack workspace in AWS Chatbot.
4. Create the secrets the stacks read but do not create: `CongressAPIKey` (an api.data.gov key for Congress.gov) and
   the APNs credentials in `Billboard/ApnsCredentials`; optionally `Billboard/AppleDeviceCheckKey` (DeviceCheck) and
   a canary sign-in secret. `Billboard/DistrictVerificationHashSalt`, `Billboard/SharePublicOriginApiKey` and the
   sign-up check's probe token are generated by the stacks. `Billboard/ApnsCredentials` takes an APNs token signing
   key (a `.p8`, which does not expire) or a certificate: the JSON of each is at the top of
   `lib/custom_resources/apns-platform-application-on-event/index.js`. A new value reaches SNS only when `SyncToken`
   in `lib/stacks/notification-service.ts` changes.
5. Request access to the Amazon Bedrock models named in `lib/config/bedrock-models.ts`.
6. Run the release flow above, from your machine or from your own copy of `.github/workflows/deploy.yml`. The workflow
   expects a protected environment named `production` with an `AWS_ACCOUNT_ID` secret, and the roles in
   `GitHubOidcStack` trust the repository named in `deployment-identity.ts`.
