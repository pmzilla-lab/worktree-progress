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
  let isDone = false
  on('session.start', () => ({ cwd: '/r' }))
  on('session.cwd', () => ({ value: '/r' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('command.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [{ id: '1', type: 'reviewer', status: 'running', cwd: '/r', startTime: 1, description: '' }] }))
  // The agent worked before the pane was opened: its conversation still says where
  on('session.messages', ($, e) => ({
    value: e.after ? [] : [{ role: 'assistant', text: '', uuid: 'u1', toolUses: [{ tool: 'Read', input: { file_path: '/wt/cart/a.js' } }] }],
  }))
  on('process.run', ($, e) => {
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
  on('fs.read', ($, e) => (e.path.endsWith('/wt/cart/tasks.md')
    ? { value: isDone ? '- [x] a\n- [x] b' : '- [x] a\n- [ ] b' }
    : { deny: 'ENOENT' }))

  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/r' })
  await $.command.run({ command: 'worktree-progress', args: '' })

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /^cart +In progress +reviewer +███░+ +1\/3 +tasks 1\/2/ })).toBeDefined()

  isDone = true
  await clock.advance(15_000)
  expect(await ui.find({ type: 'Text', text: /^cart +Tasks done .*2\/3 +tasks 2\/2/ })).toBeDefined()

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
