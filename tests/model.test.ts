import { expect, test } from 'claude-code/testing'
import {
  DEFAULTS, agentsOn, bar, clean, countTasks, globToRegExp, lastOwnCommit, lastReflogTime, layout, matches, parseConfig,
  parseStatus, parseWorktrees, pickRelease, placeFromBrief, placeFromCalls, quietFor, releaseLines, stageIndex, subjectOf, taskFiles,
} from '../hooks/model.js'

const facts = (over = {}) => ({ files: [], tasks: { done: 0, total: 0 }, hasWork: false, isMerged: false, ...over })

test('stages follow the facts, a declared stage wins, a merge wins over both', () => {
  const { stages } = DEFAULTS
  expect(stageIndex(stages, facts())).toBe(0)
  expect(stageIndex(stages, facts({ hasWork: true }))).toBe(1)
  expect(stageIndex(stages, facts({ hasWork: true, tasks: { done: 2, total: 2 } }))).toBe(2)
  expect(stageIndex(stages, facts({ hasWork: true }), 'tasks done')).toBe(2)
  expect(stageIndex(stages, facts({ hasWork: true }), 'nonsense')).toBe(1)
  expect(stageIndex(stages, facts({ isMerged: true }), 'in progress')).toBe(3)
  // A merge is never taken on someone's word, nor ticked tasks for work
  expect(stageIndex(stages, facts({ hasWork: true }), 'merged')).toBe(1)
  expect(stageIndex(stages, facts({ tasks: { done: 2, total: 2 } }))).toBe(0)
})

test('tasks: numbered lists and capital X count, code fences do not', () => {
  expect(countTasks(['- [x] a\n- [ ] b\n1. [X] c\n```\n- [ ] sample\n```\ntext [ ]'])).toEqual({ done: 2, total: 3 })
})

test('the checklist named after the branch comes first, else those it changed', () => {
  const tracked = ['openspec/changes/cart/tasks.md', 'openspec/changes/login/tasks.md']
  const { tasks } = DEFAULTS
  expect(taskFiles([tracked[1]], tracked, { branch: 'feat/cart' }, tasks)).toEqual([tracked[0]])
  expect(taskFiles([tracked[1]], tracked, { branch: 'feat/other' }, tasks)).toEqual([tracked[1]])
})

test('a list of patterns can leave paths out', () => {
  const code = ['**', '!docs/**']
  expect(matches('src/a.js', code)).toBe(true)
  expect(matches('docs/a.md', code)).toBe(false)
})

test('two worktrees with the same last part show their whole branch', () => {
  const all = [{ branch: 'feat/login' }, { branch: 'fix/login' }, { branch: 'feat/cart' }]
  expect(all.map((w) => subjectOf(w, all))).toEqual(['feat/login', 'fix/login', 'cart'])
})

test('the last own commit: none for a new or moved branch, the rebased one after a rebase', () => {
  expect(lastOwnCommit('aaa x@{5} branch: Created from main')).toBe(null)
  expect(lastOwnCommit('bbb x@{5} merge main: Fast-forward\naaa x@{5} branch: Created from main')).toBe(null)
  expect(lastOwnCommit('aaa x@{5} reset: moving to main\nccc x@{5} commit: work')).toBe('ccc')
  expect(lastOwnCommit('ddd x@{5} rebase (finish): refs/heads/x onto eee\nccc x@{5} commit: work')).toBe('ddd')
  expect(lastOwnCommit('eee x@{5} rebase (finish): refs/heads/x onto eee')).toBe(null)
})

test('globs', () => {
  expect(globToRegExp('a/*/t.md').test('a/b/t.md')).toBe(true)
  expect(globToRegExp('a/*/t.md').test('a/b/c/t.md')).toBe(false)
  expect(globToRegExp('**/t.md').test('t.md')).toBe(true)
  expect(globToRegExp('src/**').test('src/x/y.js')).toBe(true)
  expect(globToRegExp('t.md').test('txmd')).toBe(false)
})

test('git output: spaces, detached, prunable, renames', () => {
  const list = 'worktree /r\0HEAD a\0branch refs/heads/main\0\0worktree /my tree\0HEAD b\0detached\0\0worktree /gone\0HEAD c\0branch refs/heads/x\0prunable gone\0\0'
  expect(parseWorktrees(list).map((w) => [w.path, w.branch])).toEqual([['/r', 'main'], ['/my tree', null]])
  expect(parseStatus('R  new.md\0old.md\0?? a b.md\0')).toEqual(['new.md', 'a b.md'])
})

test('a broken config falls back to the defaults and says why', () => {
  expect(parseConfig('{').config).toBe(DEFAULTS)
  expect(parseConfig('{"base":"--all"}').error).toContain('base')
  expect(parseConfig('{"stages":[{"name":"a"},{"name":"b","when":{"typo":true}}]}').error).toContain('typo')
  expect(parseConfig('sk-not-a-real-token').error).toBe('not valid JSON')
  expect(parseConfig(JSON.stringify({ tasks: ['**/'.repeat(30) + 'a'] })).error).toContain('tasks')
  const hostile = parseConfig(JSON.stringify({ stages: [{ name: 'a\u001b[2J\nb' }, { name: 'b', when: { 'x\u001b\ny': 1 } }] }))
  expect(/[\u0000-\u001f]/.test(hostile.error)).toBe(false)
  const named = parseConfig(JSON.stringify({ stages: [{ name: 'a\u001b[2J\nb' }, { name: 'b' }] }))
  expect(/[\u0000-\u001f]/.test(named.config.stages[0].name)).toBe(false)
  expect(clean('a\u202eb\u200bc')).toBe('a b c')
})

test('an agent is placed by what its calls name, never by its name', () => {
  const roots = ['/home/me/shop', '/home/me/wt/cart', '/home/me/wt/cart-2']
  const subjects = [{ path: roots[1], branch: 'feat/cart' }, { path: roots[2], branch: 'feat/cart-2' }]
  const place = (...inputs: object[]) =>
    placeFromCalls([{ toolUses: inputs.map((input) => ({ input })) }], roots, subjects, roots[0], '/home/me')
  expect(place({ file_path: '/home/me/wt/cart/a.js' }, { file_path: '/home/me/shop/README.md' })).toBe(roots[1])
  expect(place({ command: 'cd /home/me/wt/cart-2 && make' })).toBe(roots[2])
  expect(place({ command: 'cd ../wt/cart-2 && make' })).toBe(roots[2])
  expect(place({ command: 'git -C ~/wt/cart/ log' })).toBe(roots[1])
  expect(place({ command: 'cd /home/me/shop && git -C "$HOME/wt/cart" log' })).toBe(roots[1])
  expect(place({ command: 'echo cart; ls /home/me/wt/cart-3' })).toBe(undefined)
  expect(placeFromBrief('Fix feat/cart, please.', subjects, roots[0], '/home/me')).toBe(roots[1])
  expect(placeFromBrief('Compare feat/cart and feat/cart-2', subjects, roots[0], '/home/me')).toBe(undefined)

  const agent = (id: string, type: string, status: string) =>
    ({ id, type, status, cwd: roots[0], description: 'fix cart', startTime: 1 })
  const agents = [agent('1', 'reviewer', 'waiting'), agent('2', 'general-purpose', 'completed'), agent('3', 'cart', 'running')]
  const places = new Map([['1', roots[1]], ['2', roots[2]]])
  expect(agentsOn(roots[1], roots, agents, places)).toBe('reviewer waiting')
  expect(agentsOn(roots[2], roots, agents, places)).toBe('fix cart finished')
  expect(agentsOn(roots[2], roots, agents, places, 'tester')).toBe('tester')
})

test('layout: one line when wide, two when narrow, merged last', () => {
  const row = (subject: string, index: number, waiting = '') => ({ subject, index, agent: 'reviewer', tasks: { done: 1, total: 3 }, waiting, note: '' })
  const rows = [row('done', 3), row('cart', 1, 'an answer\u001b[31m')]
  const wide = layout(rows, DEFAULTS.stages, 120)
  expect(wide.map((l) => l.text.split(' ')[0])).toEqual(['Subject', 'cart', 'done'])
  expect(wide[1].text).toContain('tasks 1/3  waits for: an answer')
  expect(wide[1].text.includes('\u001b')).toBe(false)
  expect(layout(rows, DEFAULTS.stages, 50)).toHaveLength(4)
  expect(bar(0, 5)).toBe('░░░░░░░░░░')
  expect(bar(4, 5)).toBe('██████████')
})

test('quiet counts from the last commit or edit, not from a rebase', () => {
  const hour = 3_600_000
  expect(lastReflogTime('b x@{900} rebase (finish): refs/heads/x onto c\na x@{500} commit: work')).toBe(500)
  expect(lastReflogTime('')).toBe(null)
  expect(quietFor(0, 2.9 * hour, 3)).toBe('')
  expect(quietFor(0, 5.5 * hour, 3)).toBe('5 h')
  expect(quietFor(0, 50 * hour, 3)).toBe('2 d')
  expect(quietFor(null, 50 * hour, 3)).toBe('')
})

test('the release: due first, found with or without its number', () => {
  const now = new Date(2027, 0, 2, 23, 30).getTime()
  const list = [
    { title: '03 Cedar', open_issues: 9, closed_issues: 0, due_on: null },
    { title: '02 Birch', open_issues: 4, closed_issues: 0, due_on: '2027-01-20T08:00:00Z' },
    { title: '01 Aspen', open_issues: 1, closed_issues: 199, due_on: '2027-01-04T08:00:00Z' },
  ]
  expect(pickRelease(list, null, now)).toEqual({ name: 'Aspen', closed: 199, total: 200, daysLeft: 2 })
  expect(pickRelease(list, 'birch', now)?.name).toBe('Birch')
  expect(pickRelease(list, 'Oak', now)).toBe(null)
  expect(pickRelease([], null, now)).toBe(null)
  const undated = [{ title: '10 J' }, { title: '2 B' }]
  expect(pickRelease(undated, null, now)?.name).toBe('B')
  // Not 100% while one is open
  expect(releaseLines(pickRelease(list, null, now), 80)[0].text).toBe('Aspen  █████████░  99%  199/200 closed  2 days left')
  expect(releaseLines(pickRelease(list, null, now), 38)[1].text).toBe('  199/200 closed · 2 days left')
  expect(releaseLines({ name: 'A', closed: 0, total: 0, daysLeft: -1 }, 80)[0].text).toContain('1 day late')
  expect(releaseLines(null, 80)).toEqual([])
  expect(parseConfig('{"release":{"repo":"--hostname"}}').error).toContain('repo')
  expect(parseConfig('{"release":{"repo":"a/../b"}}').error).toContain('repo')
})
