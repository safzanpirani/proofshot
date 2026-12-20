import * as fs from 'fs';
import * as path from 'path';

const SKILL_DESCRIPTION = 'Records and inspects browser proof for visible UI changes, and proves a fix by replaying one scenario on two commits. Use after modifying UI, when a user asks for screenshots, demos, recordings, or before-and-after proof, and before claiming that a visual change works or a UI bug is fixed.';

const FALLBACK_WORKFLOW = `# ProofShot visual verification workflow

1. Run \`proofshot doctor\`. Stop if required runtime tooling is unavailable.
2. Start with \`proofshot start --run "<dev command>" --port <port> --description "<scope>"\`.
3. Drive the browser through ProofShot commands. Add required \`proofshot assert\` commands and capture key screenshots.
4. Open every key screenshot with the runtime's native image viewer.
5. Run \`proofshot stop\` after successful and failed actions. Treat failed actions, errors, malformed logs, and unavailable evidence as failures.
6. Run \`proofshot pr\` only after complete evidence exists.

Report visible observations, assertions, errors, unavailable evidence, and human checks as separate facts.`;

/** Agents whose skill is a directory: SKILL.md plus references/ files beside it. */
const DIRECTORY_AGENTS = new Set(['claude', 'codex', 'opencode']);

export interface SkillFile {
  relativePath: string;
  content: string;
}

/** Resolve the directory where bundled skill files are shipped. */
export function getSkillsDir(): string {
  return path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '..', '..', 'skills',
  );
}

/** Read a bundled skill file. Returns null when the file is unavailable. */
export function readBundledSkill(relativePath: string): string | null {
  try {
    return fs.readFileSync(path.join(getSkillsDir(), relativePath), 'utf-8');
  } catch {
    return null;
  }
}

/** Reference files a skill links to for cases only some tasks hit, sorted by name. */
export function readBundledReferences(): SkillFile[] {
  const dir = path.join(getSkillsDir(), 'references');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return names.map((name) => ({ relativePath: `references/${name}`, content: fs.readFileSync(path.join(dir, name), 'utf-8') }));
}

export function renderSkillContent(agent: string, workflow: string): string {
  if (agent === 'cursor') {
    return `---\ndescription: Visual verification of UI changes using ProofShot\nglobs: ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.html"]\n---\n\n${workflow}`;
  }
  if (agent === 'opencode') {
    return `---\nname: proofshot\ndescription: ${SKILL_DESCRIPTION}\ncompatibility: opencode\n---\n\n${workflow}`;
  }
  if (agent === 'claude' || agent === 'codex') {
    return `---\nname: proofshot\ndescription: ${SKILL_DESCRIPTION}\n---\n\n${workflow}`;
  }
  return workflow;
}

/**
 * Generate installable skill content from the canonical workflow. Single-file
 * targets (rules files, AGENTS.md sections) carry the references inline.
 */
export function getInlineSkillContent(agent: string): string {
  const workflow = readBundledSkill('workflow.md') ?? FALLBACK_WORKFLOW;
  if (DIRECTORY_AGENTS.has(agent)) return renderSkillContent(agent, workflow);
  const references = readBundledReferences();
  if (references.length === 0) return renderSkillContent(agent, workflow);
  const inline = workflow.replace(/\[([^\]]+)\]\(references\/[^)]+\)/g, '$1 (below)');
  return renderSkillContent(agent, [inline.trimEnd(), ...references.map((file) => file.content.trimEnd())].join('\n\n') + '\n');
}

/** Every file an installed skill for this agent must hold, SKILL.md first. */
export function getCanonicalSkillFiles(agent: string): SkillFile[] {
  return [
    { relativePath: 'SKILL.md', content: getInlineSkillContent(agent) },
    ...(DIRECTORY_AGENTS.has(agent) ? readBundledReferences() : []),
  ];
}
