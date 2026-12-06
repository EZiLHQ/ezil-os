#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
scratch=$(mktemp -d /tmp/ezil-mum-tests.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
passed=0 failed=0

fixture() {
    case_dir=$scratch/$1
    python3 "$here/fixture.py" "$case_dir" "$2"
}
ns=()
run() {
    local expected=$1 script=$2; shift 2
    local actual=0
    PATH="$case_dir/bin:$PATH" bash "$case_dir/checkout/deploy/aws/mum/$script" "$@" "${ns[@]}" --release-dir "$case_dir/release" > "$case_dir/output" 2>&1 || actual=$?
    if [[ "$expected" == pass ]]; then [[ "$actual" == 0 ]]; else [[ "$actual" != 0 ]]; fi
}
check() { python3 "$here/assert.py" "$case_dir" "$1"; }
test_case() {
    local label=$1; shift
    # Each case is a fresh Bash process: set -e is not disabled by a surrounding
    # conditional in the parent test runner.
    if bash "$here/run.sh" --case "$@"; then
        printf 'PASS %s\n' "$label"; passed=$((passed + 1))
    else
        printf 'FAIL %s\n' "$label"; failed=$((failed + 1))
    fi
}

if [[ "${1:-}" == --case ]]; then
    name=$2; scenario=$3; mode=$4
    fixture "$name" "$scenario"
    # prd-<case>: the same scenario under --namespace prd (fixture.py renders prd names).
    if [[ "$name" == prd-* ]]; then ns=(--namespace prd); name=${name#prd-}; fi
    case "$name" in
        unpinned-promote|origin)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check "$mode"
            check no-secret-write ;;
        recovery-promote)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check "$mode"
            check no-secret-write
            check no-lifecycle-publish
            cmp "$case_dir/config.json" "$case_dir/original-config.json"
            [[ ! -e "$case_dir/release/promotion.json" ]] ;;
        manifest)
            run fail promote-ami.sh --manifest "$case_dir/config.json" --apply
            check "$mode" ;;
        mum-config)
            run fail promote-ami.sh --ami ami-22222222222222222 --config /root/ezil-aws-mum/config/lifecycle.mum.json --apply
            check "$mode" ;;
        unknown-ns)
            run fail rebuild-ami.sh --namespace qa --desktop-image desktop:test --source-sha aaaaaaaa --apply
            check "$mode"
            [[ ! -s "$case_dir/calls.jsonl" ]] ;;
        rebase-flags)
            run fail rebuild-ami.sh --desktop-image desktop:test --source-sha aaaaaaaa --previous-desktop-image-ref x --previous-desktop-image-id y --apply
            check "$mode" ;;
        foundation-readback-rollback)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check foundation-stopped
            check foundation-partial
            printf '%s\n' '{"noop_rollback":true}' > "$case_dir/scenario.json"
            run pass promote-ami.sh --rollback --config "$case_dir/config.json" --apply
            check rollback ;;
        foundation-*)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check foundation-stopped
            check "$mode" ;;
        lifecycle-*)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check no-secret-write
            check "$mode"
            if [[ "$name" == lifecycle-template-* || "$name" == lifecycle-baseline-* ]]; then
                cmp "$case_dir/config.json" "$case_dir/original-config.json"
                check no-lifecycle-publish
            fi ;;
        recipe-*)
            version=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("version", "1.0.2"))' "$scenario")
            flags=(--desktop-image desktop:test --source-sha aaaaaaaa --recipe-version "$version" --config "$case_dir/ami-config.json")
            if [[ "$name" == recipe-dry ]]; then
                run pass rebuild-ami.sh "${flags[@]}"
                check recipe-dry
            elif [[ "$mode" == pass ]]; then
                run pass rebuild-ami.sh "${flags[@]}" --apply
                check recipe-applied
            else
                run fail rebuild-ami.sh "${flags[@]}" --apply
                check "$mode"
                if [[ "$name" != recipe-config-race && "$name" != recipe-build-fail ]]; then
                    cmp "$case_dir/ami-config.json" "$case_dir/original-ami-config.json"
                fi
                if [[ "$name" != recipe-build-fail ]]; then check recipe-no-bake; fi
            fi ;;
        dry-rebuild)
            run pass rebuild-ami.sh --desktop-image desktop:test --source-sha aaaaaaaa
            check dry-rebuild ;;
        dry-promote)
            run pass promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json"
            check dry-promote ;;
        promote|object-secret|rollback|dry-rollback|noop-rollback)
            run pass promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check promote
            if [[ "$name" == rollback || "$name" == noop-rollback ]]; then
                run pass promote-ami.sh --rollback --config "$case_dir/config.json" --apply
                check rollback
            elif [[ "$name" == dry-rollback ]]; then
                cp "$case_dir/config.json" "$case_dir/pre-dry.json"
                cp "$case_dir/secret.json" "$case_dir/pre-dry-secret.json"
                run pass promote-ami.sh --rollback --config "$case_dir/config.json"
                cmp "$case_dir/config.json" "$case_dir/pre-dry.json"
                cmp "$case_dir/secret.json" "$case_dir/pre-dry-secret.json"
            fi ;;
        partial-rollback)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check no-secret-write
            printf '%s\n' '{"noop_rollback":true}' > "$case_dir/scenario.json"
            run pass promote-ami.sh --rollback --config "$case_dir/config.json" --apply
            check rollback ;;
        durable|version-race|wrong-output|secret-race|secret-drift|synth-fail|stack-fail)
            run fail promote-ami.sh --ami ami-22222222222222222 --config "$case_dir/config.json" --apply
            check no-secret-write
            if [[ "$name" == durable ]]; then check 'refuse-lifecycle resource type mismatch'; fi
            if [[ "$name" == version-race ]]; then check 'refuse-published versions changed'; fi ;;
        region)
            AWS_REGION=us-east-1 run fail rebuild-ami.sh --desktop-image desktop:test --source-sha aaaaaaaa --apply
            check 'refuse-region must' ;;
        available)
            run pass rebuild-ami.sh --desktop-image desktop:test --source-sha aaaaaaaa --apply
            check available ;;
        *)
            run fail rebuild-ami.sh --desktop-image desktop:test --source-sha aaaaaaaa --apply
            check "$mode" ;;
    esac
    exit 0
fi

test_case 'rebuild dry-run sequence and zero mutations' dry-rebuild '{}' dry-rebuild
test_case 'all previous parameters and archive root preserved' parameters '{}' parameters
test_case 'wrong AWS account refused' account '{"wrong_account":true}' 'refuse-wrong AWS account'
test_case 'wrong AWS region refused' region '{}' region
test_case 'non-amd64 image refused' arm '{"arm":true}' 'refuse-linux/amd64'
test_case 'ECR image ID mismatch refused' mismatch '{"image_mismatch":true}' 'refuse-image ID mismatch'
test_case 'index not matching the local image refused' index '{"image_index":true}' 'refuse-image ID mismatch'
test_case 'containerd index pins its single amd64 child' index-ok '{"image_index_ok":true}' index-child
test_case 'multi-platform index refused' index-two '{"image_index_two":true}' 'refuse-linux/amd64'
test_case 'stack without RoleARN gets no --role-arn' no-role '{"no_stack_role":true}' no-stack-role
test_case 'extra parameter change refused' extra '{"extra_parameter":true}' 'refuse-extra parameter'
test_case 'SSM resolved parent drift refused' ssm '{"ssm_drift":true}' 'refuse-resolved SSM'
test_case 'unexpected resource change refused' resource '{"extra_resource":true}' 'refuse-unexpected resource'
test_case 'immutable recipe replacement refused' immutable '{}' 'refuse-immutable Image Builder'
test_case 'polling/AVAILABLE path (non-replacing test double only)' available '{"non_replacing_double":true}' available
test_case 'FAILED build persists ARN and no AMI' build-fail '{"non_replacing_double":true,"build_fail":true}' failed-build
test_case 'poll request bounded by remaining 90-minute deadline' poll-timeout '{"non_replacing_double":true,"poll_timeout":true}' poll-timeout
test_case 'promotion dry-run and latest published N+1' dry-promote '{}' dry-promote
test_case 'promotion preserves string-encoded deployment and all other secret keys' promote '{}' promote
test_case 'promotion preserves object-encoded deployment and all other secret keys' object-secret '{"object_secret":true}' promote
test_case 'rollback restores previous AMI/template/workflow and preserves unrelated values' rollback '{}' rollback
test_case 'rollback dry-run leaves config and secret unchanged' dry-rollback '{}' dry-rollback
test_case 'rollback accepts verified CloudFormation no-op' noop-rollback '{"noop_rollback":true}' rollback
test_case 'rollback recovers promotion that failed at synth' partial-rollback '{"synth_fail":true}' rollback
test_case 'durable resource replacement refused' durable '{"durable":true}' no-secret-write
test_case 'concurrent lifecycle publication refused' version-race '{"version_race":true}' no-secret-write
test_case 'unexpected deployed version leaves secret unchanged' wrong-output '{"wrong_output":true}' no-secret-write
test_case 'concurrent secret edit refused' secret-race '{"secret_race":true}' no-secret-write
test_case 'preexisting secret deployment drift refused' secret-drift '{"secret_drift":true}' no-secret-write
test_case 'preexisting secret template version drift refused before foundation execute' foundation-secret-drift '{"secret_template_drift":true}' no-foundation-execute
test_case 'foundation parameter and Dynamic details accepted' promote '{"foundation_dynamic":true}' promote
test_case 'foundation extra resource refused before execution' foundation-resource '{"foundation_extra_resource":true}' no-foundation-execute
test_case 'foundation extra parameter refused before execution' foundation-parameter '{"foundation_extra_parameter":true}' no-foundation-execute
test_case 'foundation resolved SSM drift refused' foundation-ssm '{"foundation_ssm":true}' no-foundation-execute
test_case 'foundation different role refused' foundation-role '{"foundation_role":true}' no-foundation-execute
test_case 'foundation absent role refused' foundation-no-role '{"foundation_no_role":true}' no-foundation-execute
test_case 'foundation role race refused' foundation-role-race '{"foundation_role_race":true}' no-foundation-execute
test_case 'foundation parameter race refused' foundation-stack-race '{"foundation_stack_race":true}' no-foundation-execute
test_case 'foundation launch-template identity refused' foundation-identity '{"foundation_identity":true}' no-foundation-execute
test_case 'configured template AMI mismatch refused' foundation-config-mismatch '{"configured_template_mismatch":true}' no-foundation-execute
test_case 'foundation extra property refused' foundation-property '{"foundation_property":true}' no-foundation-execute
test_case 'foundation nested property path refused' foundation-path '{"foundation_path":true}' no-foundation-execute
test_case 'foundation context changes outside ImageId refused' foundation-context '{"foundation_context":true}' no-foundation-execute
test_case 'foundation replacement refused' foundation-replacement '{"foundation_replacement":true}' no-foundation-execute
test_case 'foundation incomplete change-set page refused' foundation-page '{"foundation_page":true}' no-foundation-execute
test_case 'foundation concurrent template version refused' foundation-version-race '{"foundation_version_race":true}' no-foundation-execute
test_case 'foundation read-back AMI mismatch blocks lifecycle publication' foundation-readback-mismatch '{"foundation_readback_mismatch":true}' foundation-partial
test_case 'foundation read-back version mismatch blocks lifecycle publication' foundation-readback-version '{"foundation_readback_version":true}' foundation-partial
test_case 'foundation read-back data drift blocks lifecycle publication' foundation-readback-data '{"foundation_readback_data":true}' foundation-partial
test_case 'foundation post-update parameter drift blocks lifecycle publication' foundation-post-parameter '{"foundation_post_parameter":true}' foundation-partial
test_case 'foundation read-back AWS failure blocks lifecycle publication' foundation-readback-fail '{"foundation_readback_fail":true}' foundation-partial
test_case 'foundation wait failure blocks lifecycle publication' foundation-wait-fail '{"foundation_wait_fail":true}' foundation-partial
test_case 'rollback after foundation read-back failure restores retained version' foundation-readback-rollback '{"foundation_readback_mismatch":true}' rollback
test_case 'synth failure leaves app secret unchanged' synth-fail '{"synth_fail":true}' no-secret-write
test_case 'stack failure leaves app secret unchanged' stack-fail '{"stack_fail":true}' no-secret-write
test_case 'version dry-run synthesizes candidate and leaves real config byte-identical' recipe-dry '{}' pass
test_case 'allowed component/recipe replacements and pipeline reference proceed' recipe-allowed '{}' pass
test_case 'version comparison is numeric' recipe-numeric '{"version":"1.0.10"}' pass
test_case 'equal version refused before synth or writes' recipe-equal '{"version":"1.0.1"}' 'refuse-recipe version must be greater'
test_case 'lower version refused before synth or writes' recipe-lower '{"version":"0.9.9"}' 'refuse-recipe version must be greater'
test_case 'non-semantic version refused' recipe-invalid '{"version":"1.0.02"}' 'refuse-recipe version must be x.y.z'
test_case 'out-of-range Image Builder version refused' recipe-range '{"version":"1073741824.0.0"}' 'refuse-recipe version exceeds'
test_case 'IAM change in change-set description refused' recipe-iam '{"iam_change":true}' 'refuse-unexpected resource change'
test_case 'IAM template drift refused before uploads' recipe-template-iam '{"template_iam":true}' 'refuse-unexpected template resource change'
test_case 'parameter definition drift in synthesized template refused' recipe-template-param '{"template_parameter":true}' 'refuse-unexpected template parameter'
test_case 'live template ? for a non-ASCII character is not a Data change' recipe-nonascii '{"non_ascii_data":true}' pass
test_case 'dynamic value entries explained by references proceed' recipe-dynamic '{"live_dynamic":true}' pass
test_case 'dynamic entry on an unexplained property refused' recipe-dynamic-bad '{"dynamic_unexplained":true}' 'refuse-unexpected versioned Image Builder'
test_case 'oversize inline template uploaded to pinned S3 prefix' recipe-large '{"large_template":52000}' pass
test_case 'template exceeding S3 limit refused' recipe-too-large '{"large_template":1048576}' 'refuse-synthesized template exceeds'
test_case 'configuration changes forced only by version string proceed' recipe-forced '{"forced_config_version":true}' pass
test_case 'unrelated infrastructure configuration change refused' recipe-unforced '{"unforced_config":true}' 'refuse-configuration change is not forced'
test_case 'unexplained infrastructure change-set entry refused' recipe-unexplained '{"unexplained_config":true}' 'refuse-unexpected versioned Image Builder'
test_case 'recipe removal refused' recipe-delete '{"delete_recipe":true}' 'refuse-unexpected resource change'
test_case 'missing component replacement refused' recipe-missing '{"missing_component":true}' 'refuse-change set omits component/recipe'
test_case 'pipeline replacement without template cause refused' recipe-pipeline '{"pipeline_replacement":true}' 'refuse-unexpected dependent resource replacement'
test_case 'synth version mismatch refused' recipe-mismatch '{"synth_version_mismatch":true}' 'refuse-synthesized recipe/component version mismatch'
test_case 'live template version drift from local config refused' recipe-live-drift '{"live_version_drift":true}' 'refuse-live recipe/component version differs'
test_case 'incomplete change-set page refused' recipe-page '{"pagination":true}' 'refuse-incomplete change set'
test_case 'version path preserves SSM drift guard' recipe-ssm '{"ssm_drift":true}' 'refuse-resolved SSM'
test_case 'version path preserves nonallowed parameter guard' recipe-param '{"extra_parameter":true}' 'refuse-extra parameter'
test_case 'AMI synth failure leaves original config unchanged' recipe-synth-fail '{"synth_fail":true}' recipe-no-bake
test_case 'change-set execute failure leaves original config unchanged' recipe-execute-fail '{"execute_fail":true}' recipe-update-failed
test_case 'stack update failure leaves original config unchanged' recipe-stack-fail '{"stack_fail":true}' recipe-update-failed
test_case 'concurrent config edit after stack update prevents overwrite and bake' recipe-config-race '{"config_race":true}' recipe-config-race
test_case 'failed bake retains successfully deployed config version and old backup' recipe-build-fail '{"build_fail":true}' recipe-build-fail
for resource in Policy Bucket Key Nested; do
    test_case "lifecycle $resource deletion refused" "lifecycle-delete-$resource" "{\"lifecycle_change\":\"$resource\"}" 'refuse-unexpected lifecycle resource change'
    test_case "lifecycle $resource template modification refused" "lifecycle-template-$resource" "{\"lifecycle_template_change\":\"$resource\"}" 'refuse-lifecycle resource change refused'
done
test_case 'lifecycle version resource addition refused' lifecycle-template-version '{"lifecycle_template_change":"version"}' 'refuse-lifecycle resource addition/removal'
test_case 'lifecycle Lambda code change refused' lifecycle-template-code '{"lifecycle_template_change":"code"}' 'refuse-unexpected lifecycle property'
test_case 'lifecycle unrelated environment change refused' lifecycle-template-environment '{"lifecycle_template_change":"environment"}' 'refuse-lifecycle change is not forced'
test_case 'lifecycle parameter definition change refused' lifecycle-template-parameter '{"lifecycle_template_change":"parameter"}' 'refuse-unexpected lifecycle template parameter'
test_case 'lifecycle synth source drift from live refused' lifecycle-baseline-drift '{"lifecycle_template_drift":true}' 'refuse-live lifecycle template differs'
test_case 'lifecycle missing stack execution role refused' lifecycle-role '{"lifecycle_no_role":true}' 'refuse-lifecycle stack must use its execution role'
test_case 'lifecycle submitted template tampering refused' lifecycle-submitted '{"lifecycle_submitted_drift":true}' 'refuse-submitted lifecycle template mismatch'
for replacement in replacement conditional; do
    test_case "lifecycle $replacement refused" "lifecycle-$replacement" "{\"lifecycle_change\":\"$replacement\"}" 'refuse-lifecycle resource replacement refused'
done
for property in code dynamic; do
    test_case "lifecycle unexplained $property change refused" "lifecycle-$property" "{\"lifecycle_change\":\"$property\"}" 'refuse-unexpected lifecycle property change'
done
test_case 'lifecycle missing change details refused' lifecycle-missing '{"lifecycle_change":"missing"}' 'refuse-unexplained lifecycle resource change'
test_case 'lifecycle parameter value drift refused' lifecycle-parameter '{"lifecycle_change":"parameter"}' 'refuse-lifecycle parameter/resolved SSM change'
test_case 'lifecycle resolved SSM value drift refused' lifecycle-ssm '{"lifecycle_change":"ssm"}' 'refuse-lifecycle parameter/resolved SSM change'
test_case 'lifecycle incomplete change-set page refused' lifecycle-page '{"lifecycle_change":"page"}' 'refuse-incomplete change set'
test_case 'lifecycle change-set property values checked' lifecycle-context '{"lifecycle_change":"context"}' 'refuse-lifecycle change-set values are not'
# Namespace prd (production): the same flows under --namespace prd with the post-P4 pin
# stand-ins; assert.py first proves no recorded call or output names a mum resource.
P='"namespace":"prd","prd_pins":true'
test_case 'prd rebuild dry-run sequence and zero mutations' prd-dry-rebuild "{$P}" dry-rebuild
test_case 'prd all previous parameters and archive root preserved' prd-parameters "{$P}" parameters
test_case 'prd polling/AVAILABLE path' prd-available "{$P,\"non_replacing_double\":true}" available
test_case 'prd recipe version update proceeds' prd-recipe-allowed "{$P}" pass
test_case 'prd promotion dry-run and latest published N+1' prd-dry-promote "{$P}" dry-promote
test_case 'prd promotion edits only the production secret deployment' prd-promote "{$P,\"authority_origin\":\"https://os-prod.ezil.work\"}" promote
test_case 'prd rollback restores previous AMI/template/workflow' prd-rollback "{$P}" rollback
test_case 'prd foundation launch-template identity refused' prd-foundation-identity "{$P,\"foundation_identity\":true}" no-foundation-execute
test_case 'prd lifecycle Lambda code change refused' prd-lifecycle-template-code "{$P,\"lifecycle_template_change\":\"code\"}" 'refuse-unexpected lifecycle property'
test_case 'prd unpinned rebuild refused before any AWS call' prd-unpinned '{"namespace":"prd"}' 'refuse-not pinned yet'
test_case 'prd unpinned promotion refused before any AWS call' prd-unpinned-promote '{"namespace":"prd"}' 'refuse-not pinned yet'
test_case 'prd pointed at mum stacks refused' prd-mum-data '{"prd_pins":true}' 'refuse-unexpected CloudFormation execution role'
test_case 'prd AMI baked with the staging enroll URL refused' prd-enroll "{$P,\"enroll_url\":\"https://os-staging.ezil.work/api/compute/aws/enroll\"}" 'refuse-AMI enroll URL mismatch'
test_case 'mum AMI with the production enroll URL refused' enroll-prod '{"enroll_url":"https://os-prod.ezil.work/api/compute/aws/enroll"}' 'refuse-AMI enroll URL mismatch'
test_case 'prd lifecycle with the staging authority origin refused' prd-origin "{$P,\"authority_origin\":\"https://os-staging.ezil.work\"}" 'refuse-lifecycle authority origin mismatch'
test_case 'mum lifecycle with the production authority origin refused' origin '{"authority_origin":"https://os-prod.ezil.work"}' 'refuse-lifecycle authority origin mismatch'
test_case 'prd malformed manifest promotion refused' prd-manifest "{$P}" 'refuse-release refused'
test_case 'prd previous pair without source evidence refused' prd-rebase-flags "{$P}" 'refuse-deployed release manifest required'
test_case 'prd never reads mum operator configs' prd-mum-config "{$P}" 'refuse-foreign namespace operator path'
test_case 'unknown namespace refused before any AWS call' unknown-ns '{}' 'refuse-unknown namespace'
printf 'RESULT: %d passed, %d failed\n' "$passed" "$failed"
((failed == 0))
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/base-ami.py"
python3 "$here/locking.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/prd_namespace.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/rebase.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/secret_cas.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/registry_codec.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/rollout.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/registry_gc.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/test_app_swap.py"

PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/prd_rebase.py"
PYTHONDONTWRITEBYTECODE=1 python3 -B "$here/prd_paths.py"
