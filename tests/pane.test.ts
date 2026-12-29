import { expect, mock, test } from 'claude-code/testing'

const LIST = 'worktree /r\0HEAD a\0branch refs/heads/main\0\0worktree /wt/cart\0HEAD b\0branch refs/heads/feat/cart\0\0'
const PANE = {
  plugin: 'worktree-progress',
  component: 'Pane',
  requestId: 'worktree-progress',
  surface: 'terminal',
  viewport: { columns: 200, rows: 40 },
  props: { title: 'Worktrees', isFocused: true, bodyColumns: 120, placement: 'inline', scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

test('the pane shows the subject, refreshes while open and rests once closed', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  const argvs: string[][] = []
  const ghCalls: string[][] = []
  const boardCalls: string[][] = []
  const boardOf = (titles: string[], hasNextPage = false) => ({ value: { exitCode: 0, stderr: '', stdout: JSON.stringify({ data: { repositoryOwner: { projectV2: {
    field: { options: [{ name: 'Mine' }] },
    items: { pageInfo: { hasNextPage, endCursor: 'c' }, nodes: titles.map((title) => ({ content: { title, closed: false }, status: { name: 'Mine', updatedAt: '2020-01-05T12:00:00Z' } })) },
  } } } }) } })
  let boardAnswer: any = boardOf(['Pick a colour'])
  let isDone = false
  let isOffline = false
  on('session.start', () => ({ cwd: '/r' }))
  on('session.cwd', () => ({ value: '/r' }))
  on('session.root', () => ({ value: '/r' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [{ id: '1', type: 'reviewer', status: 'running', cwd: '/r', startTime: 1, description: '' }] }))
  // The agent worked before the pane was opened: its conversation still says where
  on('session.messages', ($, e) => ({
    value: e.after ? [] : [{ role: 'assistant', text: '', uuid: 'u1', toolUses: [{ tool: 'Read', input: { file_path: '/wt/cart/a.js' } }] }],
  }))
  on('process.run', ($, e) => {
    if (e.argv[0] === 'gh') {
      if (e.argv[2] === 'graphql') {
        boardCalls.push([...e.argv])
        return boardAnswer
      }
      ghCalls.push([...e.argv])
      return isOffline
        ? { deny: 'ENOENT' }
        : { value: { exitCode: 0, stdout: e.argv[6].includes('/issues?')
          ? '[{"state_reason":"completed"},{"state_reason":null},{"state_reason":"completed"},{"state_reason":"not_planned"}]'
          : '[{"number":3,"title":"01 Aspen","open_issues":1,"closed_issues":4,"due_on":null}]', stderr: '' } }
    }
    argvs.push([...e.argv])
    const args = e.argv.slice(6).join(' ')
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } })
    if (args.startsWith('worktree list')) return answer(LIST)
    if (args.startsWith('symbolic-ref')) return answer('', 1)
    if (args.startsWith('rev-parse')) return answer('a', args.endsWith('refs/heads/main') ? 0 : 1)
    if (args.startsWith('rev-list')) return answer('2\n')
    if (args.startsWith('log')) return answer('tasks.md\0')
    return answer('')
  })
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path.endsWith('/wt/cart/tasks.md')
    ? { value: isDone ? '- [x] a\n- [x] b' : '- [x] a\n- [ ] b' }
    : e.path === '/r/.worktree-progress.json' ? { value: '{"release":{"repo":"a/b"},"board":{"project":"a/1","waiting":"Mine"}}' } : { deny: 'ENOENT' }))

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/r' })
  await $.command.run({ command: 'worktree-progress', args: '' })

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /^cart +In progress +reviewer +███░+ +1\/3 +tasks 1\/2/ })).toBeDefined()

  isDone = true
  await clock.advance(15_000)
  expect(await ui.find({ type: 'Text', text: /^cart +Tasks done .*2\/3 +tasks 2\/2/ })).toBeDefined()

  // The board is read every 3 minutes, and only queried
  const waits = (text: RegExp) => ui.find({ type: 'Text', text })
  expect(await waits(/^Waiting for you \(1\)/)).toBeDefined()
  expect(await waits(/^ +Pick a colour +since 5 Jan/)).toBeDefined()
  expect(boardCalls).toHaveLength(1)
  boardAnswer = { value: { exitCode: 1, stdout: '{"errors":[{"type":"INSUFFICIENT_SCOPES"}]}', stderr: '' } }
  await clock.advance(3 * 60_000)
  expect(await waits(/as of .*gh auth refresh -s read:project/)).toBeDefined()
  expect(await waits(/^ +Pick a colour/)).toBeDefined()
  boardAnswer = boardOf([])
  await clock.advance(3 * 60_000)
  expect(await waits(/^Waiting/)).toBeUndefined()
  expect(boardCalls).toHaveLength(3)
  for (const call of boardCalls) {
    expect(call.slice(0, 5)).toEqual(['gh', 'api', 'graphql', '--hostname', 'github.com'])
    expect(call[6].startsWith('query=query(')).toBe(true)
  }

  // The release is read every 30 minutes, and a failed read keeps the last one
  expect(await ui.find({ type: 'Text', text: /^Aspen .*75% +3\/4 closed/ })).toBeDefined()
  isOffline = true
  await clock.advance(23 * 60_000)
  expect(ghCalls).toHaveLength(2)
  expect(ghCalls[1][6]).toBe('repos/a/b/issues?milestone=3&state=closed&per_page=100&page=1')
  await clock.advance(60_000)
  expect(ghCalls).toHaveLength(3)
  expect(await ui.find({ type: 'Text', text: /^Aspen / })).toBeDefined()
  for (const call of ghCalls) expect(call.slice(0, 6)).toEqual(['gh', 'api', '--hostname', 'github.com', '--method', 'GET'])

  await ui.unmount()
  await clock.advance(15_000)
  const before = argvs.length
  await clock.advance(60_000)
  expect(argvs.length).toBe(before)

  // Only git, and only commands that read
  const reads = ['worktree list', 'symbolic-ref --short', 'rev-parse --verify', 'rev-list --count', 'reflog show', 'status --porcelain', 'ls-files -z', 'log --name-only']
  for (const argv of argvs) {
    expect(argv.slice(0, 5)).toEqual(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C'])
    expect(reads).toContain(argv.slice(6, 8).join(' '))
  }
})

test('with no base branch, worktrees and agents still show, and nothing is merged or to remove', async ($, on) => {
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  const list = [
    'worktree /r\0HEAD a\0branch refs/heads/trunk', 'worktree /wt/cart\0HEAD b\0branch refs/heads/feat/cart',
    'worktree /wt/idle\0HEAD a\0branch refs/heads/feat/idle', 'worktree /wt/copy\0HEAD a\0detached',
  ].join('\0\0') + '\0\0'
  const argvs: string[] = []
  on('session.cwd', () => ({ value: '/r' }))
  on('session.root', () => ({ value: '/r' }))
  on('session.surfaces', () => ({ value: [] }))
  on('agent.list', () => ({ value: [{ id: '1', type: 'coder', status: 'running', cwd: '/wt/cart', startTime: 1, description: '' }] }))
  on('session.messages', () => ({ value: [] }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/r/.worktree-progress.json' ? { value: '{"base":"main"}' } : { deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    const args = e.argv.slice(6).join(' ')
    argvs.push(args)
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } })
    if (args.startsWith('worktree list')) return answer(list)
    if (args.startsWith('symbolic-ref') || args.startsWith('rev-parse')) return answer('', 1)
    if (args.startsWith('reflog')) {
      return answer(args.includes('feat/cart') ? 'bbb x@{5} commit: work\naaa x@{5} branch: Created from trunk' : 'aaa x@{5} branch: Created from trunk')
    }
    if (args.startsWith('rev-list')) return answer(e.argv[5] === '/wt/cart' ? '1\n' : '0\n')
    return answer('')
  })

  const { text } = await $.command.run({ command: 'worktree-progress', args: 'text' })
  expect(text).toMatch(/Base branch "main" not found.*\{ "base": "trunk" \}/)
  expect(text).toMatch(/\ncart +In progress +coder/)
  expect(text).toMatch(/\nidle +To do/)
  expect(text).toMatch(/\ncopy +To do .*\(commits not known\)/)
  expect(text).not.toMatch(/\ntrunk|Merged|to remove/)
  expect(argvs.some((args) => args.startsWith('merge-base'))).toBe(false)
})

test('out of a repository, the pane finds the one just below, keeps it, and says which directory has none', async ($, on) => {
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  let cwd = '/home/me'
  let root = '/home/me'
  let below = ['/w/app', '/w/app-copy']
  let gone = false
  const finds: string[] = []
  on('session.cwd', () => ({ value: cwd }))
  on('session.root', () => ({ value: root }))
  on('session.surfaces', () => ({ value: [] }))
  on('agent.list', () => ({ value: [] }))
  on('session.messages', () => ({ value: [] }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/w/app/.worktree-progress.json' ? { value: '{}' } : { deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } })
    if (e.argv[0] === 'find') {
      finds.push(e.argv[1])
      return answer(below.map((path) => `${path}/.git\n`).join(''))
    }
    const at = e.argv[5]
    const args = e.argv.slice(6).join(' ')
    if (args.startsWith('worktree list')) {
      // Fails once, as a removed directory would
      if (gone && at === '/w/app') {
        gone = false
        return answer('', 128)
      }
      if (at === '/w/app' || at === '/w/app-copy') return answer('worktree /w/app\0HEAD a\0branch refs/heads/main\0\0worktree /w/app-copy\0HEAD b\0branch refs/heads/feat/cart\0\0')
      if (at === '/w/zoo') return answer('worktree /w/zoo\0HEAD a\0branch refs/heads/main\0\0')
      return answer('', 128)
    }
    if (args.startsWith('symbolic-ref')) return answer('', 1)
    return answer(args.startsWith('rev-list') ? '1\n' : '')
  })
  const show = async () => (await $.command.run({ command: 'worktree-progress', args: 'text' })).text

  // The home directory is never searched. An earlier test's repository is gone
  expect(await show()).toMatch(/No git repository in \/home\/me /)
  expect(finds).toHaveLength(0)

  // Started in a repository, then moved out of any: right from the first read
  root = '/w/app'
  cwd = '/notes'
  expect(await show()).toMatch(/\ncart +In progress/)
  // Moved into another repository: still the one it was started in
  cwd = '/w/zoo'
  expect(await show()).toMatch(/\ncart +In progress/)
  expect(finds).toHaveLength(0)

  // Started just above, and the one shown before no longer answers
  root = '/w'
  cwd = '/w'
  gone = true
  // Two worktrees of one repository are one repository; a set one wins over others
  below = ['/w/zoo', '/w/app', '/w/app-copy']
  expect(await show()).toMatch(/\ncart +In progress/)
  expect(finds).toEqual(['/w'])

  cwd = '/elsewhere'
  expect(await show()).toMatch(/\ncart +In progress/)
  expect(finds).toHaveLength(1)
})

test('the base "HEAD" follows the main checkout from one branch to the next', async ($, on) => {
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  let branch = 'branch refs/heads/version-1'
  on('session.cwd', () => ({ value: '/r' }))
  on('session.root', () => ({ value: '/r' }))
  on('session.surfaces', () => ({ value: [] }))
  on('agent.list', () => ({ value: [] }))
  on('session.messages', () => ({ value: [] }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/r/.worktree-progress.json' ? { value: '{"base":"HEAD"}' } : { deny: 'ENOENT' }))
  on('process.run', ($, e) => {
    const args = e.argv.slice(6).join(' ')
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } })
    if (args.startsWith('worktree list')) return answer(`worktree /r\0HEAD a\0${branch}\0\0worktree /wt/cart\0HEAD b\0branch refs/heads/feat/cart\0\0`)
    if (args.startsWith('symbolic-ref')) return answer('', 1)
    if (args.startsWith('rev-parse')) return answer('a', args.includes('refs/heads/version-') ? 0 : 1)
    // Ahead of the first version, in the second
    if (args.startsWith('rev-list')) return answer(args.endsWith('version-1') ? '1\n' : '0\n')
    if (args.startsWith('reflog')) return answer('bbb x@{5} commit: work\naaa x@{5} branch: Created from version-1')
    return answer('')
  })
  const show = async () => (await $.command.run({ command: 'worktree-progress', args: 'text' })).text

  expect(await show()).toMatch(/^\nSubject.*\ncart +In progress/)
  branch = 'branch refs/heads/version-2'
  expect(await show()).toMatch(/\ncart +Merged/)
  branch = 'detached'
  expect(await show()).toMatch(/^Base branch "HEAD" not found/)
})

test('the refresh button reads the board and the release at once, one read at a time', async ($, on) => {
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  const calls = { git: 0, board: 0, release: 0 }
  const held: (() => void)[] = []
  let isHeld = false
  on('session.cwd', () => ({ value: '/r' }))
  on('session.root', () => ({ value: '/r' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [] }))
  on('session.messages', () => ({ value: [] }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.read', ($, e) => (e.path === '/r/.worktree-progress.json'
    ? { value: '{"release":{"repo":"b/c"},"board":{"project":"b/1","waiting":"Mine"}}' } : { deny: 'ENOENT' }))
  on('process.run', async ($, e) => {
    const answer = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '' } })
    if (e.argv[0] === 'gh') {
      if (isHeld) await new Promise<void>((resolve) => { held.push(resolve) })
      if (e.argv[2] !== 'graphql') {
        calls.release += 1
        return answer('[{"number":3,"title":"Aspen","open_issues":1,"closed_issues":0,"due_on":null}]')
      }
      calls.board += 1
      return { deny: 'ENOENT' }
    }
    const args = e.argv.slice(6).join(' ')
    if (args.startsWith('worktree list')) {
      calls.git += 1
      return answer(LIST)
    }
    if (args.startsWith('symbolic-ref')) return answer('', 1)
    return answer('')
  })

  await $.command.run({ command: 'worktree-progress', args: '' })
  const ui = await $.ui.mount(PANE)
  const label = async (text: RegExp) => ui.find({ type: 'Button', text })
  expect(await label(/↻ Refresh$/)).toBeDefined()
  const before = { ...calls }

  isHeld = true
  const first = ui.press({ key: 'refresh' })
  await ui.press({ key: 'refresh' })
  expect(await label(/Refreshing/)).toBeDefined()
  isHeld = false
  while (calls.board + calls.release < before.board + before.release + 2) {
    held.splice(0).forEach((resolve) => resolve())
    await Promise.resolve()
  }
  await first
  expect(calls).toEqual({ git: before.git + 1, board: before.board + 1, release: before.release + 1 })
  expect(await label(/↻ Refresh$/)).toBeDefined()
})

test('the pane opens with the session only when the personal settings say so', async ($, on) => {
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  const files: Record<string, string> = {}
  let opened: any[] = []
  let panes: any[] = []
  let isRefused = false
  on('session.start', () => ({ cwd: '/r' }))
  on('session.cwd', () => ({ value: '/r' }))
  on('session.root', () => ({ value: '/r' }))
  on('command.register', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('ui.panes', () => ({ value: panes }))
  on('ui.open', ($, e) => {
    opened.push(e)
    return isRefused ? { deny: 'held' } : { value: { isPlaced: true } }
  })
  on('fs.read', ($, e) => (e.path in files ? { value: files[e.path] } : { deny: 'ENOENT' }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: '' } }))
  const start = async (isInteractive = true) => {
    opened = []
    await $.session.start({ surface: isInteractive ? 'terminal' : null, isInteractive, cwd: '/r' })
    // The start doesn't wait for the pane
    for (let i = 0; i < 200; i += 1) await Promise.resolve()
    return opened.length
  }
  const mine = '/home/me/.claude/worktree-progress.json'

  expect(await start()).toBe(0)
  // A repository can't ask for it
  files['/r/.worktree-progress.json'] = '{"openAtStart":true}'
  expect(await start()).toBe(0)
  files[mine] = '{"openAtStart":false}'
  expect(await start()).toBe(0)
  files[mine] = '{"openAtStart":"yes"}'
  expect(await start()).toBe(0)

  // The repository's own settings don't turn it off either
  files['/r/.worktree-progress.json'] = '{}'
  files[mine] = '{"openAtStart":true}'
  expect(await start()).toBe(1)
  expect(opened[0].id).toBe('worktree-progress')
  expect(opened[0].focus).toBeUndefined()
  expect(opened[0].closeOnEscape).toBeUndefined()

  // Nobody at a terminal, already open, or refused: the session starts all the same
  expect(await start(false)).toBe(0)
  panes = [{ id: 'worktree-progress' }]
  expect(await start()).toBe(0)
  panes = []
  isRefused = true
  expect(await start()).toBe(1)
})
