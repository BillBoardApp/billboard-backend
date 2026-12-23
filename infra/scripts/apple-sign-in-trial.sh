#!/usr/bin/env bash
# Creates, changes and removes the Sign in with Apple trial (README.md, "The Sign in with Apple trial"). For the
# maintainers to run by hand, with their own AWS sign-in: no workflow runs it, and the production deploy does not know
# the trial exists.
#
#   scripts/apple-sign-in-trial.sh create <test app ID> [appleSteps=off] [signUpStep=off] [realSender=on]
#   scripts/apple-sign-in-trial.sh remove   # the stack, its uploaded code, Apple's test key in AWS; then check
#   scripts/apple-sign-in-trial.sh check    # lists anything of the trial that is still in the account
#
# Run create again to change a switch: one left out goes back to its normal position (on, on, off).
# lib/stacks/apple-sign-in-trial.ts says what each does.
set -euo pipefail
cd "$(dirname "$0")/.."

name=AppleSignInTrial
stack="${name}Stack"
key_secret=Billboard/AppleSignInTrialKey
asset_prefix=apple-sign-in-trial/

usage() { sed -n '6,8p' "$0" | sed 's/^# *//' >&2; exit 2; }

create() {
  local app_id="${1:-}" context=() switch
  [[ "$app_id" == *.* && "$app_id" != *=* ]] || usage
  shift
  for switch in "$@"; do
    [[ "$switch" =~ ^(appleSteps|signUpStep|realSender)=(on|off)$ ]] || usage
    context+=(-c "$switch")
  done
  # Not cdk.out, so a production deploy from this directory can never pick the trial up from there.
  local out
  out="$(mktemp -d)"
  # shellcheck disable=SC2064 # the path is known now
  trap "rm -rf '$out'" EXIT
  npx cdk deploy "$stack" --app 'npx ts-node --prefer-ts-exts bin/apple-sign-in-trial.ts' --output "$out" \
    -c "testAppId=$app_id" ${context[@]+"${context[@]}"}
}

asset_bucket() {
  aws cloudformation describe-stacks --stack-name CDKToolkit \
    --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue" --output text
}

# Every version and delete marker under the trial's prefix: the bucket is versioned, so a plain delete would keep them.
asset_versions() {
  aws s3api list-object-versions --bucket "$1" --prefix "$asset_prefix" \
    --query '{Objects: [Versions, DeleteMarkers][].{Key: Key, VersionId: VersionId}}' --output json
}

remove() {
  aws cloudformation delete-stack --stack-name "$stack"
  aws cloudformation wait stack-delete-complete --stack-name "$stack"
  local bucket versions
  bucket="$(asset_bucket)"
  versions="$(asset_versions "$bucket")"
  if grep -q '"Key"' <<< "$versions"; then
    aws s3api delete-objects --bucket "$bucket" --delete "$versions" --query Errors --output text
  fi
  # At once, with no recovery window. It is only a copy: the .p8 file is in the maintainers' password manager until the
  # key is revoked at Apple.
  aws secretsmanager delete-secret --secret-id "$key_secret" --force-delete-without-recovery --query Name --output text
  check
}

check() {
  local left=0 found bucket
  # A listing that fails stops the script (set -e), so an access error is never read as "nothing left".
  look() {
    local what="$1"
    shift
    found="$("$@" --output text)"
    # An empty page of a long listing can print None.
    found="$(grep -vx None <<< "$found" || true)"
    if [ -n "$found" ]; then
      echo "Still there: $what: ${found//[$'\t\n']/ }"
      left=1
    fi
  }
  look stack aws cloudformation list-stacks \
    --query "StackSummaries[?StackName=='$stack' && StackStatus!='DELETE_COMPLETE'].StackStatus"
  look 'user pool' aws cognito-idp list-user-pools --max-results 60 \
    --query "UserPools[?starts_with(Name, '$name')].Name"
  look table aws dynamodb list-tables --query "TableNames[?starts_with(@, '$name')]"
  look 'table backup' aws dynamodb list-backups --backup-type ALL \
    --query "BackupSummaries[?starts_with(TableName, '$name')].BackupName"
  look functions aws lambda list-functions --query "Functions[?starts_with(FunctionName, '$name')].FunctionName"
  look API aws apigatewayv2 get-apis --query "Items[?starts_with(Name, '$name')].Name"
  look 'log groups' aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/$name" \
    --query 'logGroups[].logGroupName'
  look roles aws iam list-roles --query "Roles[?starts_with(RoleName, '$name')].RoleName"
  # Secrets Manager deletes in the background, so a key just removed can show here for a minute.
  look "Apple's test key (if you just removed it, check again in a minute)" \
    aws secretsmanager list-secrets --include-planned-deletion \
    --filters "Key=name,Values=$key_secret" --query 'SecretList[].Name'
  bucket="$(asset_bucket)"
  look 'uploaded code' aws s3api list-object-versions --bucket "$bucket" --prefix "$asset_prefix" \
    --query '[Versions, DeleteMarkers][].Key'
  if [ "$left" -ne 0 ]; then return 1; fi
  echo 'Nothing of the trial is left in this AWS account and region.'
}

case "${1:-}" in
  create) shift; create "$@" ;;
  remove) [ $# -eq 1 ] || usage; remove ;;
  check) [ $# -eq 1 ] || usage; check ;;
  *) usage ;;
esac
