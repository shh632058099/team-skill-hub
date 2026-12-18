import { stableDigest } from "./work-dag.js";
import type { UnresolvedWorkRequirement, WorkRequirement } from "./work-dag-requirements.js";

export interface ResolvedWorkIntent {
  resolverIdentity: string;
  resolverVersion: string;
  originalRequest: string;
  originalRequestDigest: string;
  requirements: WorkRequirement[];
  unresolved: UnresolvedWorkRequirement[];
}

const HARD_MARKER = /\b(?:must|required|shall|even\s+if|regardless\s+of)\b|必须|务必|即使|无论/i;
const EXECUTION_MARKER = /\b(?:run|execute|verify|validate|test|build|compile)\b|运行|执行|验证|测试|构建|编译/i;
const EVIDENCE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["ctest", /\bctest\b/i],
  ["unit_test", /\bunit[\s_-]*tests?\b|单元测试/i],
  ["integration_test", /\bintegration[\s_-]*tests?\b|集成测试/i],
  ["build", /\b(?:build|compile)\b|构建|编译/i],
];

interface DeliveryIntent {
  publication: boolean;
  changeRequest: boolean;
  condition: "on_change" | "always";
}

const PUBLICATION_TERM = /\b(?:work\s+branch|working\s+branch|branch)\b|工作分支/i;
const CHANGE_REQUEST_TERM = /\b(?:MR|PR|merge\s+request|pull\s+request)\b|合并请求|拉取请求/i;
const DELIVERY_ACTION =
  /\b(?:create|open|submit|raise|publish|push|send)\b|(?:创建|提交|发起|发布|推送|提)(?=\s*(?:MR|PR|merge\s+request|pull\s+request|合并请求|拉取请求))/i;
const DELIVERY_DISCUSSION =
  /\b(?:whether|if)\b.{0,40}\b(?:warranted|needed|necessary|appropriate)\b|是否.{0,30}(?:需要|必要|应该|合适)/i;
const DELIVERY_NEGATION =
  /\b(?:do\s+not|don't|must\s+not|shall\s+not|never|without)\b.{0,40}\b(?:create|open|submit|raise|publish|push)\b|(?:不要|不得|禁止|无需|不需要).{0,30}(?:创建|提交|发起|发布|推送|提)/i;
const CHANGE_UNCONDITIONAL =
  /\balways\b|\bregardless\s+of\b|\beven\s+if\b.{0,50}\b(?:no|without)\b.{0,20}\b(?:code\s+)?changes?\b|无论.{0,30}(?:是否)?(?:有)?(?:代码)?(?:修改|改动)|即使.{0,30}(?:没有|无)(?:代码)?(?:修改|改动)/i;
const EVIDENCE_ON_CHANGE =
  /\b(?:if|when)\b.{0,40}\b(?:(?:code|source)\s+)?(?:changes?|modified|updated)\b|\bafter\b.{0,30}\b(?:code\s+)?changes?\b|(?:若|如果|如|当).{0,24}(?:代码)?(?:修改|改动|变更)|(?:代码)?(?:修改|改动|变更)后/i;
const REQUIRED_MUTATION =
  /\b(?:must|shall)\b.{0,80}\b(?:(?:make|apply|perform|produce|create)\b.{0,40}\b(?:code|source|file|files|change|changes)\b|(?:modify|edit|update)\b.{0,40}\b(?:code|source|file|files)\b)|(?:必须|务必).{0,80}(?:(?:实际)?(?:产生|进行|完成|做|作出|实施).{0,40}(?:文件|代码)?(?:修改|改动|变更)|(?:修改|改动|变更|编辑|更新)(?:文件|代码)?)/i;
const FUNCTIONAL_BEHAVIOR_MARKER =
  /\b(?:accept|support|handle|allow|preserve|return|calculate|compute|process|parse|serialize|store|load|expose|maintain|match|contain|include|exclude|reject|emit)\b|支持|接收|处理|返回|允许|保留|解析|序列化|存储|加载|计算/i;
const FUNCTIONAL_INTERFACE_MARKER =
  /\b(?:api|updates?|functions?|methods?|interfaces?|parameters?|arguments?|inputs?|outputs?|buffers?|chunks?|calls?|requests?|responses?|protocols?|algorithms?)\b|接口|函数|方法|参数|输入|输出|缓冲区|分块|调用|请求|响应|协议|算法/i;
const WORKFLOW_GATE_MARKER =
  /\b(?:approval|approve|review|publish|publication|release|merge[ -]request|pull[ -]request|branch|commit|push|deploy(?:ment)?|build|compile|test(?:ing)?|verification|validate|validation|evidence|gate|sign[ -]?off|human|manual)\b|审批|批准|审核|发布|合并|分支|提交|推送|部署|构建|编译|测试|验证|证据|门禁|人工/i;
const ORCHESTRATION_OWNERSHIP_DIRECTIVE =
  /(?:Team\s*Skill\s*Hub|TeamSkillHub).{0,40}\bDAG\b.{0,40}(?:execute|run|own|handle|执行|处理|完成)|(?:由|通过|via|through|owned\s+by).{0,30}(?:Team\s*Skill\s*Hub|TeamSkillHub).{0,30}\bDAG\b/i;

function resolveDeliveryIntent(clause: string): DeliveryIntent | null {
  const hasPublicationTerm = PUBLICATION_TERM.test(clause);
  const hasChangeRequestTerm = CHANGE_REQUEST_TERM.test(clause);
  if (!hasPublicationTerm && !hasChangeRequestTerm) return null;
  if (DELIVERY_DISCUSSION.test(clause) || DELIVERY_NEGATION.test(clause)) return null;
  if (!DELIVERY_ACTION.test(clause)) return null;

  const changeRequest = hasChangeRequestTerm;
  return {
    publication: hasPublicationTerm || changeRequest,
    changeRequest,
    condition: CHANGE_UNCONDITIONAL.test(clause) ? "always" : "on_change",
  };
}

function deliveryIntentRequirements(intent: DeliveryIntent): WorkRequirement[] {
  const condition =
    intent.condition === "always"
      ? ({ kind: "always" } as const)
      : ({ kind: "fact", key: "workspace.changed", equals: true } as const);
  const requirements: WorkRequirement[] = [];
  if (intent.publication) {
    requirements.push({
      id: "user:intent:publication",
      source: "user",
      strength: "required",
      condition,
      satisfaction: { kind: "fact", key: "publication.succeeded", equals: true },
    });
  }
  if (intent.changeRequest) {
    requirements.push({
      id: "user:intent:change_request",
      source: "user",
      strength: "required",
      condition,
      satisfaction: { kind: "fact", key: "change_request.created", equals: true },
    });
  }
  return requirements;
}

const EVIDENCE_TERM_PATTERNS: Readonly<Record<string, string>> = {
  ctest: "ctest",
  unit_test: "unit[\\s_-]*tests?|单元测试",
  integration_test: "integration[\\s_-]*tests?|集成测试",
  build: "build|compile|构建|编译",
};

function evidenceIsNegated(clause: string, evidenceType: string): boolean {
  const term = EVIDENCE_TERM_PATTERNS[evidenceType];
  if (!term) return false;
  return [
    new RegExp(
      "\\b(?:must\\s+not|shall\\s+not|do\\s+not|don't|never|mustn't|should\\s+not)\\b.{0,30}(?:" + term + ")",
      "i",
    ),
    new RegExp(
      "\\b(?:no|without|skip|omit|avoid)\\s+(?:(?:run|running|execute|executing|test|testing)\\s+)?(?:" +
        term +
        ")(?:\\b|$)",
      "i",
    ),
    new RegExp("(?:" + term + ").{0,25}\\bnot\\s+(?:required|necessary)\\b", "i"),
    new RegExp("(?:不得|禁止|不要|不应|无需|不需要|不能).{0,20}(?:" + term + ")", "i"),
  ].some((pattern) => pattern.test(clause));
}
function clauses(text: string): string[] {
  return text
    .split(/[.!?。！？;；\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function resolveWorkIntentDeterministically(originalRequest: string): ResolvedWorkIntent {
  const request = originalRequest.trim();
  const requirements: WorkRequirement[] = [];
  const unresolved: UnresolvedWorkRequirement[] = [];
  const seenEvidence = new Set<string>();
  const seenFacts = new Set<string>();
  const seenUnresolved = new Set<string>();
  const addUnresolved = (clause: string, reason: string) => {
    const id = "user:unresolved:" + stableDigest(clause).slice(0, 16);
    if (seenUnresolved.has(id)) return;
    seenUnresolved.add(id);
    unresolved.push({
      id,
      source: "user",
      strength: "required",
      text: clause,
      reason,
    });
  };

  for (const clause of clauses(request)) {
    const deliveryIntent = resolveDeliveryIntent(clause);
    if (deliveryIntent) {
      for (const requirement of deliveryIntentRequirements(deliveryIntent)) {
        if (requirement.satisfaction.kind !== "fact") continue;
        if (seenFacts.has(requirement.satisfaction.key)) continue;
        seenFacts.add(requirement.satisfaction.key);
        requirements.push(requirement);
      }
      continue;
    }

    const evidenceMatches = EVIDENCE_PATTERNS.filter(([, pattern]) => pattern.test(clause)).map(([type]) => type);
    if (ORCHESTRATION_OWNERSHIP_DIRECTIVE.test(clause) && evidenceMatches.length === 0) continue;
    if (!HARD_MARKER.test(clause)) continue;
    const requiresMutation = REQUIRED_MUTATION.test(clause);
    if (requiresMutation && !seenFacts.has("workspace.changed")) {
      seenFacts.add("workspace.changed");
      requirements.push({
        id: "user:intent:workspace_changed",
        source: "user",
        strength: "required",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "workspace.changed", equals: true },
      });
    }
    const matched = EXECUTION_MARKER.test(clause) ? evidenceMatches : [];
    if (evidenceMatches.some((type) => evidenceIsNegated(clause, type))) {
      addUnresolved(clause, "UNSUPPORTED_NEGATED_REQUIREMENT");
      continue;
    }
    if (matched.length) {
      const evidenceCondition =
        EVIDENCE_ON_CHANGE.test(clause) && !CHANGE_UNCONDITIONAL.test(clause)
          ? ({ kind: "fact", key: "workspace.changed", equals: true } as const)
          : ({ kind: "always" } as const);
      for (const evidenceType of matched) {
        const outcomeType = evidenceType === "ctest" ? "unit_test" : evidenceType;
        const methodConstraint =
          evidenceType === "ctest"
            ? [
                {
                  id: "method.framework",
                  strength: "required" as const,
                  dimension: "method.framework",
                  operator: "equals" as const,
                  value: "ctest",
                },
              ]
            : undefined;
        const existing = requirements.find(
          (requirement) =>
            requirement.satisfaction.kind === "evidence" && requirement.satisfaction.type === outcomeType,
        );
        if (existing) {
          if (methodConstraint) {
            existing.executionConstraints = [
              ...(existing.executionConstraints ?? []).filter((constraint) => constraint.id !== "method.framework"),
              ...methodConstraint,
            ];
          }
          continue;
        }
        if (seenEvidence.has(outcomeType)) continue;
        seenEvidence.add(outcomeType);
        requirements.push({
          id: "user:intent:" + outcomeType,
          source: "user",
          strength: "required",
          condition: evidenceCondition,
          satisfaction: { kind: "evidence", type: outcomeType },
          ...(methodConstraint ? { executionConstraints: methodConstraint } : {}),
        });
      }
      continue;
    }
    // Functional behavior clauses describe what the Agent must implement, not a separate
    // orchestration gate. Keep unknown hard requirements (including release/approval gates
    // and unknown execution commands) unresolved, but do not turn API behavior into a
    // requirement that only a user-side event could ever resolve.
    const isFunctionalAcceptanceCriterion =
      FUNCTIONAL_BEHAVIOR_MARKER.test(clause) &&
      FUNCTIONAL_INTERFACE_MARKER.test(clause) &&
      !WORKFLOW_GATE_MARKER.test(clause);
    if (!requiresMutation && !isFunctionalAcceptanceCriterion) {
      addUnresolved(clause, "UNSUPPORTED_TYPED_REQUIREMENT");
    }
  }

  return {
    resolverIdentity: "builtin-intent-resolver",
    resolverVersion: "typed-v14",
    originalRequest: request,
    originalRequestDigest: stableDigest(request),
    requirements,
    unresolved,
  };
}
