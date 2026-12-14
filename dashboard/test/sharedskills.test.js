'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'workspace', 'bootstrap',
                         'link-shared-skills.sh');

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-skills-'));
    const claude = path.join(root, 'claude');
    const codex = path.join(root, 'codex');
    const pi = path.join(root, 'pi');
    fs.mkdirSync(claude);
    fs.mkdirSync(codex);
    fs.mkdirSync(pi);
    return { root, claude, codex, pi };
}

function run({ root, claude, codex, pi }) {
    execFileSync('bash', [SCRIPT], {
        env: {
            ...process.env,
            HOME: root,
            CLAUDE_CONFIG_DIR: claude,
            CODEX_HOME: codex,
            PI_CODING_AGENT_DIR: pi,
        },
    });
}

for (const agent of ['codex', 'pi']) {
test(`links the ${agent} skill discovery path to the S3-backed Claude skills`, () => {
    const dirs = fixture();
    try {
        run(dirs);
        const link = path.join(dirs[agent], 'skills');
        assert.ok(fs.lstatSync(link).isSymbolicLink());
        assert.equal(fs.readlinkSync(link), path.join(dirs.claude, 'skills'));

        fs.mkdirSync(path.join(dirs.claude, 'skills', 'shared'));
        fs.writeFileSync(path.join(dirs.claude, 'skills', 'shared', 'SKILL.md'), 'shared');
        assert.equal(fs.readFileSync(path.join(link, 'shared', 'SKILL.md'), 'utf8'), 'shared');

        // Restarting bootstrap is idempotent.
        run(dirs);
    } finally {
        fs.rmSync(dirs.root, { recursive: true, force: true });
    }
});

test(`migrates ${agent}-only skills while preferring same-named synced skills`, () => {
    const dirs = fixture();
    try {
        const claudeSkills = path.join(dirs.claude, 'skills');
        const agentSkills = path.join(dirs[agent], 'skills');
        fs.mkdirSync(path.join(claudeSkills, 'collision'), { recursive: true });
        fs.writeFileSync(path.join(claudeSkills, 'collision', 'SKILL.md'), 'synced');
        fs.mkdirSync(path.join(agentSkills, 'collision'), { recursive: true });
        fs.mkdirSync(path.join(agentSkills, 'agent-only'));
        fs.writeFileSync(path.join(agentSkills, 'collision', 'SKILL.md'), 'local');
        fs.writeFileSync(path.join(agentSkills, 'agent-only', 'SKILL.md'), 'migrated');

        run(dirs);

        assert.ok(fs.lstatSync(agentSkills).isSymbolicLink());
        assert.equal(fs.readFileSync(path.join(claudeSkills, 'collision', 'SKILL.md'), 'utf8'),
            'synced');
        assert.equal(fs.readFileSync(path.join(claudeSkills, 'agent-only', 'SKILL.md'), 'utf8'),
            'migrated');
    } finally {
        fs.rmSync(dirs.root, { recursive: true, force: true });
    }
});
}

test("one agent's unusable skills path does not cost the other its link", () => {
    const dirs = fixture();
    try {
        // A link the user made elsewhere is theirs, and stays.
        const elsewhere = path.join(dirs.root, 'elsewhere');
        fs.mkdirSync(elsewhere);
        fs.symlinkSync(elsewhere, path.join(dirs.codex, 'skills'));

        run(dirs);

        assert.equal(fs.readlinkSync(path.join(dirs.codex, 'skills')), elsewhere);
        assert.equal(fs.readlinkSync(path.join(dirs.pi, 'skills')), path.join(dirs.claude, 'skills'));
    } finally {
        fs.rmSync(dirs.root, { recursive: true, force: true });
    }
});
