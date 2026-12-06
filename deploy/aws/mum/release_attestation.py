"""Source attestation for forward staging app swaps: GitHub custody, required CI, committed operator.

A forward app-swap must install a commit that this repository holds on main or on a
same-repository pull request, whose required checks (the main ruleset's list) all passed
on that exact SHA. The operator checkout itself must be clean and held the same way, so
a reviewed-source exception cannot be added in an unpushed worktree and then used.

Restores are exempt: they only undo the latest completed swap to its recorded before
state, and a rollback must not depend on GitHub being reachable. This is a cooperative
check in the operator, like the ledger: deploy.sh and raw SSM can still bypass it.
"""
import json
import subprocess

from rebase_manifest import matches, need

REPOSITORY = 'EZiLHQ/ezil-os'
# The main ruleset's required status checks (GET repos/EZiLHQ/ezil-os/rules/branches/main).
REQUIRED_CHECKS = (
    'worker (typecheck + unit) (ubuntu-latest)',
    'app (typecheck + unit) (ubuntu-latest)',
    'sdk + mcp (typecheck + unit) (ubuntu-latest)',
    'shell (bundle check + browser suites) (ubuntu-latest)',
    'tools (typecheck + unit)',
    'DCO',
    'CodeQL (javascript-typescript)',
)
# Only GitHub's own apps may report a required check; any other app could post the same name.
CHECK_APPS = ('github-actions', 'github-advanced-security')
UNATTESTED = 'unattested release source: '


def github(path):
    """One read-only GitHub REST GET through the operator's gh login."""
    result = subprocess.run(['gh', 'api', '-H', 'Accept: application/vnd.github+json', path],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=False)
    need(result.returncode == 0, UNATTESTED + 'GitHub read failed for ' + path.split('?', 1)[0])
    return json.loads(result.stdout)


def same_repository_pulls(sha):
    """Open or merged pull requests containing the commit whose head branch is in this repository, not a fork."""
    return [p for p in github(f'repos/{REPOSITORY}/commits/{sha}/pulls')
            if (p.get('head') or {}).get('repo') and p['head']['repo'].get('full_name') == REPOSITORY
            and (p.get('state') == 'open' or p.get('merged_at'))]


def custody(sha):
    """The commit is on main, or is the head history of an open or merged same-repository pull request."""
    need(matches(r'[0-9a-f]{40}', sha), UNATTESTED + 'invalid commit')
    compare = github(f'repos/{REPOSITORY}/compare/main...{sha}')
    if compare.get('status') in ('identical', 'behind'):
        return {'onMain': True, 'pullRequests': []}
    pulls = same_repository_pulls(sha)
    need(pulls, UNATTESTED + sha[:12] + ' is not on main or a same-repository pull request')
    return {'onMain': False, 'pullRequests': sorted(p['number'] for p in pulls)}


def required_checks(sha):
    """Every required check's latest run on exactly this SHA concluded success."""
    page = github(f'repos/{REPOSITORY}/commits/{sha}/check-runs?per_page=100')
    runs = page.get('check_runs')
    need(isinstance(runs, list) and page.get('total_count') == len(runs), UNATTESTED + 'incomplete check-run listing')
    latest = {}
    for run in runs:
        if run.get('head_sha') == sha and run.get('name') in REQUIRED_CHECKS and (run.get('app') or {}).get('slug') in CHECK_APPS:
            if run['name'] not in latest or run['id'] > latest[run['name']]['id']:
                latest[run['name']] = run
    missing = [name for name in REQUIRED_CHECKS if name not in latest]
    need(not missing, UNATTESTED + sha[:12] + ' has no required check run: ' + ', '.join(missing))
    failed = [name for name in REQUIRED_CHECKS if (latest[name].get('status'), latest[name].get('conclusion')) != ('completed', 'success')]
    need(not failed, UNATTESTED + sha[:12] + ' required checks did not pass: ' + ', '.join(failed))
    return {name: {'id': latest[name]['id'], 'url': latest[name].get('html_url')} for name in REQUIRED_CHECKS}


def operator_checkout(repo):
    """The running operator is a clean checkout of a commit GitHub holds."""
    def git(*args):
        result = subprocess.run(['git', '-C', str(repo), *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=60, check=False, text=True)
        need(result.returncode == 0, UNATTESTED + 'operator checkout is not readable')
        return result.stdout
    need(git('status', '--porcelain', '--untracked-files=no') == '', UNATTESTED + 'operator checkout has uncommitted changes')
    head = git('rev-parse', 'HEAD').strip()
    return {'commit': head, **custody(head)}


def attest(plan, repo):
    """Evidence for a forward app-swap; refuses with UNATTESTED otherwise. Never called for a restore."""
    need(plan['operation'] == 'app-swap', 'attestation applies to forward app swaps only')
    sha = plan['to']['gitSha']
    source = {'commit': sha, **custody(sha)}
    checked = sha
    try:
        checks = required_checks(sha)
    except ValueError:
        # Squash commits on main never get pull-request-only checks (DCO). The ruleset required them on the
        # merged pull request's head instead, so accept exactly that head's checks for a main commit.
        heads = [p['head'].get('sha') for p in same_repository_pulls(sha) if p.get('merged_at')] if source['onMain'] else []
        if len(heads) != 1 or not matches(r'[0-9a-f]{40}', heads[0]):
            raise
        checked, checks = heads[0], required_checks(heads[0])
    return {'schemaVersion': 1, 'repository': REPOSITORY, 'source': source, 'checkedCommit': checked,
            'requiredChecks': checks, 'operator': operator_checkout(repo)}
