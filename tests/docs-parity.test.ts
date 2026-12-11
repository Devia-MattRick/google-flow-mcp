import './test-safety-guard.js';
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function readNormalized(absPath: string): string {
  return readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
}

function listRelativeFiles(dirPath: string): string[] {
  const results: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        results.push(relative(dirPath, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirPath);
  return results.sort();
}

describe('Governance, Dual-Agent Skill Parity & Portability', () => {
  it('keeps AGENTS.md and CLAUDE.md strictly synchronized (1:1 parity)', () => {
    const agentsPath = resolve(REPO_ROOT, 'AGENTS.md');
    const claudePath = resolve(REPO_ROOT, 'CLAUDE.md');

    expect(existsSync(agentsPath)).toBe(true);
    expect(existsSync(claudePath)).toBe(true);
    expect(readNormalized(claudePath)).toBe(readNormalized(agentsPath));
  });

  it('keeps .agents/skills/google-flow-operator and .claude/skills/google-flow-operator in strict 1:1 parity', () => {
    const agentsSkillDir = resolve(REPO_ROOT, '.agents', 'skills', 'google-flow-operator');
    const claudeSkillDir = resolve(REPO_ROOT, '.claude', 'skills', 'google-flow-operator');

    expect(existsSync(agentsSkillDir)).toBe(true);
    expect(existsSync(claudeSkillDir)).toBe(true);
    expect(existsSync(resolve(REPO_ROOT, 'SKILL.md'))).toBe(false);

    const agentsFiles = listRelativeFiles(agentsSkillDir);
    const claudeFiles = listRelativeFiles(claudeSkillDir);
    expect(claudeFiles).toEqual(agentsFiles);
    expect(agentsFiles).toContain('SKILL.md');
    expect(agentsFiles).toContain('references/tools-and-cli-reference.md');
    expect(agentsFiles).toContain('references/user-setup-and-workflows.md');

    for (const rel of agentsFiles) {
      const aContent = readNormalized(join(agentsSkillDir, rel));
      const cContent = readNormalized(join(claudeSkillDir, rel));
      expect(cContent, `Parity mismatch in skill file: ${rel}`).toBe(aContent);
    }

    const agentsDoc = readNormalized(resolve(REPO_ROOT, 'AGENTS.md'));
    expect(agentsDoc).toContain('.agents/skills/google-flow-operator/SKILL.md');
    expect(agentsDoc).toContain('.claude/skills/google-flow-operator/SKILL.md');
  });

  it('contains zero machine-specific paths or personal usernames in shareable docs, skills, and .env.example', () => {
    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'hardcoded k: drive path', regex: /\bk:[\\/]/i },
      { label: 'personal username MattRick', regex: /\bMattRick\b/i },
      { label: 'personal user profile path Users/devia', regex: /Users[\\/]devia\b/i },
    ];

    const filesToCheck: string[] = [
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'HARNESS.md',
      '.env.example',
      ...listRelativeFiles(resolve(REPO_ROOT, '.agents', 'skills', 'google-flow-operator')).map(
        (rel) => `.agents/skills/google-flow-operator/${rel}`,
      ),
      ...listRelativeFiles(resolve(REPO_ROOT, '.claude', 'skills', 'google-flow-operator')).map(
        (rel) => `.claude/skills/google-flow-operator/${rel}`,
      ),
    ];

    for (const relPath of filesToCheck) {
      const content = readNormalized(resolve(REPO_ROOT, relPath));
      for (const { label, regex } of forbiddenPatterns) {
        expect(regex.test(content), `Found ${label} in ${relPath}`).toBe(false);
      }
    }
  });
});
