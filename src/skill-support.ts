// Where a conductor harness discovers Agent Skills (SKILL.md) on disk, so `orq setup --install` only writes into a
// folder that harness actually reads. Locations below are each the harness's own documented default — verified
// against its installed CLI's docs/help, not guessed:
//   claude     ~/.claude/skills (docs.claude.com) and each account folder in claude-accounts
//   codex      ~/.agents/skills (developers.openai.com/codex/skills; the shared AGENTS.md-ecosystem convention)
//   opencode   ~/.config/opencode/skills (opencode.ai/docs/skills; it also reads ~/.claude and ~/.agents for
//              compatibility, but orq installs into its own native root)
// A harness with no such documented, verified directory (including any custom/unknown agent) reports `supported:
// false`: no skill install for it, a generic AGENTS.md fallback instead (front b, `orq instructions agents`).
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeAccounts } from "./accounts.js";

export interface SkillSupport {
  /** Does this harness load skills from a documented directory orq can install into? */
  supported: boolean;
  /** Skill-folder roots to install into (empty when unsupported). */
  roots(): string[];
}

const unsupported: SkillSupport = { supported: false, roots: () => [] };

const BUILTIN: Record<string, SkillSupport> = {
  claude: {
    supported: true,
    roots: () => [...new Set([join(homedir(), ".claude"), ...claudeAccounts().map((a) => a.dir)].map((d) => join(d, "skills")))],
  },
  codex: { supported: true, roots: () => [join(homedir(), ".agents", "skills")] },
  opencode: { supported: true, roots: () => [join(homedir(), ".config", "opencode", "skills")] },
};

/** The skill-install adapter for `agent`: built-in when verified, else the generic (unsupported) fallback. */
export function skillSupport(agent: string): SkillSupport {
  return BUILTIN[agent] ?? unsupported;
}
