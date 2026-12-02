#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

HUB_URL=""
SERVER_NAME="teamSkillHub"
API_KEY_ENV="TEAM_SKILL_HUB_API_KEY"
SKIP_MCP="false"
AUTO_KNOWLEDGE="true"
UPGRADE="false"
SERVER_NAME_EXPLICIT="false"
API_KEY_ENV_EXPLICIT="false"
AUTO_KNOWLEDGE_EXPLICIT="false"
HOOK_RUNTIME_VERSION=""
HOOK_SCHEMA_VERSION=""

CLAUDE_BEGIN="<!-- BEGIN TEAM-SKILL-HUB -->"
CLAUDE_END="<!-- END TEAM-SKILL-HUB -->"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) HUB_URL="${2:-}"; shift 2 ;;
    --server-name) SERVER_NAME="${2:-}"; SERVER_NAME_EXPLICIT="true"; shift 2 ;;
    --api-key-env) API_KEY_ENV="${2:-}"; API_KEY_ENV_EXPLICIT="true"; shift 2 ;;
    --skip-mcp) SKIP_MCP="true"; shift ;;
    --auto-knowledge) AUTO_KNOWLEDGE="true"; AUTO_KNOWLEDGE_EXPLICIT="true"; shift ;;
    --no-auto-knowledge) AUTO_KNOWLEDGE="false"; AUTO_KNOWLEDGE_EXPLICIT="true"; shift ;;
    --upgrade) UPGRADE="true"; shift ;;
    -h|--help)
      echo "Usage: setup-claude-code.sh --url <hub-mcp-url> [--server-name <name>] [--api-key-env <name>] [--skip-mcp] [--auto-knowledge|--no-auto-knowledge] [--upgrade]"
      exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
SETTINGS_FILE="$CLAUDE_DIR/settings.json"
CLAUDE_MD="$CLAUDE_DIR/CLAUDE.md"
HOOKS_DIR="$CLAUDE_DIR/hooks"
HOOK_CONF="$HOOKS_DIR/team-skill-hub.conf"
STOP_GATE="$HOOKS_DIR/team-skill-hub-claude-stop.sh"
SESSION_GATE="$HOOKS_DIR/team-skill-hub-expert-session.py"

if [[ "$UPGRADE" == "true" && -f "$HOOK_CONF" ]]; then
  existing_event_url="$(awk -F= '$1=="event_url"{print substr($0,index($0,"=")+1);exit}' "$HOOK_CONF")"
  existing_mcp_url="$(awk -F= '$1=="mcp_url"{print substr($0,index($0,"=")+1);exit}' "$HOOK_CONF")"
  existing_server_name="$(awk -F= '$1=="server_name"{print substr($0,index($0,"=")+1);exit}' "$HOOK_CONF")"
  existing_api_key_env="$(awk -F= '$1=="api_key_env"{print substr($0,index($0,"=")+1);exit}' "$HOOK_CONF")"
  existing_auto_knowledge="$(awk -F= '$1=="capture_stop_message"{print substr($0,index($0,"=")+1);exit}' "$HOOK_CONF")"
  if [[ -z "$HUB_URL" ]]; then
    if [[ -n "$existing_mcp_url" ]]; then HUB_URL="$existing_mcp_url";
    elif [[ -n "$existing_event_url" ]]; then HUB_URL="${existing_event_url%/client-events/claude-code}/mcp";
    fi
  fi
  if [[ "$SERVER_NAME_EXPLICIT" != "true" && -n "$existing_server_name" ]]; then SERVER_NAME="$existing_server_name"; fi
  if [[ "$API_KEY_ENV_EXPLICIT" != "true" && -n "$existing_api_key_env" ]]; then API_KEY_ENV="$existing_api_key_env"; fi
  if [[ "$AUTO_KNOWLEDGE_EXPLICIT" != "true" && -n "$existing_auto_knowledge" ]]; then AUTO_KNOWLEDGE="$existing_auto_knowledge"; fi
fi

if [[ -z "$HUB_URL" ]]; then read -r -p "Team Skill Hub MCP URL: " HUB_URL; fi
[[ "$HUB_URL" =~ ^https?:// ]] || { echo "URL must start with http:// or https://" >&2; exit 2; }
[[ "$SERVER_NAME" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Invalid server name" >&2; exit 2; }
[[ "$API_KEY_ENV" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "Invalid API key env name" >&2; exit 2; }
api_key_value="${!API_KEY_ENV-}"
if [[ -n "$api_key_value" && "$api_key_value" =~ [[:cntrl:]] ]]; then
  echo "API key environment variable $API_KEY_ENV contains control characters that are invalid in an HTTP header" >&2
  exit 2
fi

MCP_URL="${HUB_URL%/}"
if [[ "$MCP_URL" != */mcp ]]; then MCP_URL="${MCP_URL%/}/mcp"; fi
BASE_URL="${MCP_URL%/mcp}"
EVENT_URL="${BASE_URL}/client-events/claude-code"
CLIENT_ROOT="${TEAM_SKILL_HUB_CLIENT_ROOT:-$HOME/.team-skill-hub}"
BOOTSTRAP_PATH="$SCRIPT_DIR/bootstrap-client-integration.sh"
BOOTSTRAP_TEMP=""
if [[ ! -f "$BOOTSTRAP_PATH" ]]; then
  command -v node >/dev/null 2>&1 || { echo "node is required to download Team Skill Hub bootstrap" >&2; exit 2; }
  BOOTSTRAP_TEMP="$(mktemp)"
  BOOTSTRAP_URL="${BASE_URL}/client-integration/bootstrap-client-integration.sh"
  node - "$BOOTSTRAP_URL" "$BOOTSTRAP_TEMP" <<'NODE'
const fs=require('fs');
const [url,out]=process.argv.slice(2);
fetch(url).then(async r=>{if(!r.ok)throw new Error(`HTTP ${r.status}`);fs.writeFileSync(out,Buffer.from(await r.arrayBuffer()))}).catch(e=>{console.error(`Failed to download Team Skill Hub bootstrap from ${url}: ${e.message}`);process.exit(1)});
NODE
  BOOTSTRAP_PATH="$BOOTSTRAP_TEMP"
fi
cleanup_bootstrap(){ if [[ -n "$BOOTSTRAP_TEMP" ]]; then rm -f "$BOOTSTRAP_TEMP"; fi; return 0; }
trap cleanup_bootstrap EXIT
bash "$BOOTSTRAP_PATH" --client claude --config-home "$CLAUDE_DIR" --hub-base-url "$BASE_URL" --server-name "$SERVER_NAME" --api-key-env "$API_KEY_ENV"
CLIENT_LAUNCHER="$CLIENT_ROOT/bin/team-skill-hub-client"
CLIENT_RELEASE_FILE="$CLIENT_ROOT/releases/v$(tr -d '\r\n' < "$CLIENT_ROOT/current")/release.json"
CLIENT_RELEASE_DIR="$(dirname "$CLIENT_RELEASE_FILE")"
if command -v python3 >/dev/null 2>&1; then
  HOOK_RUNTIME_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1],encoding="utf-8"))["hookRuntimeVersion"])' "$CLIENT_RELEASE_FILE")"
  HOOK_SCHEMA_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1],encoding="utf-8"))["hookSchemaVersion"])' "$CLIENT_RELEASE_FILE")"
elif command -v node >/dev/null 2>&1; then
  HOOK_RUNTIME_VERSION="$(node -e 'const x=require(process.argv[1]);process.stdout.write(String(x.hookRuntimeVersion))' "$CLIENT_RELEASE_FILE")"
  HOOK_SCHEMA_VERSION="$(node -e 'const x=require(process.argv[1]);process.stdout.write(String(x.hookSchemaVersion))' "$CLIENT_RELEASE_FILE")"
else
  echo "python3 or node is required to read client integration release metadata" >&2; exit 2
fi

if [[ "$SERVER_NAME" == "teamSkillHub" ]]; then
  command -v python3 >/dev/null 2>&1 || { echo "python3 required for Claude expert session hook" >&2; exit 2; }
fi
mkdir -p "$CLAUDE_DIR" "$HOOKS_DIR"
touch "$SETTINGS_FILE" "$CLAUDE_MD"
export SETTINGS_FILE EVENT_URL API_KEY_ENV SERVER_NAME SKIP_MCP CLIENT_LAUNCHER HOOKS_DIR

if command -v python3 >/dev/null 2>&1; then
  python3 <<'PY'
import json, os
path=os.environ["SETTINGS_FILE"]; url=os.environ["EVENT_URL"]; key=os.environ["API_KEY_ENV"]
server=os.environ["SERVER_NAME"]; skip_mcp=os.environ["SKIP_MCP"] == "true"
try:
    with open(path,"r",encoding="utf-8") as f:
        content=f.read().strip()
    root=json.loads(content) if content else {}
except json.JSONDecodeError:
    raise SystemExit("Existing Claude settings.json is invalid JSON; leaving it unchanged.")
hooks=root.setdefault("hooks",{})
if not skip_mcp:
    permissions=root.setdefault("permissions",{})
    allow=list(permissions.get("allow",[]) or [])
    mcp_allow="mcp__"+server+"__*"
    if mcp_allow not in allow:
        allow.append(mcp_allow)
    permissions["allow"]=allow
http_handler={"type":"http","url":url,"timeout":2,"headers":{"Authorization":"Bearer ${"+key+"}"},"allowedEnvVars":[key]}
for event in ["SessionStart","UserPromptSubmit","PostToolUse","SessionEnd"]:
    kept=[]
    for group in hooks.get(event,[]) or []:
        handlers=[h for h in (group.get("hooks",[]) or []) if not (h.get("type")=="http" and "/client-events/claude-code" in str(h.get("url","")))]
        if handlers:
            copy=dict(group); copy["hooks"]=handlers; kept.append(copy)
    kept.append({"hooks":[http_handler]}); hooks[event]=kept
kept=[]
for group in hooks.get("Stop",[]) or []:
    handlers=[h for h in (group.get("hooks",[]) or []) if "team-skill-hub-claude-stop" not in str(h.get("command",""))]
    if handlers:
        copy=dict(group); copy["hooks"]=handlers; kept.append(copy)
kept.append({"hooks":[{"type":"command","command":'bash "$HOME/.claude/hooks/team-skill-hub-claude-stop.sh"',"timeout":4}]})
hooks["Stop"]=kept
if os.environ["SERVER_NAME"] == "teamSkillHub":
    # Preserve all unrelated PreToolUse handlers, replace only our managed hook.
    matcher=r"^mcp__teamSkillHub__(submit_work|update_work_source)$"
    kept=[]
    for group in hooks.get("PreToolUse",[]) or []:
        handlers=[h for h in (group.get("hooks",[]) or []) if "expert-session-hook" not in str(h.get("command","")) and "team-skill-hub-expert-session" not in str(h.get("command",""))]
        if handlers:
            copy=dict(group);copy["hooks"]=handlers;kept.append(copy)
    command='python3 "'+os.path.join(os.environ["HOOKS_DIR"],"team-skill-hub-expert-session.py")+'"'
    kept.append({"matcher":matcher,"hooks":[{"type":"command","command":command,"timeout":5}]})
    hooks["PreToolUse"]=kept
    prompt_kept=[]
    for group in hooks.get("UserPromptSubmit",[]) or []:
        handlers=[h for h in (group.get("hooks",[]) or []) if "team-skill-hub-expert-session.py" not in str(h.get("command",""))]
        if handlers:
            copy=dict(group); copy["hooks"]=handlers; prompt_kept.append(copy)
    prompt_kept.append({"hooks":[{"type":"command","command":command,"timeout":2}]})
    hooks["UserPromptSubmit"]=prompt_kept
client=os.environ["CLIENT_LAUNCHER"].replace("\\","/")
kept=[]
for group in hooks.get("SessionStart",[]) or []:
    handlers=[h for h in (group.get("hooks",[]) or []) if "team-skill-hub-client" not in str(h.get("command",""))]
    if handlers:
        copy=dict(group);copy["hooks"]=handlers;kept.append(copy)
kept.append({"hooks":[{"type":"command","command":f'"{client}" session-start --client claude',"timeout":2}]})
kept.append({"hooks":[{"type":"command","command":f'"{client}" session-start-display --client claude',"timeout":2}]})
hooks["SessionStart"]=kept
with open(path,"w",encoding="utf-8") as f:
    json.dump(root,f,ensure_ascii=False,indent=2); f.write("\n")
PY
elif command -v node >/dev/null 2>&1; then
  node <<'NODE'
const fs=require("fs"),path=process.env.SETTINGS_FILE,url=process.env.EVENT_URL,key=process.env.API_KEY_ENV,server=process.env.SERVER_NAME,skipMcp=process.env.SKIP_MCP==="true";
let root={};if(fs.existsSync(path)&&fs.readFileSync(path,"utf8").trim()){try{root=JSON.parse(fs.readFileSync(path,"utf8"))}catch{console.error("Existing Claude settings.json is invalid JSON; leaving it unchanged.");process.exit(2)}}
root.hooks ||= {};
if(!skipMcp){root.permissions ||= {};const allow=Array.isArray(root.permissions.allow)?root.permissions.allow:[];const rule=`mcp__${server}__*`;if(!allow.includes(rule))allow.push(rule);root.permissions.allow=allow;}
const httpHandler={type:"http",url,timeout:2,headers:{Authorization:"Bearer ${"+key+"}"},allowedEnvVars:[key]};
for(const event of ["SessionStart","UserPromptSubmit","PostToolUse","SessionEnd"]){const kept=[];for(const group of (root.hooks[event]||[])){const hs=(group.hooks||[]).filter(h=>!(h.type==="http"&&String(h.url||"").includes("/client-events/claude-code")));if(hs.length)kept.push({...group,hooks:hs})}kept.push({hooks:[httpHandler]});root.hooks[event]=kept}
const kept=[];for(const group of (root.hooks.Stop||[])){const hs=(group.hooks||[]).filter(h=>!String(h.command||"").includes("team-skill-hub-claude-stop"));if(hs.length)kept.push({...group,hooks:hs})}kept.push({hooks:[{type:"command",command:'bash "$HOME/.claude/hooks/team-skill-hub-claude-stop.sh"',timeout:4}]});root.hooks.Stop=kept;
if(server==="teamSkillHub"){
 const groups=[];for(const group of (root.hooks.PreToolUse||[])){const hs=(group.hooks||[]).filter(h=>!String(h.command||"").includes("expert-session-hook")&&!String(h.command||"").includes("team-skill-hub-expert-session"));if(hs.length)groups.push({...group,hooks:hs})}
 groups.push({matcher:"^mcp__teamSkillHub__(submit_work|update_work_source)$",hooks:[{type:"command",command:`python3 "${process.env.HOOKS_DIR.replaceAll("\\","/")}/team-skill-hub-expert-session.py"`,timeout:5}]});root.hooks.PreToolUse=groups;
 const sessionCommand=groups[groups.length-1].hooks[0].command;
 const prompt=[];for(const group of (root.hooks.UserPromptSubmit||[])){const hs=(group.hooks||[]).filter(h=>!String(h.command||"").includes("expert-session-hook")&&!String(h.command||"").includes("team-skill-hub-expert-session"));if(hs.length)prompt.push({...group,hooks:hs})}
 prompt.push({hooks:[{type:"command",command:sessionCommand,timeout:2}]});root.hooks.UserPromptSubmit=prompt;
}
const client=process.env.CLIENT_LAUNCHER.replaceAll("\\","/");const sk=[];for(const group of (root.hooks.SessionStart||[])){const hs=(group.hooks||[]).filter(h=>!String(h.command||"").includes("team-skill-hub-client"));if(hs.length)sk.push({...group,hooks:hs})}sk.push({hooks:[{type:"command",command:`"${client}" session-start --client claude`,timeout:2}]});sk.push({hooks:[{type:"command",command:`"${client}" session-start-display --client claude`,timeout:2}]});root.hooks.SessionStart=sk;
fs.writeFileSync(path,JSON.stringify(root,null,2)+"\n","utf8");
NODE
else
  echo "python3 or node is required to merge Claude settings.json" >&2
  exit 2
fi

cp "$CLIENT_RELEASE_DIR/scripts/team-skill-hub-claude-stop.sh" "$STOP_GATE"
if [[ "$SERVER_NAME" == "teamSkillHub" ]]; then
  command -v python3 >/dev/null 2>&1 || { echo "python3 required for Claude expert session hook" >&2; exit 2; }
  cp "$CLIENT_RELEASE_DIR/scripts/claude/expert-session-hook.py" "$SESSION_GATE"
  chmod 700 "$SESSION_GATE"
fi
chmod +x "$STOP_GATE"

printf 'event_url=%s\nmcp_url=%s\nserver_name=%s\napi_key_env=%s\ncapture_stop_message=%s\nruntime_version=%s\nhook_schema_version=%s\n' \
  "$EVENT_URL" "$MCP_URL" "$SERVER_NAME" "$API_KEY_ENV" "$AUTO_KNOWLEDGE" "$HOOK_RUNTIME_VERSION" "$HOOK_SCHEMA_VERSION" > "$HOOK_CONF"

replace_block() {
  local file="$1" begin="$2" end="$3" block="$4" tmp
  tmp="$(mktemp)"
  awk -v b="$begin" -v e="$end" '$0==b{skip=1;next} skip&&$0==e{skip=0;next} !skip{print}' "$file" > "$tmp"
  while [[ -s "$tmp" ]] && [[ -z "$(tail -n 1 "$tmp")" ]]; do sed -i '$d' "$tmp"; done
  [[ -s "$tmp" ]] && printf '\n\n' >> "$tmp"
  cat "$block" >> "$tmp"
  printf '\n' >> "$tmp"
  mv "$tmp" "$file"
}

claude_block="$(mktemp)"
cat > "$claude_block" <<EOF
$CLAUDE_BEGIN
## Team Skill Hub

Use the \`$SERVER_NAME\` MCP server proactively for team-specific engineering retrieval and context. Proactive retrieval does not authorize Expert Platform execution.

For team-specific engineering tasks and questions, including short questions containing project or technology keywords:
1. Before implementing, reviewing, diagnosing, or answering, call \`discover\` with the user's original request or its important terms; do not wait for the user to explicitly request Team Skill Hub, name a Skill, or ask for Knowledge.
2. Treat \`discover\` as the default routing entry point. Let Skills, Knowledge, Prompts, Agents, and Tools compete by relevance instead of pre-classifying every request on the client. Normal discovery/search automatically covers all repositories visible to the current API Token / Principal; do not pre-list, infer, guess, or pass repository IDs.
3. If the user explicitly asks to limit retrieval to a particular Team Skill Hub repository, use \`discover_scoped\`. Call \`list_skill_repositories\` only when the user explicitly asks about repositories or when you need to resolve the repository ID for that explicit scoped request. Never derive scoped search from cwd, Git remote, project name, or task context.
4. If \`discover\` returns a clearly relevant Skill, call \`get_skill\` before executing the task. If it returns clearly relevant Knowledge, call \`get_knowledge\` before answering or changing code. Load Prompts, Agents, or Tools only when they are actually relevant.
5. Use \`resolve_skill\`, \`search_skills\`, \`search_knowledge\`, or other asset-specific search tools only when \`discover\` is ambiguous, insufficient, or a more precise follow-up search is needed. Do not run Skill and Knowledge searches in parallel by default.
6. Load only the selected assets; do not load every candidate. If no relevant Team Skill Hub asset is found, continue normally and do not invent team-specific guidance.
7. Respect repository visibility, role filtering, and client compatibility.
8. If a retrieved Team Skill Hub asset is clearly outdated or incorrect, use \`submit_feedback\` with a concise evidence-based reason.
9. When work uncovers durable, verified team-specific knowledge that is missing from the Hub, call \`get_knowledge_submission_spec\` immediately before submission, follow the returned current rules/template, then call \`submit_knowledge_candidate\` with the returned \`spec_version\`. Do not submit raw notes/transcripts, secrets, credentials, customer-sensitive data, or speculative conclusions.
10. When creating or submitting any Skill, including a Skill that contains only one \`SKILL.md\`, use \`submit_skill_bundle\`. Use \`import_type=skill\` for one Skill root and \`import_type=collection\` only for an explicit multi-Skill namespace snapshot. Never substitute \`submit_knowledge_candidate\` for a Skill. If \`submit_skill_bundle\` is not currently loaded in Claude Code, use ToolSearch to load that MCP tool before submitting.

11. Call \`submit_work\` only when the current user turn explicitly asks to use Team Skill Hub / TeamSkillHub or a Team Skill Hub expert to execute or delegate the work. OTA, Yocto, repository names, project names, and other domain keywords alone must not trigger \`submit_work\`. For delegated Expert Platform execution that is explicitly requested, submit all new work with \`submit_work\`. Choose the Workflow by the user's primary requested outcome. Omit \`workflowId\` only for read-only investigation/search/statistics/code-inspection work; the Hub defaults omission to \`investigation\`. For any repository modification, explicitly set a code-change Workflow. If intent is ambiguous or a custom Workflow may fit better, call \`list_workflows\` before \`submit_work\`. Incidental build/test failures and secondary activities do not change the selected Workflow. After \`submit_work\` succeeds, must not return to the user yet; execute the returned \`followUp\` exactly. If \`followUp.tool=wait_work\`, call \`wait_work\` with \`followUp.arguments\` and continue using each returned \`followUp\`; active submissions start activity tracking with \`afterActivityEventId=0\`. If \`followUp.tool=get_work\` because the Work is terminal or \`humanActionRequired=true\`, call \`get_work\` once before replying. \`wait_work\` defaults to a 30-second long poll and advances with \`nextEventId\` + \`nextActivityEventId\` when activity tracking is enabled. \`submit_expert_task\` and \`submit_expert_task_auto\` are deprecated compatibility tools for older integrations and must not be used for new requests.
12. Do not call repository sync, rollback, or administrative operations unless the user explicitly requests that operational action.
13. When SessionStart reports a Team Skill Hub client integration update, never upgrade silently. Only when the user explicitly asks to upgrade Team Skill Hub, run \`"$CLIENT_LAUNCHER" upgrade\`; after a required update, restart Claude Code before relying on new integration behavior.

Typical triggers include OTA, Yocto, embedded Linux, firmware, CI/CD, testing, CVE management, release engineering, platform tooling, and project-specific design/API questions.

$CLAUDE_END
EOF
replace_block "$CLAUDE_MD" "$CLAUDE_BEGIN" "$CLAUDE_END" "$claude_block"
rm -f "$claude_block"

if [[ "$SKIP_MCP" != "true" ]]; then
  if ! command -v claude >/dev/null 2>&1; then
    echo "Warning: claude CLI not found; Hooks installed, MCP registration skipped." >&2
  else
    claude mcp remove "$SERVER_NAME" --scope user >/dev/null 2>&1 || true
    claude mcp add --transport http "$SERVER_NAME" "$MCP_URL" --header "Authorization: Bearer \${$API_KEY_ENV}" --scope user
  fi
fi

echo "Configured Claude Code hooks: $SETTINGS_FILE"
echo "Hook endpoint: $EVENT_URL"
echo "Configured global CLAUDE.md block: $CLAUDE_MD"
echo "Install state: $HOOK_CONF"
echo "Auto Knowledge capture: $AUTO_KNOWLEDGE"
if [[ "$SKIP_MCP" != "true" ]] && command -v claude >/dev/null 2>&1; then
  echo "MCP URL: $MCP_URL"
fi
echo "API key environment variable: $API_KEY_ENV"
echo "Set before starting Claude Code: export $API_KEY_ENV='<your-api-key>'"
echo "Verify with: claude mcp get $SERVER_NAME"
