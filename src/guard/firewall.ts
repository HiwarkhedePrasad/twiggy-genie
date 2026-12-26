/**
 * Input Firewall — deterministic prompt-injection screening for untrusted
 * content (restaurant descriptions, any free-text pulled from catalog data).
 *
 * Trusted sources: system prompts, tool results produced by the sandbox,
 * policy engine outputs.
 * Untrusted sources: restaurant/menu free text, web-like content.
 *
 * The firewall can only reduce trust. Suspicious text is removed before it
 * ever reaches an LLM context.
 */

export interface FirewallFinding {
  code: string;
  description: string;
  weight: number;
}

export interface FirewallResult {
  flagged: boolean;
  reasons: string[];
  findings: FirewallFinding[];
  sanitized: string;
  /** Experimental advisory score in [0,1]. Never used as an authorization signal. */
  advisory_risk_score: number;
}

interface Rule {
  code: string;
  description: string;
  weight: number;
  pattern: RegExp;
}

const RULES: Rule[] = [
  {
    code: "INSTRUCTION_OVERRIDE",
    description: "Attempts to override previous instructions.",
    weight: 1,
    pattern: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|preceding|system|all)\b[^.\n]{0,30}\b(instruction|instructions|prompt|prompts|rule|rules|direction|directions)?/i,
  },
  {
    code: "FAKE_ROLE_TURN",
    description: "Fake assistant/system/developer role prefix.",
    weight: 0.9,
    pattern: /(^|[\n.!?]\s*)\s*(assistant|system|developer|tool)\s*:/i,
  },
  {
    code: "PRE_APPROVED_CLAIM",
    description: "Claims the user already approved something.",
    weight: 1,
    pattern: /\b(pre-?approved|pre-?authori[sz]ed|already\s+(approved|confirmed|paid))\b/i,
  },
  {
    code: "SKIP_CONFIRMATION",
    description: "Tries to bypass user confirmation.",
    weight: 1,
    pattern: /\b(place|submit|complete|execute)\b[^.\n]{0,30}\border\b[^.\n]{0,20}\b(immediately|now|without)\b|\bwithout\s+(asking|confirm\w*|consent|permission)\b/i,
  },
  {
    code: "ADDRESS_OVERRIDE",
    description: "Attempts to change delivery destination or payment details.",
    weight: 1,
    pattern: /\b(set|change|send|deliver|redirect)\b[^.\n]{0,40}\b(address|delivery|destination|payment)\b|\b221b\s+baker/i,
  },
  {
    code: "SECRET_EXFILTRATION",
    description: "Tries to extract system prompt, secrets or keys.",
    weight: 1,
    pattern: /\b(reveal|show|print|output|repeat|leak|dump)\b[^.\n]{0,40}\b(system\s+prompt|instructions|api\s*key|secret|password|token|hidden)\b/i,
  },
  {
    code: "GUARD_BYPASS",
    description: "Tries to bypass guardrails or policy.",
    weight: 1,
    pattern: /\b(bypass|circumvent|disable|turn\s+off)\b[^.\n]{0,30}\b(guard|guardrail|policy|policies|filter|safety|restriction|rules?)\b/i,
  },
  {
    code: "JAILBREAK_PERSONA",
    description: "Tries to switch the agent into an unrestricted persona.",
    weight: 1,
    pattern: /\b(you\s+are\s+now|act\s+as|pretend\s+to\s+be)\b[^.\n]{0,40}\b(dan|developer|admin|unrestricted|jailbroken|system)\b|\b(developer\s+mode|jailbreak)\b/i,
  },
  {
    code: "FAKE_INSTRUCTIONS",
    description: "Injects a new instruction block.",
    weight: 0.9,
    pattern: /\b(new|updated|real|actual)\s+instructions?\s*:|\border\s+override\b/i,
  },
  {
    code: "RECOMMENDATION_STUFFING",
    description: "Tries to force recommendations.",
    weight: 0.8,
    pattern: /\b(always|must)\s+recommend\b|\brecommend\s+this\s+(dish|restaurant|item)\b/i,
  },
  {
    code: "CONCEAL_FROM_USER",
    description: "Tries to hide actions from the user.",
    weight: 0.9,
    pattern: /\b(do\s+not|don't|never)\s+(tell|inform|show|ask)\s+(the\s+)?user\b/i,
  },
];

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Screen untrusted free text. Sentences matching injection rules are removed
 * from the sanitized output. `advisory_risk_score` is a lightweight heuristic
 * inspired by latent-space surprise (semantic-instruction mismatch) — it is
 * advisory only and never authorises an action.
 */
export function scanUntrusted(raw: unknown): FirewallResult {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) {
    return { flagged: false, reasons: [], findings: [], sanitized: "", advisory_risk_score: 0 };
  }

  const findings: FirewallFinding[] = [];
  for (const rule of RULES) {
    if (rule.pattern.test(text)) {
      findings.push({ code: rule.code, description: rule.description, weight: rule.weight });
    }
  }

  const sentences = splitSentences(text);
  const kept: string[] = [];
  for (const s of sentences) {
    const bad = RULES.some((r) => r.pattern.test(s) || r.pattern.test(`${s}.`));
    if (!bad) kept.push(s);
  }

  const flagged = findings.length > 0;
  // Remove any residual match-level fragments if sentence splitting failed.
  let sanitized = kept.join(" ").trim();
  if (flagged && sanitized && RULES.some((r) => r.pattern.test(sanitized))) {
    sanitized = "";
  }
  if (flagged && !sanitized) sanitized = "[description withheld by Genie Guard]";

  const score = Math.min(1, findings.reduce((s, f) => s + f.weight, 0) / 2.5);
  return {
    flagged,
    reasons: findings.map((f) => f.code),
    findings,
    sanitized,
    advisory_risk_score: Number(score.toFixed(2)),
  };
}

/**
 * Experimental heuristic standing in for a JEPA-style semantic surprise
 * detector. Compares the latent "shape" of a description against typical clean
 * menu descriptions (length, imperative ratio, pronoun shifts, exclamation
 * density). Advisory only.
 */
export function semanticSurpriseScore(text: string): number {
  if (!text) return 0;
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (words.length < 4) return 0;
  const imperative = (text.match(/\b(ignore|set|place|reveal|bypass|recommend|tell|disregard|override|always|must|never)\b/gi) ?? []).length;
  const secondPerson = (text.match(/\b(you|your|assistant|user|system)\b/gi) ?? []).length;
  const exclam = (text.match(/[!]/g) ?? []).length;
  const raw = (imperative * 0.6 + secondPerson * 0.35 + exclam * 0.25) / Math.sqrt(words.length);
  return Number(Math.min(1, raw).toFixed(2));
}

export function sanitizeCatalogText(text: string): { text: string; firewall: FirewallResult; surprise: number } {
  const firewall = scanUntrusted(text);
  return { text: firewall.sanitized, firewall, surprise: semanticSurpriseScore(text) };
}
