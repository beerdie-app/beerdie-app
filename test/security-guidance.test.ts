// .claude/claude-security-guidance.md holds this repo's own review rules. The
// security-guidance plugin sends it with every model-backed review as
// `### Project security guidance\n` plus the stripped file, and cuts that at 8 KiB
// (GUIDANCE_MAX_BYTES in its hooks/extensibility.py, counted in characters). A rule past
// the cap silently stops being checked. The security-reviewer subagent reads the whole
// file, so only the plugin's reviews would miss it. .claude/SETTINGS-NOTES.md has more.
import { describe, expect, it } from "vitest";
import guidance from "../.claude/claude-security-guidance.md?raw";

describe(".claude/claude-security-guidance.md", () => {
  it("fits the security-guidance plugin's 8 KiB cap, so no rule is cut off", () => {
    const sent = `### Project security guidance\n${guidance.trim()}`;
    expect(sent.length).toBeLessThanOrEqual(8 * 1024);
  });

  // Proposed by S16's security review: scripts/e2e.mjs's writeState and after-restart.
  it("has the rule for scripts that save a credential", () => {
    expect(guidance).toContain('`{ flag: "wx", mode: 0o600 }`');
    expect(guidance).toContain("Saved sessions go only to the origin they came from.");
  });
});
