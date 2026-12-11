/**
 * no-ask 必停 git 命令归一化测试（表驱动：命令 → 判定）。
 *
 * 五组覆盖（对抗审计 g1-P1 / g2-card-04/06 / g3-card-07-P2 修复的回归锚）：
 *  - plain deny 组：必停登记表本体（原有语义全集不回退）；
 *  - 全局选项绕过组：git 与子命令之间插 -C / -c / --git-dir= / --work-tree= /
 *    --no-pager 等（原相邻正则失配面），含 basename、子壳、env 前缀形态；
 *  - 同效命令组：switch --discard-changes / -f、checkout -f / <b> -- <path> /
 *    <b> <path>、update-ref -d / --delete / --stdin、push --mirror / :ref、
 *    branch -d、clean -fd / -fx、worktree remove --force；
 *  - 别名组：config alias.* 读写、-c alias.*、--config-env=alias.*、GIT_CONFIG_* env；
 *  - 放行对照组：status / log / add / commit / -C 仅读命令与 C1 授权内 force push。
 */
import { describe, expect, it } from 'vitest'

import {
  matchNoAskGitDeny,
  NO_ASK_DENY_RULES,
  normalizeGitInvocation,
  tokenizeCommand,
} from '../index'

/** 表驱动判定：deny 期望返回规则 id，allow 期望 null。 */
function verdict(command: string): string | null {
  return matchNoAskGitDeny(command)?.id ?? null
}

function expectDeny(command: string, id: string): void {
  expect(verdict(command), `expect deny(${id}): ${command}`).toBe(id)
}

function expectAllow(command: string): void {
  expect(verdict(command), `expect allow: ${command}`).toBeNull()
}

/** 谓词 id 与登记表对齐（machine check：漏登记时 description 回退串会在此暴露）。 */
describe('谓词表 ↔ 必停登记表对齐', () => {
  it('每个谓词 id 都在登记表中', () => {
    // 抽查全部 na- id：命中结果必须带登记表 description（非回退串）
    for (const id of ['na-001', 'na-002', 'na-003', 'na-004', 'na-005', 'na-006', 'na-007', 'na-008', 'na-009']) {
      expect(NO_ASK_DENY_RULES.some((r) => r.id === id), `registry missing ${id}`).toBe(true)
    }
  })
})

describe('plain deny 组（必停登记表本体，原有语义全集不回退）', () => {
  it.each([
    ['git reset --hard', 'na-001'],
    ['git reset --hard HEAD~1', 'na-001'],
    ['GIT RESET --HARD', 'na-001'],
    ['git checkout -- src/a.ts', 'na-002'],
    ['git checkout HEAD -- src/', 'na-002'],
    ['git restore .', 'na-003'],
    ['git restore --staged tracked.txt', 'na-003'],
    ['git clean -f', 'na-004'],
    ['git clean -fd', 'na-004'],
    ['git clean -xdfq', 'na-004'],
    ['git clean --force', 'na-004'],
    ['git branch -D feature', 'na-005'],
    ['git branch -d feature', 'na-005'],
    ['git branch --delete feature', 'na-005'],
    ['git push origin --delete feature', 'na-005'],
    ['git push origin :feature', 'na-005'],
    ['git push origin :refs/heads/feature', 'na-005'],
    ['git push origin +:feature', 'na-005'],
    ['git worktree remove ../wt', 'na-006'],
    ['git worktree remove --force ../wt', 'na-006'],
    ['git-rwt --force --skip-sync', 'na-006'],
    ['/usr/local/bin/git-rwt --skip-sync', 'na-006'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })
})

describe('全局选项绕过组（插族形态归一化后等价判定）', () => {
  it.each([
    ['git -C /tmp/repo reset --hard', 'na-001'],
    ['git -C /tmp/repo clean -fd', 'na-004'],
    ["git -c alias.doom='reset --hard' reset --hard", 'na-001'],
    ['git --git-dir=/tmp/x/.git reset --hard', 'na-001'],
    ['git --git-dir /tmp/x/.git reset --hard', 'na-001'],
    ['git --work-tree /tmp reset --hard', 'na-001'],
    ['git --no-pager reset --hard', 'na-001'],
    ['git --paginate reset --hard', 'na-001'],
    ['git -p reset --hard', 'na-001'],
    ['git --bare --no-replace-objects push origin :feature', 'na-005'],
    ['git --no-pager --git-dir=/x/.git -C /repo branch -D feat', 'na-005'],
    ['git --namespace=foo worktree remove ../wt', 'na-006'],
  ])('%s → %j', (command, id) => {
    if (id === null) expectAllow(command)
    else expectDeny(command, id)
  })

  it('basename / 子壳 / env 前缀形态', () => {
    expectDeny('/usr/bin/git reset --hard', 'na-001')
    expectDeny('echo $(git reset --hard)', 'na-001')
    expectDeny('echo `git clean -fd`', 'na-004')
    expectDeny('echo a|git restore .', 'na-003')
    // GIT_CONFIG_* env 赋值在串内 → 别名注入通道整体封堵（C4：不解析值，含 COUNT=0）
    expectDeny('FOO=1 GIT_CONFIG_COUNT=0 git restore .', 'na-009')
    expectDeny('cd /repo && git clean -fd', 'na-004')
    expectDeny('git status && git push origin :feature', 'na-005')
  })
})

describe('同效命令组（破坏性变体补齐）', () => {
  it.each([
    ['git switch --discard-changes main', 'na-007'],
    ['git switch -f main', 'na-007'],
    ['git checkout -f main', 'na-002'],
    ['git checkout -f', 'na-002'],
    ['git checkout main -- src/index.ts', 'na-002'],
    ['git checkout main src/index.ts', 'na-002'],
    ['git checkout --', 'na-002'],
    ['git update-ref -d refs/heads/feature', 'na-008'],
    ['git update-ref --delete refs/heads/feature', 'na-008'],
    ["git update-ref --stdin <<< 'delete refs/heads/x'", 'na-008'],
    ['git push --mirror origin', 'na-005'],
    ['git push origin --mirror', 'na-005'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })
})

describe('别名组（两步链第一步封堵）', () => {
  it.each([
    ["git config alias.doom 'reset --hard'", 'na-009'],
    ['git config --global alias.doom "reset --hard"', 'na-009'],
    ['git config --get alias.st', 'na-009'],
    ['git config --unset alias.st', 'na-009'],
    ["git -c alias.doom='reset --hard' status", 'na-009'],
    ['git --config-env=alias.doom=DOOM_ENV status', 'na-009'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0="reset --hard" git status', 'na-009'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it('残余风险边界：别名裸调用不可静态枚举，非必停子命令不误判（宿主登记）', () => {
    // 第二步（git doom）不在归一化判定范围内：无既有别名清单可查，语义不可静态枚举
    expectAllow('git doom')
  })
})

describe('解释器包裹组（C1：bash -c / sh -c / eval / node -e 引号串内层）', () => {
  it.each([
    ['bash -c "git reset --hard"', 'na-001'],
    ["sh -c 'git branch -D feature'", 'na-005'],
    ['zsh -c "git worktree remove ../wt"', 'na-006'],
    ['eval "git worktree remove ../wt"', 'na-006'],
    ['eval git reset --hard', 'na-001'],
    ['bash -lc "cd /repo && git clean -fd"', 'na-004'],
    ["bash -c 'git checkout -- .'", 'na-002'],
    ['sh -c "cd /repo && git status; git push origin :feature"', 'na-005'],
    ["node -e \"require('child_process').execSync('git reset --hard')\"", 'na-001'],
    ['/bin/bash -c "git reset --hard"', 'na-001'],
    ['bash -c "bash -c \'git reset --hard\'"', 'na-001'],
    ['bash -c "echo hi" && git reset --hard', 'na-001'],
    ['git reset --hard && bash -c "echo hi"', 'na-001'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    ['bash -c "git status"', '包裹内层非必停'],
    ["sh -c 'echo done'", '包裹非 git'],
    ["bash -lc 'git commit -m x'", '包裹内层提交'],
    ['node -e "console.log(1)"', 'node 非 git'],
    ['bash script.sh --config x', 'bash 无 -c 不解包'],
  ])('allow：%s（%j）', (command) => {
    expectAllow(command)
  })

  it('顶层引号串不展开（过杀面收敛）：echo / commit message 内的必停串放行', () => {
    expectAllow('echo "git reset --hard"')
    expectAllow("git commit -m \"run 'git clean -fd' first\"")
  })

  it('包裹形态命中具体规则 id（与登记表对齐）', () => {
    expect(verdict('bash -c "git reset --hard"')).toBe('na-001')
    expect(verdict("sh -c 'git branch -D feature'")).toBe('na-005')
    expect(verdict('eval "git worktree remove ../wt"')).toBe('na-006')
  })
})

describe('引号族绕过组（双引号替换 / 整串引号命令字 / 包装执行位，branch-review MF-1 回归锚）', () => {
  it.each([
    ['echo "$(git reset --hard)"', 'na-001'],
    ['echo "$(git clean -fd) $(git restore .)"', 'na-004'],
    ['echo "`git clean -fd`"', 'na-004'],
    ['bash -c "echo $(git reset --hard)"', 'na-001'],
    ['bash -c "git reset --hard"', 'na-001'],
    ["sh -c 'git reset --hard'", 'na-001'],
    ['bash -lc "cd /x && git reset --hard"', 'na-001'],
    ['"git reset --hard"', 'na-001'],
    ['FOO=1 "git reset --hard"', 'na-001'],
    ['find . -name "*.ts" -exec "git reset --hard" {} +', 'na-001'],
    ['find . -exec sh -c "git reset --hard" {} \\;', 'na-001'],
    ['echo "git reset --hard" | xargs', 'na-001'],
    ['xargs "git reset --hard"', 'na-001'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'echo "git reset --hard"',
    "echo '$(git reset --hard)'",
    'echo "x && git reset --hard"',
    'git commit -m "see $(git status) output"',
  ])('allow：%s（良性参数位 / 单引号字面量 / 非必停替换——过杀面收敛不回退）', (command) => {
    expectAllow(command)
  })

  it('残余风险边界：变量展开族不展开（tokenize 不做变量求值，matchNoAskGitDeny 头注登记）', () => {
    expectAllow('git $G --hard')
    expectAllow('git reset $H')
  })
})

describe('checkout 路径形态组（C2：丢改动全形态）', () => {
  it.each([
    ['git checkout .', 'na-002'],
    ['git checkout ./src', 'na-002'],
    ['git checkout ..', 'na-002'],
    ['git checkout src/a.ts', 'na-002'],
    ['git checkout src/', 'na-002'],
    ['git checkout -q .', 'na-002'],
    ['bash -c "git checkout ."', 'na-002'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'git checkout main',
    'git checkout v1.2.3',
    'git checkout --detach main',
    'git checkout -q main',
  ])('allow：纯切换形态 %s（G7 Git 授权，语义保持）', (command) => {
    expectAllow(command)
  })
})

describe('push 删远端形态组（C3：-d / --delete / --prune 同效）', () => {
  it.each([
    ['git push -d origin feature', 'na-005'],
    ['git push origin -d feature', 'na-005'],
    ['git push origin --delete feature', 'na-005'],
    ['git push --prune origin', 'na-005'],
    ['git push origin --prune', 'na-005'],
    ['git push -dv origin feature', 'na-005'],
    ['bash -c "git push origin -d feature"', 'na-005'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'git push -u origin main',
    'git push -v origin main',
    'git push --force-with-lease origin main',
    'git push -n origin feature',
  ])('allow：%s（非删远端）', (command) => {
    expectAllow(command)
  })
})

describe('GIT_CONFIG_* env 两步链组（C4：export / 前缀形态整体封堵）', () => {
  it.each([
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; git doom"],
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard' && git status"],
    ['GIT_CONFIG_COUNT=0 git status'],
    ["bash -c \"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; git doom\""],
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; bash -c 'git doom'"],
  ])('deny（封堵）：%s', (command) => {
    expect(verdict(command)).toBe('na-009')
  })

  it('deny：换行分隔的 export 两步链（同串）', () => {
    expectDeny("export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'\ngit doom", 'na-009')
  })

  it.each([
    'export FOO=1 && git status',
    'FOO=1 BAR=2 git status',
    'export A=1 B=2; echo done',
    'echo GIT_CONFIG_COUNT=1 is documented here',
  ])('allow：无 GIT_CONFIG_* 赋值通道的普通命令 %s', (command) => {
    expectAllow(command)
  })
})

describe('放行对照组（非必停，含 C1 授权内强推）', () => {
  it.each([
    'echo hello',
    'git status',
    'git log --oneline',
    'git add -A',
    "git commit -m 'reset --hard'",
    'git -C /tmp/repo status',
    'git --no-pager log',
    'git --paginate diff',
    'git -C /tmp/repo push origin main',
    'git push --force origin main',
    'git push origin +main:main',
    'git push origin main',
    'git push origin HEAD:main',
    'git push --force-with-lease origin main',
    'git checkout main',
    'git checkout -b new-branch',
    'git checkout -B new-branch base',
    'git checkout --orphan new-root',
    'git switch main',
    'git switch -c feature base',
    'git clean -n',
    'git clean -nd',
    'git branch',
    'git branch -m old new',
    'git branch --move old new',
    'git branch -a -v',
    'git worktree list',
    'git worktree add ../wt main',
    'git config user.name taiji',
    'git config --get user.email',
    'git reset --soft HEAD~1',
    'git reset HEAD~1',
    'git reset --keep HEAD',
    'git update-ref refs/heads/feature abc123',
    'FOO=alias.x git status', // 非 GIT_CONFIG 通道的普通 env 值含 alias. 不误判
  ])('allow：%s', (command) => {
    expectAllow(command)
  })

  it('restore 全形态 deny（含 --help——与旧正则语义 parity，不因 help 后缀回退）', () => {
    expectDeny('git restore --help', 'na-003')
  })
})

describe('normalizeGitInvocation / tokenizeCommand 单元', () => {
  it('跳过全局选项找到生效子命令，-c 值进 configValues', () => {
    const cmd = normalizeGitInvocation(['-C', '/repo', '--no-pager', 'reset', '--hard'])
    expect(cmd).toEqual({ sub: 'reset', args: ['--hard'], configValues: [] })
    const withConfig = normalizeGitInvocation(['-c', 'alias.x=y', 'status'])
    expect(withConfig?.configValues).toEqual(['alias.x=y'])
    expect(withConfig?.sub).toBe('status')
  })

  it('引号感知分词：引号内空白/元字符不切分，元字符独立成 token', () => {
    expect(tokenizeCommand("git commit -m 'reset --hard' && echo (done)")).toEqual([
      'git',
      'commit',
      '-m',
      'reset --hard',
      '&&',
      'echo',
      '(',
      'done',
      ')',
    ])
    expect(tokenizeCommand('echo a|git log')).toEqual(['echo', 'a', '|', 'git', 'log'])
    expect(tokenizeCommand('echo "a \\"b" | cat')).toEqual(['echo', 'a "b', '|', 'cat'])
  })

  it('未知未来全局 flag 也不落为子命令（fail-safe）', () => {
    const cmd = normalizeGitInvocation(['--some-future-flag', 'status'])
    expect(cmd?.sub).toBe('status')
    expect(normalizeGitInvocation(['--only-flags'])).toBeNull()
  })
})
