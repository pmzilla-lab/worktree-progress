import { expect, test } from 'claude-code/testing'
import {
  DEFAULTS, agentsOn, bar, countTasks, globToRegExp, lastWorktrees, layout, ownFiles, parseConfig,
  parseStatus, parseWorktrees, placeOfCall, stageIndex,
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
})

test('tasks: numbered lists and capital X count, code fences do not', () => {
  expect(countTasks(['- [x] a\n- [ ] b\n1. [X] c\n```\n- [ ] sample\n```\ntext [ ]'])).toEqual({ done: 2, total: 3 })
})

test('only the files of the subject count', () => {
  const tracked = ['openspec/changes/cart/tasks.md', 'openspec/changes/login/tasks.md']
  expect(ownFiles(['src/a.js'], tracked, 'cart')).toEqual(['src/a.js', 'openspec/changes/cart/tasks.md'])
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
})

test('an agent is placed by what its calls name, never by its name', () => {
  const roots = ['/r', '/r/wt/cart', '/r/wt/cart-2']
  const calls = new Map([
    ['1', [placeOfCall({ file_path: '/r/README.md' }, '/r'), placeOfCall({ file_path: '/r/wt/cart/a.js' }, '/r')]],
    ['2', [placeOfCall({ command: 'cd /r/wt/cart-2 && make' }, '/r')]],
    ['3', [placeOfCall({ command: 'ls' }, '/r')]],
  ])
  const seen = lastWorktrees(calls, roots, roots.slice(1))
  expect([...seen]).toEqual([['1', '/r/wt/cart'], ['2', '/r/wt/cart-2']])
  const agent = (id: string, type: string, status: string, cwd = '/r') => ({ id, type, status, cwd, description: 'fix cart', startTime: 1 })
  const agents = [agent('1', 'reviewer', 'waiting'), agent('2', 'general-purpose', 'completed'), agent('3', 'cart', 'running')]
  expect(agentsOn('/r/wt/cart', roots, agents, seen)).toBe('reviewer waiting')
  expect(agentsOn('/r/wt/cart-2', roots, agents, seen)).toBe('fix cart finished')
  expect(agentsOn('/r/wt/cart-2', roots, agents, seen, 'tester')).toBe('tester')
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
