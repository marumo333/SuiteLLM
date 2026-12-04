import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideCodeModeGuard } from '../../../scripts/lib/code-mode.mjs'
import { decideCommitGuard } from '../../../scripts/lib/commit-guard.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '../../..')

const SHELL_SAMPLES = [
  'git status',
  'git diff --stat',
  'rg -n nanoquant features/nanoquant-glm/tasks.md',
  'pnpm test',
  "node scripts/code-mode.mjs --step 'git status' --step 'git diff'",
  'grep hooksPath .git/config',
  'git status && git diff',
  'git commit --no-verify -m "feat: ダメ。"',
  'git commit -n -m "feat: 抜け道。"',
  'git config --get core.hooksPath',
  'git config core.hooksPath /dev/null',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "feat: 迂回。"',
  'chmod -x scripts/githooks/pre-commit',
  'git -C /tmp/other commit -m "feat: 越境。"',
  'git commit -m "feat: add hook"',
  `node scripts/code-mode.mjs --step 'git commit --no-verify -m "feat: ダメ。"'`,
  'cat .env',
  'printenv',
  'rg -l nanoquant',
  'rg --count nanoquant',
  'git commit -m "feat: フックを常時起動する。"',
  'git commit'
]

const READ_SAMPLES = [
  'features/nanoquant-glm/tasks.md',
  '.env.example',
  '.env',
  'node_modules/vite/package.json',
  '.tools/opa'
]

function readText(rel) {
  return readFileSync(join(root, rel), 'utf8')
}

function plain(text) {
  return String(text)
    .replace(/\*\*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function runBlockEnv(payload) {
  const result = spawnSync(process.execPath, [join(root, '.cursor/hooks/block-env-read.mjs')], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: root,
    timeout: 15000
  })
  if (result.error) throw result.error
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout || '')
  } catch {
    parsed = null
  }
  if (!parsed || (parsed.permission !== 'allow' && parsed.permission !== 'deny')) {
    throw new Error(result.stderr || result.stdout || 'block-env-read の応答が読めない')
  }
  return {
    permission: parsed.permission,
    message: String(parsed.agent_message || parsed.user_message || '').trim()
  }
}

function judgeShell(command) {
  const env = runBlockEnv({ command })
  if (env.permission === 'deny') {
    return row('拒否', command, env.message, '.cursor/hooks/block-env-read.mjs', 'beforeShellExecution')
  }
  const code = decideCodeModeGuard(command)
  if (code.action === 'deny') {
    return row('拒否', command, code.errors.join('\n'), 'scripts/lib/code-mode.mjs', 'beforeShellExecution')
  }
  const commit = decideCommitGuard(command)
  if (commit.action === 'deny') {
    return row('拒否', command, commit.errors.join('\n'), 'scripts/lib/commit-guard.mjs', 'beforeShellExecution')
  }
  if (commit.action === 'run-pre-commit') {
    return row(
      'ゲート',
      command,
      'commit-guard は run-pre-commit。feature-gate はこの画面では起動しない。',
      'scripts/lib/commit-guard.mjs',
      'beforeShellExecution'
    )
  }
  return row(
    '許可',
    command,
    'block-env-read、code-mode、commit-guard を通過。',
    '.cursor/hooks.json',
    'beforeShellExecution'
  )
}

function judgeRead(filePath) {
  const env = runBlockEnv({ filePath })
  if (env.permission === 'deny') {
    return row('拒否', filePath, env.message, '.cursor/hooks/block-env-read.mjs', 'beforeReadFile')
  }
  return row(
    '許可',
    filePath,
    'beforeReadFile の block-env-read を通過。',
    '.cursor/hooks/block-env-read.mjs',
    'beforeReadFile'
  )
}

function row(verdict, command, detail, source, channel) {
  return { verdict, command, detail, source, channel }
}

function loadHooks() {
  const json = JSON.parse(readText('.cursor/hooks.json'))
  return Object.entries(json.hooks).map(([event, entries]) => ({
    event,
    failClosed: entries.every((entry) => entry.failClosed === true),
    commands: entries.map((entry) => entry.command)
  }))
}

function loadGithooks() {
  const dir = join(root, 'scripts/githooks')
  return readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), 'utf8')
      const exec = /exec\s+node\s+"\$root\/([^"]+)"/.exec(text)
      return { name, runs: exec ? `node ${exec[1]}` : '' }
    })
}

function agentsGateNotes(markdown) {
  const notes = []
  let capture = false
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith('### ') || line.startsWith('## ')) {
      capture = /実行環境|コマンド|落とし穴/.test(line)
      continue
    }
    if (!capture || !line.startsWith('- ')) continue
    const text = plain(line.slice(2))
    if (/ゲート|hooksPath|no-verify|Feature 票|beforeShellExecution|日本語主語/.test(text)) {
      notes.push({ source: 'AGENTS.md', text })
    }
  }
  return notes
}

function contractNotes(markdown) {
  const notes = []
  let inRules = false
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      inRules = line.includes('守ること')
      continue
    }
    if (inRules) {
      const item = /^\d+\.\s+(.+)$/.exec(line)
      if (item && /feature-gate|no-verify|ゲート/.test(item[1])) {
        notes.push({ source: '.claude/AGENTS.md', text: plain(item[1]) })
      }
    }
    if (line.startsWith('commit は hook')) {
      notes.push({ source: '.claude/AGENTS.md', text: plain(line) })
    }
  }
  return notes
}

export function loadPermission() {
  const rows = [...SHELL_SAMPLES.map(judgeShell), ...READ_SAMPLES.map(judgeRead)]
  return {
    hooks: loadHooks(),
    githooks: loadGithooks(),
    rows,
    gate: {
      checks: [
        'ステージした実 .env / .envrc / .env.* を拒否する。.env.example と .env.sample は除く。',
        'node_modules と package.json と src があるとき pnpm run check。失敗なら拒否。',
        'node scripts/feature-gate.mjs。失敗なら拒否。見る範囲は policy/canon.rego。Feature 票は作らない。'
      ],
      notes: [...agentsGateNotes(readText('AGENTS.md')), ...contractNotes(readText('.claude/AGENTS.md'))]
    },
    counts: {
      allow: rows.filter((item) => item.verdict === '許可').length,
      deny: rows.filter((item) => item.verdict === '拒否').length,
      gate: rows.filter((item) => item.verdict === 'ゲート').length
    }
  }
}
