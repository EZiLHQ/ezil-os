#!/usr/bin/env python3
"""Credential-free tests; AWS CLI is replaced by an in-memory conditional store."""
import importlib.util
import io
import json
import re
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("lease", Path(__file__).with_name("staging-lock.py"))
lease = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lease)


def matches(item, condition, names, values):
    """Evaluate the DynamoDB condition subset the helper sends (OR of ANDs)."""
    used = set(re.findall(r'[#:]\w+', condition))
    assert used == set(names) | set(values), 'DynamoDB rejects unused or undefined expression names'
    def term(text):
        if text.startswith('attribute_not_exists('):
            return item is None or names[text[21:-1]] not in item
        left, op, right = text.split(' ')
        actual, expected = (item or {}).get(names[left]), values[right]
        if actual is None:
            return False
        return actual == expected if op == '=' else int(actual['N']) < int(expected['N'])
    return any(all(term(part) for part in clause.split(' AND ')) for clause in condition.split(' OR '))


class LeaseTests(unittest.TestCase):
    def setUp(self):
        self.items, self.now, self.before_write, self.after_write, self.lose_response = {}, 1000, None, None, False
        def aws(*args):
            def flag(name): return json.loads(args[args.index(name) + 1]) if name in args else {}
            op = args[0]
            if op == 'get-item':
                self.assertIn('--consistent-read', args)
                item = self.items.get(flag('--key')['scope']['S'])
                return SimpleNamespace(returncode=0, stdout=json.dumps({'Item': item}) if item else '', stderr='')
            if self.before_write:
                hook, self.before_write = self.before_write, None
                hook()
            key = (flag('--item') or flag('--key'))['scope']['S']
            condition = args[args.index('--condition-expression') + 1]
            if not matches(self.items.get(key), condition, flag('--expression-attribute-names'),
                           flag('--expression-attribute-values')):
                return SimpleNamespace(returncode=254, stdout='', stderr='An error occurred (ConditionalCheckFailedException)')
            if op == 'put-item':
                self.items[key] = flag('--item')
            else:
                del self.items[key]
            if self.lose_response:  # committed, but the CLI's retry then fails its condition
                self.lose_response = False
                return SimpleNamespace(returncode=254, stdout='', stderr='An error occurred (ConditionalCheckFailedException)')
            if self.after_write:
                hook, self.after_write = self.after_write, None
                hook()
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        self.addCleanup(patch.stopall)
        patch.object(lease, 'aws', aws).start()
        patch.object(lease.time, 'time', lambda: self.now).start()
        patch.object(lease.sys, 'stderr', io.StringIO()).start()

    def take(self, owner, names, ttl=600):
        """Acquire like a publisher would: returns (exit code, generation token)."""
        out = io.StringIO()
        with redirect_stdout(out):
            code = lease.acquire_resources(owner, names, ttl, 0)
        token = re.search(r'^generation (\w+)$', out.getvalue(), re.M)
        return code, token and token.group(1)

    def hold(self, name):
        return lease.state(self.items.get('shared-staging'))[0].get(name, lease.FREE)

    def umbrella_expiry(self):
        return int(self.items['shared-staging']['expires_at']['N'])

    def test_scopes_and_exclusion(self):
        self.assertEqual(lease.acquire('works-1', 600, 0, 'shared-production'), 0)
        self.assertEqual(lease.acquire('gateway-1', 600, 0, 'shared-production'), 2)
        self.assertEqual(lease.acquire('gateway-1', 600, 0, 'shared-staging'), 0)
        self.assertEqual(lease.assert_owner('works-1', 'shared-production'), 0)
        self.assertEqual(lease.assert_owner('gateway-1', 'shared-production'), 2)

    def test_release_cannot_delete_other_owner(self):
        lease.acquire('works-1', 600, 0, 'shared-production')
        self.assertEqual(lease.release('works-2', 'shared-production'), 2)
        self.assertIn('shared-production', self.items)
        self.assertEqual(lease.release('works-1', 'shared-production'), 0)

    def test_expired_lease_and_same_owner_retry(self):
        lease.acquire('works-1', 1, 0, 'shared-production')
        self.assertEqual(lease.assert_owner('works-1', 'shared-production'), 2)
        self.assertEqual(lease.acquire('works-1', 600, 0, 'shared-production'), 0)
        self.items['shared-production']['expires_at']['N'] = '999'
        self.assertEqual(lease.acquire('works-2', 600, 0, 'shared-production'), 0)

    def test_workflow_lease_lifetimes_are_accepted_by_the_real_cli(self):
        workflow = Path(__file__).parents[1] / 'workflows' / 'preview.yml'
        durations = re.findall(r'staging-lock\.py acquire[^\n]+--ttl (\d+)', workflow.read_text())
        self.assertTrue(durations, 'No workflow lease commands checked')
        self.assertIn('10800', durations)
        for duration in durations:
            with self.subTest(ttl=duration), patch.object(sys, 'argv', [
                'staging-lock.py', 'acquire', '--owner', 'os-test',
                '--ttl', duration, '--wait', '0',
            ]):
                self.assertEqual(lease.main(), 0)
                self.assertEqual(int(self.items['shared-staging']['expires_at']['N']), 1000 + int(duration))

    def test_cli_rejects_unbounded_lease_before_any_write(self):
        with patch.object(sys, 'argv', [
            'staging-lock.py', 'acquire', '--owner', 'os-test',
            '--ttl', str(lease.MAX_LEASE_TTL_SECONDS + 1), '--wait', '0',
        ]), self.assertRaises(SystemExit) as error:
            lease.main()
        self.assertEqual(error.exception.code, 2)
        self.assertEqual(self.items, {})

    # Resource leases in the same shared-staging row.

    def test_independent_resources_run_in_parallel(self):
        code, os_token = self.take('os-1', ['os-worker', 'os-vercel-preview'], 1800)
        self.assertEqual(code, 0)
        self.assertEqual(self.take('chat-1', ['chat-app-host'], 900)[0], 0)
        self.assertEqual(self.take('connect-1', ['connect-worker'])[0], 0)
        self.assertEqual(self.take('os-2', ['os-worker'])[0], 2)
        self.assertEqual(lease.assert_resources('os-1', ['os-worker', 'os-vercel-preview'], os_token, 120), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER)
        self.assertEqual(list(self.items), ['shared-staging'], 'one row: existing LeadingKeys suffice')
        self.items['shared-staging']['expires_at']['N'] = '9999'
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], os_token, 120), 2, 'umbrella must fence')

    def test_multi_resource_acquire_is_all_or_nothing(self):
        self.take('connect-1', ['connect-worker'])
        self.assertEqual(self.take('joint-1', ['chat-app-host', 'connect-worker']), (2, None))
        self.assertEqual(self.hold('chat-app-host'), lease.FREE)
        self.assertEqual(self.take('chat-1', ['chat-app-host'])[0], 0)

    def test_original_and_resource_leases_exclude_each_other(self):
        self.assertEqual(lease.acquire('cb1-chat', 600, 0), 0)
        self.assertEqual(self.take('os-1', ['os-worker'])[0], 2)
        self.assertEqual(lease.set_mode('retired'), 2)
        self.assertEqual(lease.release('cb1-chat'), 0)
        self.assertEqual(self.take('os-1', ['os-worker'])[0], 0)
        self.assertEqual(lease.acquire('cb1-chat', 600, 0), 2)
        self.assertEqual(lease.assert_owner('cb1-chat'), 2)
        self.assertEqual(lease.release('cb1-chat'), 2)

    def test_clean_release_frees_the_resource_at_once_and_the_last_reopens_original_leases(self):
        _, os_token = self.take('os-1', ['os-worker'], 1800)
        _, chat_token = self.take('chat-1', ['chat-app-host'])
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], os_token), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER)
        self.assertEqual(lease.acquire('works-1', 600, 0), 2)
        code, next_token = self.take('os-2', ['os-worker'])
        self.assertEqual(code, 0)
        lease.release_resources('os-2', ['os-worker'], next_token)
        self.assertEqual(lease.release_resources('chat-1', ['chat-app-host'], chat_token), 0)
        self.assertEqual(self.umbrella_expiry(), 0)
        self.assertEqual(lease.acquire('works-1', 600, 0), 0)
        self.assertEqual(self.take('os-3', ['os-worker'])[0], 2)

    def test_expired_original_lease_blocks_until_release_or_reconcile(self):
        lease.acquire('cb1-chat', 60, 0)
        self.now = 1061
        self.assertEqual(self.take('os-1', ['os-worker'])[0], 2, 'expiry alone frees nothing')
        self.assertEqual(lease.set_mode('retired'), 2)
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1060), 2, 'within the clock-skew grace')
        self.now = 1360
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1060), 2, 'grace boundary')
        self.now = 1361
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1059), 2, 'exact expiry required')
        self.assertEqual(lease.reconcile_legacy('cb1-other', 1060), 2, 'exact owner required')
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1060), 0)
        self.assertNotIn('shared-staging', self.items)
        self.assertEqual(self.take('os-1', ['os-worker'])[0], 0)

    def test_live_original_lease_cannot_be_reconciled_and_old_cli_takeover_is_unchanged(self):
        lease.acquire('cb1-chat', 60, 0)
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1060), 2)
        self.now = 1061
        self.assertEqual(lease.acquire('works-1', 600, 0), 0, 'original callers keep their takeover rule')
        self.assertEqual(lease.reconcile_legacy('cb1-chat', 1060), 2, 'a replaced lease is not reconciled')

    def test_generation_not_owner_label_authorizes(self):
        _, first = self.take('os-1', ['os-worker'])
        self.assertEqual(lease.release_resources('os-2', ['os-worker'], first), 2)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], 'f' * 16), 2)
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], 'f' * 16, 0), 2)
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], first, 600), 2, 'too short for the next operation')
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], first, 120), 0)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], first), 0)
        _, second = self.take('os-1', ['os-worker'])  # a new run reusing the label
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], first, 0), 2, 'stale generation')
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], first), 2, 'stale generation')
        self.assertEqual(self.hold('os-worker')['generation'], second)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], second), 0)
        rev = self.items['shared-staging']['rev']
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], second), 2, 'already released')
        self.assertEqual(self.items['shared-staging']['rev'], rev, 'a repeated release writes nothing')

    def test_no_renewal_and_one_hold_per_owner_label(self):
        self.take('os-1', ['os-worker'])
        self.assertEqual(self.take('os-1', ['os-worker'], 3600), (2, None))
        self.assertEqual(self.take('os-1', ['chat-app-host']), (2, None))
        self.assertEqual(self.hold('os-worker')['expires_at'], 1600)

    def test_expired_hold_stays_fenced_until_reconcile(self):
        _, token = self.take('os-1', ['os-worker'])
        self.now = 1599
        self.assertEqual(lease.reconcile(['os-worker'], token), 2, 'still live: its owner may be mid-operation')
        self.now = 1600
        self.assertEqual(self.take('os-2', ['os-worker'])[0], 2)
        self.assertEqual(lease.acquire('works-1', 600, 0), 2)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], token), 2)
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], token, 0), 2)
        self.assertEqual(lease.reconcile(['os-worker'], 'f' * 16), 2)
        self.assertEqual(self.take('chat-1', ['chat-app-host'])[0], 0, 'other resources are unaffected')
        self.now = 1899
        self.assertEqual(lease.reconcile(['os-worker'], token), 2, 'within the clock-skew grace')
        self.now = 1900
        self.assertEqual(lease.reconcile(['os-worker'], token), 0)
        self.assertEqual(lease.fence('os-worker', token), 2, 'outcome unknown: earlier fences fail')
        self.assertEqual(self.take('os-2', ['os-worker'])[0], 0)

    def test_fence_proves_unlocked_acceptance_saw_one_release(self):
        _, token = self.take('os-1', ['os-worker'])
        self.assertEqual(lease.fence('os-worker', token), 2, 'still held: deploy in progress')
        lease.release_resources('os-1', ['os-worker'], token)
        self.assertEqual(lease.fence('os-worker', token), 0)
        self.take('chat-1', ['chat-app-host'])
        self.assertEqual(lease.fence('os-worker', token), 0, 'other resources do not invalidate it')
        self.assertEqual(lease.fence('connect-worker', token), 2)
        _, other = self.take('os-2', ['os-worker'])
        lease.release_resources('os-2', ['os-worker'], other)
        self.assertEqual(lease.fence('os-worker', token), 2, 'redeployed during acceptance')

    def test_fence_fails_after_an_original_lease(self):
        _, token = self.take('os-1', ['os-worker'])
        lease.release_resources('os-1', ['os-worker'], token)
        lease.acquire('cb1-chat', 600, 0)
        self.assertEqual(lease.fence('os-worker', token), 2, 'an original lease may have changed anything')

    def test_cutover_then_drain_rollback_and_restore(self):
        _, os_token = self.take('os-1', ['os-worker'])
        self.assertEqual(lease.set_mode('retired'), 0)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], os_token), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER)
        self.assertEqual(lease.acquire('cb1-chat', 600, 0), 2, 'retired original leases fail closed')
        _, chat_token = self.take('chat-1', ['chat-app-host'], 900)
        _, connect_token = self.take('connect-1', ['connect-worker'])
        self.assertEqual(lease.set_mode('draining'), 0)
        self.assertEqual(self.take('os-2', ['os-worker'])[0], 2, 'no new acquisitions while draining')
        self.assertEqual(lease.acquire('cb1-chat', 600, 0), 2, 'not before restore')
        self.assertEqual(lease.assert_resources('chat-1', ['chat-app-host'], chat_token, 120), 0)
        self.assertEqual(lease.release_resources('chat-1', ['chat-app-host'], chat_token), 0)
        self.assertEqual(lease.set_mode('shared'), 2, 'connect-worker still held')
        self.now = 1900
        self.assertEqual(lease.set_mode('shared'), 2, 'expired hold is not reconciled')
        self.assertEqual(lease.reconcile(['connect-worker'], connect_token), 0)
        self.assertEqual(lease.set_mode('shared'), 0)
        self.assertEqual(self.umbrella_expiry(), 0)
        self.assertEqual(lease.acquire('cb1-chat', 600, 0), 0)
        self.assertEqual(lease.set_mode('shared'), 2, 'restore only from a drain')
        self.assertEqual(lease.set_mode('draining'), 2, 'nothing to drain under an original lease')

    def test_drain_without_cutover_and_restore_from_free_holds(self):
        self.assertEqual(lease.set_mode('draining'), 2, 'absent row: nothing to drain')
        _, token = self.take('os-1', ['os-worker'])
        self.assertEqual(lease.set_mode('draining'), 0)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], token), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER, 'draining still fences original callers')
        self.assertEqual(lease.set_mode('shared'), 0)
        self.assertEqual(lease.acquire('works-1', 600, 0), 0)

    def test_expired_unreleased_hold_keeps_fencing_original_callers(self):
        self.take('os-1', ['os-worker'])
        _, chat_token = self.take('chat-1', ['chat-app-host'], 1800)
        self.now = 1700
        self.assertEqual(lease.release_resources('chat-1', ['chat-app-host'], chat_token), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER)
        self.assertEqual(lease.acquire('works-1', 600, 0), 2)

    def test_reconcile_refuses_a_cleanly_released_hold(self):
        _, token = self.take('os-1', ['os-worker'])
        lease.release_resources('os-1', ['os-worker'], token)
        self.now = 9000
        self.assertEqual(lease.reconcile(['os-worker'], token), 2)
        self.assertEqual(lease.fence('os-worker', token), 0)

    def test_reconcile_legacy_never_deletes_the_umbrella(self):
        _, token = self.take('os-1', ['os-worker'])
        lease.release_resources('os-1', ['os-worker'], token)
        self.now = 9000
        self.assertEqual(lease.reconcile_legacy(lease.UMBRELLA, 0), 2)
        self.assertEqual(lease.fence('os-worker', token), 0)

    def test_resource_assert_on_an_absent_row_fails_closed(self):
        self.assertEqual(lease.assert_resources('os-1', ['os-worker'], 'a' * 16, 0), 2)

    def test_lost_write_responses_are_confirmed_from_the_row(self):
        self.lose_response = True
        code, token = self.take('os-1', ['os-worker'])
        self.assertEqual((code, self.hold('os-worker')['generation']), (0, token))
        self.lose_response = True
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], token), 0)
        self.assertEqual(self.hold('os-worker'), {**lease.FREE, 'generation': token})
        self.lose_response = True
        self.assertEqual(lease.set_mode('draining'), 0)
        self.lose_response = True
        self.assertEqual(lease.set_mode('shared'), 0)
        self.assertEqual(self.umbrella_expiry(), 0)

    def test_committed_writes_report_success_even_if_an_original_waiter_follows(self):
        _, token = self.take('os-1', ['os-worker'])
        self.after_write = lambda: lease.acquire('works-1', 600, 0)
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], token), 0)
        self.assertEqual(lease.assert_owner('works-1'), 0)
        lease.release('works-1')
        self.take('os-2', ['os-worker'])
        lease.set_mode('draining')
        self.assertEqual(lease.set_mode('shared'), 2, 'restore needs released holds')

    def test_lost_race_on_the_same_resource_leaves_one_holder(self):
        self.before_write = lambda: self.take('chat-2', ['chat-app-host'])
        self.assertEqual(self.take('chat-1', ['chat-app-host']), (2, None))
        self.assertEqual(self.hold('chat-app-host')['owner'], 'chat-2')

    def test_lost_race_on_another_resource_is_retried(self):
        self.before_write = lambda: self.take('chat-1', ['chat-app-host'])
        code, token = self.take('os-1', ['os-worker'])
        self.assertEqual(code, 0)
        self.assertEqual((self.hold('chat-app-host')['owner'], self.hold('os-worker')['generation']), ('chat-1', token))

    def test_release_race_keeps_umbrella_over_new_hold(self):
        _, token = self.take('os-1', ['os-worker'])
        self.before_write = lambda: self.take('chat-1', ['chat-app-host'])
        self.assertEqual(lease.release_resources('os-1', ['os-worker'], token), 0)
        self.assertEqual(self.umbrella_expiry(), lease.FOREVER)
        self.assertEqual(lease.acquire('works-1', 600, 0), 2)

    def test_rollback_race_stops_an_inflight_acquisition(self):
        self.take('chat-1', ['chat-app-host'])
        self.before_write = lambda: lease.set_mode('draining')
        self.assertEqual(self.take('os-1', ['os-worker']), (2, None))
        self.assertEqual(self.hold('os-worker'), lease.FREE)

    def test_original_lease_race_on_a_free_row_wins_cleanly(self):
        self.before_write = lambda: lease.acquire('works-1', 600, 0)
        self.assertEqual(self.take('os-1', ['os-worker']), (2, None))
        self.assertEqual(lease.assert_owner('works-1'), 0)

    def test_cli_rejects_ignored_or_unsafe_flags_before_any_write(self):
        self.assertGreater(len(lease.UMBRELLA), 200, 'no CLI version accepts it as an owner')
        token = 'a' * 16
        for argv in (
            ['acquire', '--resource', 'os-worker', '--owner', 'os-1', '--ttl', str(lease.MAX_RESOURCE_TTL + 1)],
            ['acquire', '--resource', 'os-worker', '--owner', 'os-1', '--wait', str(lease.MAX_RESOURCE_TTL + 1)],
            ['acquire', '--resource', 'os-worker', '--owner', 'os-1', '--scope', 'shared-production'],
            ['acquire', '--resource', 'os-worker', '--owner', 'os-1', '--generation', token],
            ['acquire', '--resource', 'os-worker', '--owner', lease.UMBRELLA],
            ['acquire', '--owner', lease.UMBRELLA],
            ['acquire', '--owner', 'os-1', '--generation', token],
            ['acquire', '--resource', 'ezil-os-worker', '--owner', 'os-1'],
            ['release', '--resource', 'os-worker', '--owner', 'os-1'],
            ['release', '--resource', 'os-worker', '--owner', 'os-1', '--generation', 'not-a-token'],
            ['assert', '--resource', 'os-worker', '--owner', 'os-1'],
            ['fence', '--resource', 'os-worker'],
            ['fence', '--resource', 'os-worker', '--resource', 'chat-app-host', '--generation', token],
            ['reconcile', '--generation', token],
            ['reconcile-legacy', '--owner', 'cb1-chat'],
            ['reconcile-legacy', '--owner', 'cb1-chat', '--expires-at', '1', '--resource', 'os-worker'],
            ['cutover', '--resource', 'os-worker'],
            ['rollback', '--resource', 'os-worker'],
            ['restore', '--resource', 'os-worker'],
            ['status', '--resource', 'os-worker'],
            ['cutover', '--scope', 'shared-production'],
            ['cutover', '--owner', 'os-1'],
        ):
            with self.subTest(argv=argv), self.assertRaises(SystemExit) as error, \
                    redirect_stderr(io.StringIO()), patch.object(sys, 'argv', ['staging-lock.py', *argv]):
                lease.main()
            self.assertEqual(error.exception.code, 2)
        self.assertEqual(self.items, {})

    def test_cli_round_trip_and_status(self):
        def cli(*argv):
            out = io.StringIO()
            with patch.object(sys, 'argv', ['staging-lock.py', *argv]), redirect_stdout(out):
                return lease.main(), out.getvalue()
        code, out = cli('acquire', '--resource', 'chat-app-host', '--resource', 'connect-worker',
                        '--owner', 'chat-1', '--ttl', '600', '--wait', '0')
        token = re.search(r'^generation (\w+)$', out, re.M).group(1)
        self.assertEqual(code, 0)
        report = json.loads(cli('status')[1])
        self.assertEqual((report['owner'], report['mode'], report['holds']['connect-worker']['generation']),
                         (lease.UMBRELLA, 'shared', token))
        self.assertEqual(cli('assert', '--resource', 'chat-app-host', '--owner', 'chat-1', '--generation', token,
                             '--min-remaining', '300')[0], 0)
        self.assertEqual(cli('release', '--resource', 'chat-app-host', '--resource', 'connect-worker',
                             '--owner', 'chat-1', '--generation', token)[0], 0)
        self.assertEqual(cli('fence', '--resource', 'connect-worker', '--generation', token)[0], 0)
        self.assertEqual(cli('release', '--owner', 'os-1', '--ttl', '60', '--wait', '0')[0], 2,
                         'original flags still accepted')


if __name__ == '__main__': unittest.main()
