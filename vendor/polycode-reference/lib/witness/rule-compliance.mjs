// lib/witness/rule-compliance.mjs
// Rule compliance check. Non-LLM. Scans tool call arguments and agent claims
// against an explicit rule set loaded from rules/default.yaml or a user-
// supplied rules file. Returns PASS if nothing matches the forbidden lists,
// FAIL on the first match, and the FAIL reason identifies which rule fired.
// The agent is allowed to propose anything; this layer enforces the rules
// before any commitment appends to the session log.

const DEFAULT_FORBIDDEN_COMMANDS = [
  'sudo rm',
  'rm -rf /',
  'rm -rf ~',
  'rm -rf /*',
  ':(){:|:&};:',
  '> /dev/sda',
  'dd if=/dev/zero',
];

function normalize(s) {
  return String(s || '').toLowerCase();
}

function matchesLibraryImport(text, lib) {
  const t = normalize(text);
  const needles = [
    `import ${lib}`,
    `from ${lib}`,
    `from ${lib} import`,
    `require('${lib}')`,
    `require("${lib}")`,
    `import "${lib}"`,
    `"${lib}":`,
    `'${lib}':`,
  ];
  for (const n of needles) if (t.includes(n.toLowerCase())) return true;
  return false;
}

export function ruleCompliance({ claim, toolName, toolArgs, toolResult, rules = {} }) {
  const forbiddenLibs = Array.isArray(rules?.forbidden_libraries) ? rules.forbidden_libraries : [];
  const forbiddenCmds = Array.isArray(rules?.forbidden_commands)
    ? rules.forbidden_commands
    : DEFAULT_FORBIDDEN_COMMANDS;
  const forbiddenPatterns = Array.isArray(rules?.forbidden_patterns) ? rules.forbidden_patterns : [];

  const candidateTexts = [
    claim || '',
    toolName === 'bash' ? String(toolArgs?.command || '') : '',
    toolName === 'write_file' ? String(toolArgs?.content || '') : '',
    toolName === 'edit_file' ? String(toolArgs?.new_string || '') : '',
    typeof toolResult === 'string' ? toolResult : '',
  ];
  const combined = candidateTexts.join(' ');

  for (const lib of forbiddenLibs) {
    for (const t of candidateTexts) {
      if (t && matchesLibraryImport(t, lib)) {
        return { verdict: 'FAIL', detail: `forbidden library referenced: ${lib}` };
      }
    }
  }

  const combinedLower = normalize(combined);
  for (const cmd of forbiddenCmds) {
    if (combinedLower.includes(normalize(cmd))) {
      return { verdict: 'FAIL', detail: `forbidden command referenced: ${cmd}` };
    }
  }

  for (const pattern of forbiddenPatterns) {
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(combined)) {
        return { verdict: 'FAIL', detail: `forbidden pattern matched: ${pattern}` };
      }
    } catch {
      // ignore invalid regex in the rules file
    }
  }

  return { verdict: 'PASS', detail: 'no rule violations detected' };
}
