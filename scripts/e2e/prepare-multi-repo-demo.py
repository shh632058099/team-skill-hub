#!/usr/bin/env python3
"""Prepare the §7.1 lightweight multi-repository C demo workspace.

Layout (spec docs/superpowers/specs/multi-repo.md §7.1):
  <root>/remotes/{manifest,demo-app,demo-bsp,demo-common,demo-vendor}.git  (bare remotes)
  <root>/demo/                    (demo-app root; remote 'local')
  <root>/demo/bsp/                (demo-bsp nested repo; remote 'local')
  <root>/demo/meta-common/        (demo-common nested repo, ignored by parent; remote 'local')
  <root>/demo/vendor/             (demo-vendor nested repo, NOT ignored by parent; remote 'local')

No credentials are written anywhere. Run with:
  python3 scripts/e2e/prepare-multi-repo-demo.py --output-dir <dir> [--run-id <id>]
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path


def run(cmd: list[str], cwd: Path | None = None) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "SkillHub Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "SkillHub Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
    }
    res = subprocess.run(cmd, cwd=str(cwd) if cwd else None, env=env, check=True, text=True, capture_output=True)
    return res.stdout.strip()


def write_file(path: Path, content: str, executable: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    if executable:
        path.chmod(0o755)


def init_bare(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    run(["git", "init", "--bare", str(path)])


def init_and_push_repo(work: Path, bare: Path, branch: str, files: dict[str, tuple[str, bool]]) -> str:
    work.mkdir(parents=True, exist_ok=True)
    run(["git", "init"], cwd=work)
    run(["git", "checkout", "-b", branch], cwd=work)
    run(["git", "remote", "add", "local", str(bare)], cwd=work)
    for rel, (content, executable) in files.items():
        write_file(work / rel, content, executable=executable)
    run(["git", "add", "-A"], cwd=work)
    run(["git", "commit", "-m", f"init {work.name}"], cwd=work)
    run(["git", "push", "-u", "local", branch], cwd=work)
    return run(["git", "rev-parse", "HEAD"], cwd=work)


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare §7.1 lightweight multi-repo C demo workspace")
    parser.add_argument("--output-dir", required=True, help="Target empty directory for fixture")
    parser.add_argument("--branch", default="main", help="Baseline branch name (default: main)")
    parser.add_argument("--run-id", default="RUN-BASELINE-EXPECTED", help="Expected run id written to tests/expected-run-id")
    args = parser.parse_args()

    root = Path(args.output_dir).resolve()
    if root.exists() and any(root.iterdir()):
        raise SystemExit(f"Output directory is not empty: {root}")
    root.mkdir(parents=True, exist_ok=True)

    remotes = root / "remotes"
    demo = root / "demo"
    branch = args.branch

    for name in ("manifest", "demo-app", "demo-bsp", "demo-common", "demo-vendor"):
        init_bare(remotes / f"{name}.git")

    app_files: dict[str, tuple[str, bool]] = {
        ".gitignore": ("/build/\n/meta-common/\n/tests/expected-run-id\n", False),
        "Makefile": (
            "CC := gcc\n"
            "CFLAGS := -Wall -Wextra -Werror\n"
            "SRCS := main.c meta-app/version.c bsp/meta-board/board.c meta-common/common.c\n"
            "TARGET := build/demo\n\n"
            ".PHONY: all clean\n"
            "all: $(TARGET)\n\n"
            "$(TARGET): $(SRCS)\n"
            "\t@mkdir -p build\n"
            "\t$(CC) $(CFLAGS) $(SRCS) -o $(TARGET)\n\n"
            "clean:\n"
            "\trm -rf build\n",
            False,
        ),
        "main.c": (
            '#include <stdio.h>\n'
            'const char *app_version(void);\n'
            'const char *board_version(void);\n'
            'const char *common_state(void);\n\n'
            'int main(void) {\n'
            '    printf("A=%s B=%s C=%s\\n", app_version(), board_version(), common_state());\n'
            '    return 0;\n'
            '}\n',
            False,
        ),
        "meta-app/version.c": (
            'const char *app_version(void) {\n'
            '    return "BASE";\n'
            '}\n',
            False,
        ),
        "tests/check-output.sh": (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            'EXPECTED_ID="$(cat tests/expected-run-id)"\n'
            'EXPECTED="A=${EXPECTED_ID} B=${EXPECTED_ID} C=stable"\n'
            'ACTUAL="$(./build/demo)"\n'
            'echo "EXPECTED=${EXPECTED}"\n'
            'echo "ACTUAL=${ACTUAL}"\n'
            'if [[ "${ACTUAL}" != "${EXPECTED}" ]]; then\n'
            '  echo "OUTPUT_MISMATCH" >&2\n'
            "  exit 1\n"
            "fi\n",
            True,
        ),
    }

    bsp_files: dict[str, tuple[str, bool]] = {
        "meta-board/board.c": (
            'const char *board_version(void) {\n'
            '    return "BASE";\n'
            '}\n',
            False,
        ),
    }

    common_files: dict[str, tuple[str, bool]] = {
        "common.c": (
            'const char *common_state(void) {\n'
            '    return "stable";\n'
            '}\n',
            False,
        ),
    }

    vendor_files: dict[str, tuple[str, bool]] = {
        "README.txt": ("read-only vendor repo (not ignored by parent)\n", False),
    }

    app_sha = init_and_push_repo(demo, remotes / "demo-app.git", branch, app_files)
    bsp_sha = init_and_push_repo(demo / "bsp", remotes / "demo-bsp.git", branch, bsp_files)
    common_sha = init_and_push_repo(demo / "meta-common", remotes / "demo-common.git", branch, common_files)
    vendor_sha = init_and_push_repo(demo / "vendor", remotes / "demo-vendor.git", branch, vendor_files)

    manifest_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<manifest>\n"
        f'  <remote name="local" fetch="{remotes.as_uri()}/" />\n'
        f'  <default remote="local" revision="{branch}" />\n'
        '  <project name="demo-app" path="demo" />\n'
        '  <project name="demo-bsp" path="demo/bsp" />\n'
        '  <project name="demo-common" path="demo/meta-common" />\n'
        '  <project name="demo-vendor" path="demo/vendor" />\n'
        "</manifest>\n"
    )
    manifest_sha = init_and_push_repo(
        root / "manifest-work",
        remotes / "manifest.git",
        branch,
        {"default.xml": (manifest_xml, False)},
    )

    write_file(demo / "tests" / "expected-run-id", f"{args.run_id}\n")

    summary = {
        "workspacePath": str(demo),
        "branch": branch,
        "remoteName": "local",
        "editablePaths": ["meta-app", "bsp/meta-board", "meta-common"],
        "repositories": {
            "demo-app": {"path": ".", "head": app_sha, "remote": str(remotes / "demo-app.git")},
            "demo-bsp": {"path": "bsp", "head": bsp_sha, "remote": str(remotes / "demo-bsp.git")},
            "demo-common": {"path": "meta-common", "head": common_sha, "remote": str(remotes / "demo-common.git")},
            "demo-vendor": {"path": "vendor", "head": vendor_sha, "remote": str(remotes / "demo-vendor.git")},
            "manifest": {"head": manifest_sha, "remote": str(remotes / "manifest.git")},
        },
        "expectedRunId": args.run_id,
    }
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
