import { expect, test } from 'claude-code/testing'
import {
  DEFAULTS, agentNamesOn, agentsOn, bar, baseProblem, branchStart, clean, countTasks, globToRegExp, lastOwnCommit, lastReflogTime, layout, matches, parseConfig,
  parseStatus, parseWorktrees, pickRelease, placeFromBrief, placeFromCalls, quietFor, releaseLines, stageIndex, subjectOf, taskFiles,
  groupWaiting, parseBoard, waitingLines, withBoardDone, withoutDropped, isSubject,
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

test('where a branch starts: its creation, its last rebase or move, never one of its own commits', () => {
  expect(branchStart('ccc x@{5} commit: work\naaa x@{5} branch: Created from main')).toBe('aaa')
  expect(branchStart('ddd x@{5} rebase (finish): refs/heads/x onto eee\nccc x@{5} commit: work\naaa x@{5} branch: Created from main')).toBe('eee')
  expect(branchStart('ccc x@{5} commit: more\nbbb x@{5} merge main: Fast-forward\naaa x@{5} branch: Created from main')).toBe('bbb')
  expect(branchStart('ccc x@{5} reset: moving to HEAD~1\nddd x@{5} commit: b\nccc x@{5} commit: a\naaa x@{5} branch: Created from main')).toBe('aaa')
  expect(branchStart('ccc x@{5} commit: work')).toBe(null)
  expect(branchStart('')).toBe(null)
})

test('a missing base gives a setting to copy', () => {
  expect(baseProblem(null, 'trunk', '/r/c.json')).toMatch(/^Base branch not found.*In \/r\/c\.json.*\{ "base": "trunk" \}, or to "HEAD"/)
  expect(baseProblem('main', null, '/r/c.json')).toMatch(/^Base branch "main" not found.*"your-branch"/)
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
    { number: 7, title: '01 Aspen', open_issues: 1, closed_issues: 199, due_on: '2027-01-04T08:00:00Z' },
  ]
  expect(pickRelease(list, null, now)).toEqual({ number: 7, title: '01 Aspen', name: 'Aspen', closed: 199, total: 200, daysLeft: 2 })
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

test('what waits for the person: oldest first, one entry per thing expected', () => {
  const wanted = parseConfig('{"board":{"project":"acme/1","waiting":"waiting for me","note":"Expected","done":"Shipped"}}').config.board
  expect(wanted).toEqual({ owner: 'acme', number: 1, field: 'Status', waiting: 'waiting for me', note: 'Expected', done: 'Shipped' })
  const now = new Date(2027, 0, 2, 15, 0).getTime()
  const item = (title: string, name: string, note: string, since: Date, closed = false) =>
    ({ content: { title, closed }, status: { name, updatedAt: since.toISOString() }, note: note ? { text: note } : null })
  const board = (nodes: object[], options = [{ name: 'Waiting for me' }, { name: 'Shipped' }]) =>
    ({ data: { repositoryOwner: { projectV2: { field: { options }, items: { pageInfo: { hasNextPage: false, endCursor: 'x' }, nodes } } } } })
  const { waiting, after } = parseBoard(board([
    item('Dates', 'Waiting for me', 'Run the migration', new Date(2027, 0, 2, 13, 8)),
    item('Archive', 'Waiting for me', 'Run the migration', new Date(2027, 0, 2, 14, 0)),
    item('Colour\u001b[31m', 'Waiting for me', '', new Date(2026, 11, 21, 9, 0)),
    item('Other', 'Code', '', new Date(2027, 0, 2, 9, 0)),
    item('Old', 'Waiting for me', '', new Date(2027, 0, 1), true),
    { content: null, status: null, note: null },
  ]), wanted)
  expect(after).toBe(null)
  const groups = groupWaiting(waiting)
  expect(waitingLines({ groups, readAt: now }, 60, now).map((line) => line.text)).toEqual([
    'Waiting for you (2)', '  Colour [31m  since 21 Dec', '  Run the migration  since 13:08', '    Dates', '    Archive', ' ',
  ])
  expect(waitingLines({ groups, readAt: now }, 24, now).every((line) => [...line.text].length <= 24)).toBe(true)
  expect(waitingLines({ groups: [], readAt: now }, 60, now)).toEqual([])
  expect(waitingLines(null, 60, now)).toEqual([])
  // A status or a board that isn't there is said, never shown as an empty list
  expect(parseBoard(board([], [{ name: 'Code' }]), wanted).problem).toContain('no status "waiting for me"')
  expect(parseBoard({ data: { repositoryOwner: null } }, wanted).problem).toContain('no project 1 for acme')
  expect(waitingLines({ problem: 'Board not read' }, 60, now)[0].text).toBe('Board not read')
  for (const project of ['acme', 'acme/0', '--x/1', '@f/1', 'a/b/1']) {
    expect(parseConfig(JSON.stringify({ board: { project, waiting: 'x' } })).error).toContain('project')
  }
})

test('an open issue the board says is done counts in its release', () => {
  const issue = (title: string, closed: boolean, status: string, repo = 'Acme/Tickets') =>
    ({ content: { title: 't', closed, milestone: { title }, repository: { nameWithOwner: repo } }, status: { name: status, updatedAt: '' } })
  const nodes = [
    issue('01 Aspen', false, 'Shipped'), issue('01 Aspen', false, 'shipped'), issue('01 Aspen', true, 'Shipped'),
    issue('01 Aspen', false, 'Code'), issue('02 Birch', false, 'Shipped'), issue('01 Aspen', false, 'Shipped', 'acme/other'),
    { content: { title: 'draft' }, status: { name: 'Shipped', updatedAt: '' } },
  ]
  const answer = { data: { repositoryOwner: { projectV2: { field: { options: [{ name: 'Shipped' }] }, items: { pageInfo: { hasNextPage: true, endCursor: 'x' }, nodes } } } } }
  const { done, waiting, after } = parseBoard(answer, { owner: 'acme', number: 1, field: 'Status', waiting: null, note: null, done: 'Shipped' })
  expect([waiting, after]).toEqual([[], 'x'])
  const release = pickRelease([{ title: '01 Aspen', open_issues: 22, closed_issues: 1 }], null, 0)
  expect(releaseLines(withBoardDone(release, 'acme/tickets', done), 80)[0].text).toBe('Aspen  █░░░░░░░░░  13%  3/23 done')
  expect(releaseLines({ name: 'A', closed: 1, total: 50, daysLeft: null }, 80)[0].text).toContain('█░░░░░░░░░  2%')
  expect(withBoardDone(release, 'acme/tickets', undefined)).toBe(release)
  expect(parseConfig('{"board":{"project":"acme/1"}}').error).toContain('"waiting" status')
})

test('a pattern can\'t be made to take forever', () => {
  expect(parseConfig('{"tasks":["*a*a*a*ab"]}').error).toContain('"tasks"')
  expect(parseConfig('{"tasks":["**/*.test.*"]}').error).toBe(null)
  const { tasks } = parseConfig(JSON.stringify({ tasks: ['**/**/**/*a*a*b'] })).config
  const start = performance.now()
  expect(matches('a/'.repeat(30) + 'a'.repeat(100), tasks)).toBe(false)
  expect(performance.now() - start).toBeLessThan(2000)
})

test('what was given up leaves the release, done and total', () => {
  const release = pickRelease([{ number: 1, title: '01 Aspen', open_issues: 25, closed_issues: 5 }], null, 0)
  const closed = ['completed', 'completed', 'completed', null, 'not_planned'].map((state_reason) => ({ state_reason }))
  expect(releaseLines(withoutDropped(release, closed), 80)[0].text).toContain('13%  4/29 closed')
  expect(withoutDropped(release, [...closed, { state_reason: 'duplicate' }])).toMatchObject({ closed: 3, total: 28 })
})

test('a tool\'s copy of the base is not a subject', () => {
  const copy = { branch: null, hasWork: false, agent: '', waiting: '', index: 0, note: '' }
  expect(isSubject(copy)).toBe(false)
  expect(isSubject({ ...copy, branch: 'feat/new' })).toBe(true)
  expect(isSubject({ ...copy, hasWork: true })).toBe(true)
  expect(isSubject({ ...copy, agent: 'coder' })).toBe(true)
})

test('a stage can follow the agent at work, and one set of conditions in a list is enough', () => {
  const { config, error } = parseConfig(JSON.stringify({ stages: [
    { name: 'To do' }, { name: 'Spec', when: { work: true } }, { name: 'Code', when: { changed: 'src/**' } },
    { name: 'Review', when: [{ tasksDone: true }, { agent: 'argus', changed: 'src/**' }] }, { name: 'Pushed', when: { merged: true } },
  ] }))
  expect(error).toBe(null)
  const at = (over: object) => stageIndex(config.stages, facts({ hasWork: true, files: ['src/a'], ...over }))
  expect(at({})).toBe(2)
  expect(at({ agents: ['Argus'] })).toBe(3)
  expect(at({ agents: ['coder'] })).toBe(2)
  expect(at({ agents: ['argus'], files: ['openspec/x'] })).toBe(1)
  expect(at({ tasks: { done: 1, total: 1 } })).toBe(3)
  expect(at({ agents: ['argus'], isMerged: true })).toBe(4)
  expect(parseConfig('{"stages":[{"name":"a"},{"name":"b","when":{"agent":true}}]}').error).toContain("agent's name")
  expect(parseConfig('{"stages":[{"name":"a"},{"name":"b","when":[{"typo":true}]}]}').error).toContain('typo')
})

test('a finished review counts until someone else comes or something changes', () => {
  const agent = (id: string, type: string, status: string, startTime: number) => ({ id, type, status, startTime, cwd: '/w' })
  const on = (agents: object[], lastWork: number | null) => agentNamesOn('/w', ['/w'], agents, new Map(), lastWork)
  const done = agent('1', 'argus', 'completed', 100)
  expect(on([agent('1', 'argus', 'running', 100)], 500)).toEqual(['argus'])
  expect(on([done], 90)).toEqual(['argus'])
  expect(on([done], 110)).toEqual([])
  expect(on([done, agent('2', 'coder', 'running', 120)], 90)).toEqual(['coder'])
  expect(on([agent('1', 'argus', 'failed', 100)], 90)).toEqual([])
  expect(on([], null)).toEqual([])
})
