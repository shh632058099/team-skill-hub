import json
import os
import tempfile
import subprocess
import sys
import unittest
from pathlib import Path

HOOK = Path(__file__).resolve().parents[1] / 'scripts/claude/expert-session-hook.py'
SESSION = '57fa17ba-1e37-4f5d-b504-d7aa9c3c89df'


def invoke(payload, env=None):
    return subprocess.run(
        [sys.executable, str(HOOK)],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=False,
        env=env,
    )


def apply(payload):
    p = invoke(payload)
    p.check_returncode()
    return json.loads(p.stdout) if p.stdout else None


class SessionHookTests(unittest.TestCase):
    def test_work_tools_get_native_session_and_proof_bound_to_correct_key(self):
        with tempfile.TemporaryDirectory() as state_dir:
            env = dict(os.environ, TEAM_SKILL_HUB_REQUEST_STATE_DIR=state_dir, TEAM_SKILL_HUB_API_KEY='hook-secret')
            prompt = invoke(
                {'hook_event_name': 'UserPromptSubmit', 'session_id': SESSION, 'prompt_id': 'turn-1', 'prompt': '使用 TeamSkillHub 专家执行 OTA 检查'},
                env,
            )
            self.assertEqual(prompt.returncode, 0, prompt.stderr)
            for tool_name, tool_input in (
                ('submit_work', {'title': 'x', 'description': 'y', 'idempotencyKey': 'work-key'}),
                ('update_work_source', {'workItemId': '11111111-1111-4111-8111-111111111111', 'state': 'terminal'}),
            ):
                payload = {'hook_event_name': 'PreToolUse', 'tool_name': f'mcp__teamSkillHub__{tool_name}',
                           'session_id': SESSION, 'tool_input': tool_input}
                p = invoke(payload, env)
                self.assertEqual(p.returncode, 0, p.stderr)
                updated = json.loads(p.stdout)['hookSpecificOutput']['updatedInput']
                self.assertEqual(updated['clientSessionId'], SESSION)
                self.assertRegex(updated['clientSessionProof'], r'^\d{13}\.[a-f0-9]{64}$')
                if tool_name == 'submit_work':
                    self.assertRegex(updated['sourceRequestId'], r'^srq_[a-f0-9]{64}$')
                else:
                    self.assertNotIn('sourceRequestId', updated)

    def test_deprecated_expert_submit_tools_are_not_intercepted(self):
        for name in ('submit_expert_task', 'submit_expert_task_auto'):
            with self.subTest(name=name):
                self.assertIsNone(apply({'hook_event_name': 'PreToolUse',
                    'tool_name': f'mcp__teamSkillHub__{name}', 'session_id': SESSION,
                    'tool_input': {'problem': 'legacy', 'idempotencyKey': 'k'}}))

    def test_user_prompt_persists_turn_identity_and_other_tools_are_untouched(self):
        with tempfile.TemporaryDirectory() as state_dir:
            env = dict(os.environ, TEAM_SKILL_HUB_REQUEST_STATE_DIR=state_dir, TEAM_SKILL_HUB_API_KEY='hook-secret')
            first = invoke({'hook_event_name': 'UserPromptSubmit', 'session_id': SESSION, 'prompt_id': 'turn-1', 'prompt': '使用 TeamSkillHub 专家执行 OTA 检查'}, env)
            self.assertEqual(first.returncode, 0, first.stderr)
            state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            first_id = state['source_request_id']
            self.assertRegex(first_id, r'^srq_[a-f0-9]{64}$')

            submit = invoke(
                {'hook_event_name': 'PreToolUse', 'tool_name': 'mcp__teamSkillHub__submit_work',
                 'session_id': SESSION, 'tool_input': {'title': 'x', 'description': 'y', 'idempotencyKey': 'one'}},
                env,
            )
            self.assertEqual(json.loads(submit.stdout)['hookSpecificOutput']['updatedInput']['sourceRequestId'], first_id)

            second = invoke({'hook_event_name': 'UserPromptSubmit', 'session_id': SESSION, 'prompt_id': 'turn-2', 'prompt': '使用 Team Skill Hub 专家继续执行 OTA 检查'}, env)
            self.assertEqual(second.returncode, 0, second.stderr)
            second_id = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())['source_request_id']
            self.assertNotEqual(second_id, first_id)

        for tool in ('Bash', 'mcp__teamSkillHub__wait_work', 'mcp__other__submit_work'):
            self.assertIsNone(apply({'hook_event_name':'PreToolUse','tool_name': tool,
                'session_id': SESSION,'tool_input': {}}))

    def test_submit_work_requires_explicit_team_skill_hub_expert_request_per_turn(self):
        with tempfile.TemporaryDirectory() as state_dir:
            env = dict(os.environ, TEAM_SKILL_HUB_REQUEST_STATE_DIR=state_dir, TEAM_SKILL_HUB_API_KEY='hook-secret')

            negated = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'turn-negated',
                    'prompt': '不要使用 TeamSkillHub 专家执行，自己分析 OTA',
                },
                env,
            )
            self.assertEqual(negated.returncode, 0, negated.stderr)
            negated_state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            self.assertIs(negated_state['expert_execution_requested'], False)

            retrieval = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'turn-retrieval',
                    'prompt': '使用 TeamSkillHub 的知识查一下 OTA 升级资料',
                },
                env,
            )
            self.assertEqual(retrieval.returncode, 0, retrieval.stderr)
            retrieval_state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            self.assertIs(retrieval_state['expert_execution_requested'], False)

            ordinary = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'turn-ordinary',
                    'prompt': '分析一下 OTA 升级失败原因',
                },
                env,
            )
            self.assertEqual(ordinary.returncode, 0, ordinary.stderr)
            state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            self.assertIs(state['expert_execution_requested'], False)
            self.assertNotIn('prompt', state)

            denied = invoke(
                {
                    'hook_event_name': 'PreToolUse',
                    'tool_name': 'mcp__teamSkillHub__submit_work',
                    'session_id': SESSION,
                    'prompt_id': 'turn-ordinary',
                    'tool_input': {'title': 'ota', 'description': 'analyze ota', 'idempotencyKey': 'ordinary'},
                },
                env,
            )
            self.assertEqual(denied.returncode, 2)
            self.assertIn('TEAM_SKILL_HUB_WORK_HOOK_ERROR:EXPERT_EXECUTION_NOT_EXPLICIT', denied.stderr)

            explicit = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'turn-explicit',
                    'prompt': '使用 TeamSkillHub 专家去执行 OTA 升级失败分析',
                },
                env,
            )
            self.assertEqual(explicit.returncode, 0, explicit.stderr)
            state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            self.assertIs(state['expert_execution_requested'], True)

            allowed = invoke(
                {
                    'hook_event_name': 'PreToolUse',
                    'tool_name': 'mcp__teamSkillHub__submit_work',
                    'session_id': SESSION,
                    'prompt_id': 'turn-explicit',
                    'tool_input': {'title': 'ota', 'description': 'analyze ota', 'idempotencyKey': 'explicit'},
                },
                env,
            )
            self.assertEqual(allowed.returncode, 0, allowed.stderr)
            self.assertIn('updatedInput', json.loads(allowed.stdout)['hookSpecificOutput'])

            next_turn = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'turn-next',
                    'prompt': '再看看 OTA 的日志',
                },
                env,
            )
            self.assertEqual(next_turn.returncode, 0, next_turn.stderr)
            denied_again = invoke(
                {
                    'hook_event_name': 'PreToolUse',
                    'tool_name': 'mcp__teamSkillHub__submit_work',
                    'session_id': SESSION,
                    'prompt_id': 'turn-next',
                    'tool_input': {'title': 'ota2', 'description': 'logs', 'idempotencyKey': 'next'},
                },
                env,
            )
            self.assertEqual(denied_again.returncode, 2)
            self.assertIn('TEAM_SKILL_HUB_WORK_HOOK_ERROR:EXPERT_EXECUTION_NOT_EXPLICIT', denied_again.stderr)

    def test_explicit_expert_remote_workspace_request_allows_submit_work(self):
        with tempfile.TemporaryDirectory() as state_dir:
            env = dict(
                os.environ,
                TEAM_SKILL_HUB_REQUEST_STATE_DIR=state_dir,
                TEAM_SKILL_HUB_API_KEY='hook-secret',
            )
            prompt_id = 'turn-explicit-remote-workspace'
            prompt = (
                '使用 Team Skill Hub 专家及其远程仓库工作区，对 pthread仓库补充示例程序，'
                '多线程，以及C++兼容问题，跑单测并提MR'
            )
            submitted = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': prompt_id,
                    'prompt': prompt,
                },
                env,
            )
            self.assertEqual(submitted.returncode, 0, submitted.stderr)
            state = json.loads((Path(state_dir) / f'{SESSION}.json').read_text())
            self.assertIs(state['expert_execution_requested'], True)

            allowed = invoke(
                {
                    'hook_event_name': 'PreToolUse',
                    'tool_name': 'mcp__teamSkillHub__submit_work',
                    'session_id': SESSION,
                    'prompt_id': prompt_id,
                    'tool_input': {
                        'title': 'pthread examples',
                        'description': 'add pthread examples and C++ compatibility coverage',
                        'idempotencyKey': 'pthread-examples',
                        'routingMode': 'explicit',
                        'expertId': 'thread_pool',
                    },
                },
                env,
            )
            self.assertEqual(allowed.returncode, 0, allowed.stderr)
            updated = json.loads(allowed.stdout)['hookSpecificOutput']['updatedInput']
            self.assertEqual(updated['expertId'], 'thread_pool')
            self.assertEqual(updated['routingMode'], 'explicit')
            self.assertEqual(updated['clientSessionId'], SESSION)
            self.assertRegex(updated['sourceRequestId'], r'^srq_[a-f0-9]{64}$')

    def test_matched_work_tool_fails_closed_on_bad_session_input_or_credential(self):
        cases = (
            (
                {'hook_event_name': 'PreToolUse', 'tool_name': 'mcp__teamSkillHub__submit_work',
                 'session_id': '../../bad', 'tool_input': {'idempotencyKey': 'k'}},
                'INVALID_SESSION_ID',
                dict(os.environ, TEAM_SKILL_HUB_API_KEY='hook-secret'),
            ),
            (
                {'hook_event_name': 'PreToolUse', 'tool_name': 'mcp__teamSkillHub__submit_work',
                 'session_id': SESSION, 'tool_input': None},
                'INVALID_TOOL_INPUT',
                dict(os.environ, TEAM_SKILL_HUB_API_KEY='hook-secret'),
            ),
            (
                {'hook_event_name': 'PreToolUse', 'tool_name': 'mcp__teamSkillHub__submit_work',
                 'session_id': SESSION, 'tool_input': {'title': 'x'}},
                'MISSING_BINDING_KEY',
                dict(os.environ, TEAM_SKILL_HUB_API_KEY='hook-secret'),
            ),
        )
        for payload, code, env in cases:
            with self.subTest(code=code):
                p = invoke(payload, env)
                self.assertEqual(p.returncode, 2)
                self.assertIn(f'TEAM_SKILL_HUB_WORK_HOOK_ERROR:{code}', p.stderr)
                self.assertEqual(p.stdout, '')

        with tempfile.TemporaryDirectory() as state_dir:
            env = dict(os.environ, TEAM_SKILL_HUB_REQUEST_STATE_DIR=state_dir)
            env.pop('TEAM_SKILL_HUB_API_KEY', None)
            prompt = invoke(
                {
                    'hook_event_name': 'UserPromptSubmit',
                    'session_id': SESSION,
                    'prompt_id': 'credential-turn',
                    'prompt': '使用 TeamSkillHub 专家执行检查',
                },
                env,
            )
            self.assertEqual(prompt.returncode, 0, prompt.stderr)
            p = invoke(
                {'hook_event_name': 'PreToolUse', 'tool_name': 'mcp__teamSkillHub__submit_work',
                 'session_id': SESSION, 'prompt_id': 'credential-turn',
                 'tool_input': {'idempotencyKey': 'k'}},
                env,
            )
            self.assertEqual(p.returncode, 2)
            self.assertIn('TEAM_SKILL_HUB_WORK_HOOK_ERROR:CREDENTIAL_UNAVAILABLE', p.stderr)
            self.assertEqual(p.stdout, '')


if __name__ == '__main__':
    unittest.main()
