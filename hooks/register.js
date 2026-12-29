import {
  BOARD_QUERY, DEFAULTS, agentNamesOn, agentsOn, baseProblem, branchStart, clean, countTasks, findStage, groupWaiting, hasLiveAgent, isMergeStage, isSubject, lastOwnCommit,
  lastReflogTime, layout,
  parseBoard, parseConfig, parseDeclared, parseStatus, parseWorktrees, pickRelease, placeFromBrief, placeFromCalls,
  quietFor, releaseLines, stageIndex, subjectOf, taskFiles, waitingLines, withBoardDone, withoutDropped,
} from './model.js'

const NAME = 'worktree-progress'
const CONFIG = '.worktree-progress.json'
const STATUS = '.worktree-status.json'
const REFRESH_MS = 15_000
const RELEASE_MS = 30 * 60_000
const RELEASE_RETRY_MS = 5 * 60_000
const BOARD_MS = 3 * 60_000
const BOARD_PAGES = 20
const CLOSED_PAGES = 10
const AT_ONCE = 4
const STATS_KEPT = 200
const REPOS_TRIED = 20

let view = { rows: [], stages: DEFAULTS.stages, problem: 'Reading the worktrees…' }
// Agent id -> { after, place }: how far its conversation was read, and the
// worktree it was last seen in
const followed = new Map()
let running = null
// The repository last shown, for when the session moves to a directory outside it
let lastRoot = null
// The release as last read, for which setting, and when to read it again
let release = { key: null, next: 0, value: null, reading: null }
// The same for the project board
let board = { key: null, next: 0, value: null, reading: null }
// Set by each drawing, cleared by each timer tick: a closed pane reads nothing
let wasDrawn = false
// While the person's own refresh is under way
let isRefreshing = false

// Every git command only reads: no index rewritten behind another process's
// back, no monitor program started, no missing object fetched.
async function git($, cwd, args) {
  const ran = await $.process.run(
    ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { env: { GIT_NO_LAZY_FETCH: '1' } },
  )
  return ran.exitCode === 0 ? ran.stdout : null
}

async function readIfThere($, path) {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

const personalConfig = (home) => `${home}/.claude/${NAME}.json`

async function readConfig($, mainRoot, home) {
  const places = [`${mainRoot}/${CONFIG}`, ...(home ? [personalConfig(home)] : [])]
  for (const path of places) {
    const text = await readIfThere($, path)
    if (text === null) continue
    const { config, error } = parseConfig(text)
    return { config, path, problem: error && `${path}: ${error}. Using the defaults.` }
  }
  return { config: DEFAULTS, path: places[0], problem: null }
}

// The base branch, here and on the remote: a merge on either side counts. "HEAD"
// follows the main checkout, for a base whose name changes.
async function findBases($, root, setting, mainBranch) {
  if (setting === 'HEAD' && !mainBranch) return null
  const wanted = setting === 'HEAD' ? mainBranch : setting
  const head = await git($, root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  const names = wanted ? [wanted] : [head?.trim().replace(/^origin\//, ''), 'main', 'master'].filter(Boolean)
  for (const name of names) {
    const found = []
    for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
      if ((await git($, root, ['rev-parse', '--verify', '--quiet', ref])) !== null) found.push(ref)
    }
    if (found.length > 0) return { name, refs: found }
  }
  return null
}

const names = (text) => (text ?? '').split(/[\0\n]+/).filter(Boolean)

// With no base (`bases` is null), the branch's own reflog says which commits are
// its own, and nothing is ever said to be merged.
async function readWorktree($, worktree, subject, bases, config) {
  const { path, branch } = worktree
  const reflog = branch
    ? await git($, path, ['reflog', 'show', '--date=unix', '--format=%H %gd %gs', `refs/heads/${branch}`, '--'])
    : ''
  const start = bases ? null : branchStart(reflog ?? '')
  const from = bases ? bases.refs : start ? [start] : null
  const [ahead, status, committed, tracked] = await Promise.all([
    from ? git($, path, ['rev-list', '--count', 'HEAD', '--not', ...from]) : '0',
    git($, path, ['status', '--porcelain', '-z', '--untracked-files=all']),
    // The files of the commits that neither the local nor the remote base has. With
    // no base, a merge can bring in others' commits: only the branch's own line counts
    from ? git($, path, ['log', '--name-only', '--format=', '-z', ...(bases ? [] : ['--first-parent', '--no-merges']), 'HEAD', '--not', ...from]) : '',
    git($, path, ['ls-files', '-z']),
  ])
  const hasFailed = [ahead, status, committed, tracked].includes(null)
  const dirty = parseStatus(status ?? '').filter((file) => file !== STATUS)
  const isAhead = Number(ahead) > 0
  // Nothing ahead of the base is true of a new branch and of a merged one. Merged
  // needs a commit made on the branch, and that commit in the base.
  const own = bases && ahead !== null && !isAhead ? lastOwnCommit(reflog ?? '') : null
  let isInBase = false
  for (const ref of own ? bases.refs : []) {
    isInBase ||= (await git($, path, ['merge-base', '--is-ancestor', own, ref])) !== null
  }
  const isMerged = isInBase && status !== null && dirty.length === 0
  const changed = [...new Set([...names(committed), ...dirty])]
  const texts = await Promise.all(
    taskFiles(changed, names(tracked), worktree, config.tasks).map((file) => readIfThere($, `${path}/${file}`)),
  )
  const tasks = countTasks(texts.filter((text) => text !== null))
  const statusText = await readIfThere($, `${path}/${STATUS}`)
  const declared = statusText === null ? null : parseDeclared(statusText)
  const wanted = findStage(config.stages, declared?.stage)
  const notes = [
    hasFailed ? 'a git command failed' : '',
    from ? '' : 'commits not known',
    isInBase && dirty.length > 0 ? 'merged, then changed' : '',
    declared?.stage && wanted < 0 ? `unknown stage "${declared.stage}"` : '',
    wanted >= 0 && isMergeStage(config.stages[wanted]) && !isMerged ? `declared "${declared.stage}", ${bases ? 'not merged' : 'merge not known'}` : '',
    declared?.error ?? '',
  ]
  const facts = { files: changed, tasks, hasWork: isAhead || dirty.length > 0 || isMerged, isMerged }
  return {
    path,
    branch,
    hasWork: facts.hasWork,
    subject,
    facts,
    declaredStage: declared?.stage,
    tasks,
    declaredAgent: declared?.agent ?? '',
    waiting: declared?.waiting ?? '',
    note: notes.filter(Boolean).join(', '),
    isMerged,
    isLocked: worktree.isLocked,
    isMain: worktree.isMain,
    lastWork: isMerged ? null : await lastWork($, path, reflog ?? '', dirty),
    headMoved: branch ? null : lastReflogTime((await git($, path, ['reflog', 'show', '--date=unix', '--format=%H %gd %gs', 'HEAD', '--'])) ?? ''),
  }
}

// The latest work on a branch: its last commit, or a later change to a file that
// isn't committed. `null` when neither is known.
async function lastWork($, path, reflog, dirty) {
  const committed = lastReflogTime(reflog)
  const stats = await Promise.all(
    dirty.slice(0, STATS_KEPT).map((file) => $.fs.stat(`${path}/${file}`).catch(() => null)),
  )
  const times = [committed === null ? 0 : committed * 1000, ...stats.map((stat) => stat?.mtimeMs ?? 0)]
  return Math.max(...times) || null
}

// The only requests that leave the machine go through the user's own `gh`, and
// only read: GETs when a release is set, a GraphQL query when a board is.
const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }

async function getJson($, path) {
  const ran = await $.process.run(
    ['gh', 'api', '--hostname', 'github.com', '--method', 'GET', path],
    { timeoutMs: 15_000, env: GH_ENV },
  )
  if (ran.exitCode !== 0) throw new Error('gh failed')
  return JSON.parse(ran.stdout)
}

async function readRelease($, { repo, milestone }) {
  try {
    const milestones = await getJson($, `repos/${repo}/milestones?state=open&per_page=100`)
    const found = pickRelease(milestones, milestone, await $.clock.now())
    if (!found) return { problem: milestone ? `No open milestone "${milestone}" in ${repo}` : `No open milestone in ${repo}` }
    const issues = []
    for (let page = 1; issues.length < found.closed && page <= CLOSED_PAGES; page += 1) {
      const read = await getJson($, `repos/${repo}/issues?milestone=${found.number}&state=closed&per_page=100&page=${page}`)
      if (read.length === 0) break
      issues.push(...read)
    }
    return withoutDropped(found, issues)
  } catch {
    return { problem: 'Release not read: gh is missing, offline or has no access' }
  }
}

// Starts a read when the last one is old. The pane never waits for it.
async function followRelease($, wanted, everyMs) {
  const key = wanted && JSON.stringify(wanted)
  const now = await $.clock.now()
  if (release.key !== key) release = { key, next: 0, value: null, reading: null }
  if (!wanted || release.reading || now < release.next) return
  const mine = release
  mine.reading = readRelease($, wanted).then((value) => {
    if (!value.problem) value.repo = wanted.repo
    // A failed read keeps what was known, and is tried again sooner
    if (!value.problem || !mine.value || mine.value.problem) mine.value = value
    mine.next = now + (value.problem ? RELEASE_RETRY_MS : everyMs)
    mine.reading = null
    $.ui.invalidate('ui.render')
  })
}

async function readBoard($, wanted) {
  const { owner, number, field, note } = wanted
  const waiting = []
  const done = []
  let after = null
  try {
    for (let page = 0; page < BOARD_PAGES; page += 1) {
      const ran = await $.process.run(
        ['gh', 'api', 'graphql', '--hostname', 'github.com', '-f', `query=${BOARD_QUERY}`,
          '-f', `owner=${owner}`, '-F', `number=${number}`, '-f', `field=${field}`,
          '-f', `note=${note ?? ''}`, '-F', `hasNote=${note !== null}`, ...(after ? ['-f', `after=${after}`] : [])],
        { timeoutMs: 15_000, env: GH_ENV },
      )
      if (/INSUFFICIENT_SCOPES|required scopes/i.test(ran.stdout + ran.stderr)) {
        return { problem: 'Board not read: gh may not read boards. Run: gh auth refresh -s read:project' }
      }
      if (ran.exitCode !== 0 && !/NOT_FOUND/.test(ran.stdout)) throw new Error('gh failed')
      const read = parseBoard(JSON.parse(ran.stdout), wanted)
      if (read.problem) return read
      waiting.push(...read.waiting)
      done.push(...read.done)
      after = read.after
      if (!after) return { groups: groupWaiting(waiting), done: wanted.done && done, readAt: await $.clock.now() }
    }
    return { problem: `Board not read: the board has more than ${BOARD_PAGES * 100} items` }
  } catch {
    return { problem: 'Board not read: gh is missing, offline or has no access' }
  }
}

async function followBoard($, wanted) {
  const key = wanted && JSON.stringify(wanted)
  const now = await $.clock.now()
  if (board.key !== key) board = { key, next: 0, value: null, reading: null }
  if (!wanted || board.reading || now < board.next) return
  const mine = board
  mine.reading = readBoard($, wanted).then((value) => {
    // A failed read keeps the last list, with its time and the reason
    mine.value = value.problem && mine.value?.groups ? { ...mine.value, problem: value.problem } : value
    mine.next = now + BOARD_MS
    mine.reading = null
    $.ui.invalidate('ui.render')
  })
}

// Where each agent of the session works, from its own conversation. Only what is
// new since the last read is read again.
async function findPlaces($, agents, roots, subjects, home) {
  const places = new Map()
  for (const agent of agents) {
    const known = followed.get(agent.id) ?? {}
    const range = known.after ? { after: known.after } : { last: 4096 }
    const read = await $.session.messages({ agentId: agent.id, ...range }).catch(() => null)
    if (!Array.isArray(read)) {
      // A compacted conversation can lose the row: start over at the next read
      followed.set(agent.id, { place: known.place })
    } else {
      const place = placeFromCalls(read, roots, subjects, agent.cwd, home) ?? known.place ??
        placeFromBrief(read.find((message) => message.role === 'user')?.text ?? '', subjects, agent.cwd, home)
      followed.set(agent.id, { after: read.at(-1)?.uuid ?? known.after, place })
    }
    const { place } = followed.get(agent.id)
    if (place) places.set(agent.id, place)
  }
  for (const id of followed.keys()) if (!agents.some((agent) => agent.id === id)) followed.delete(id)
  return places
}

// The directory the session was started in. Unlike the current one, a `cd` in a
// command doesn't move it, and reloading the plugins doesn't lose it.
async function startOf($, cwd) {
  try {
    return (await $.session.root()) || cwd
  } catch {
    return cwd
  }
}

// The worktrees of the repository to show: the one the session was started in, else
// the one it is in, else the one shown before, else the only one just below.
async function findRepo($, cwd, home) {
  const start = await startOf($, cwd)
  const listOf = async (path) => {
    const list = await git($, path, ['worktree', 'list', '--porcelain', '-z'])
    const worktrees = list === null ? [] : parseWorktrees(list)
    return worktrees.length > 0 ? { path, worktrees } : null
  }
  for (const path of new Set([start, cwd, lastRoot])) {
    const known = path && (await listOf(path))
    if (known) return known
  }
  const none = { problem: `No git repository in ${start} or just below it, or git is older than 2.36.` }
  // Looking through a home directory is slow, and macOS asks for permissions
  if (start === home || start === '/') return none
  const ran = await $.process.run(['find', start, '-mindepth', '2', '-maxdepth', '2', '-name', '.git'], { timeoutMs: 5_000 }).catch(() => null)
  const repos = new Map()
  for (const path of names(ran?.stdout).sort().slice(0, REPOS_TRIED)) {
    const found = await listOf(path.slice(0, -'/.git'.length))
    // Several worktrees of one repository are one answer
    if (found && !repos.has(found.worktrees[0].path)) repos.set(found.worktrees[0].path, found)
  }
  const roots = [...repos.keys()]
  if (roots.length === 0) return none
  if (roots.length === 1) return repos.get(roots[0])
  const set = []
  for (const root of roots) if ((await readIfThere($, `${root}/${CONFIG}`)) !== null) set.push(root)
  return set.length === 1
    ? repos.get(set[0])
    : { problem: `Several git repositories below ${start}. Move to one, or put ${CONFIG} in only one of them.` }
}

async function readAll($) {
  try {
    const cwd = await $.session.cwd()
    const home = await $.env.get('HOME')
    const found = await findRepo($, cwd, home)
    if (found.problem) {
      view = { ...view, rows: [], problem: found.problem }
      return
    }
    const { path: root, worktrees } = found
    lastRoot = worktrees[0].path
    const roots = worktrees.map((worktree) => worktree.path)
    const { config, path: configPath, problem: configProblem } = await readConfig($, lastRoot, home)
    await followRelease($, config.release, config.board?.done ? BOARD_MS : RELEASE_MS)
    await followBoard($, config.board)
    const main = worktrees.find((worktree) => worktree.isMain)
    const bases = await findBases($, root, config.base, main?.branch)
    const problem = [configProblem, bases ? null : baseProblem(config.base, main?.branch, configPath)].filter(Boolean).join(' ') || null
    const subjects = worktrees.filter((worktree) => !bases || worktree.branch !== bases.name)
    const rows = []
    for (let i = 0; i < subjects.length; i += AT_ONCE) {
      const batch = subjects.slice(i, i + AT_ONCE)
      rows.push(...(await Promise.all(
        batch.map((worktree) => readWorktree($, worktree, subjectOf(worktree, subjects), bases, config)),
      )))
    }
    const agents = await $.agent.list()
    const places = await findPlaces($, agents, roots, subjects, home)
    const now = await $.clock.now()
    for (const row of rows) {
      const isBusy = hasLiveAgent(row.path, roots, agents, places)
      // On no branch, a checkout is how new work arrives
      const changedAt = Math.max(row.lastWork ?? 0, (row.headMoved ?? 0) * 1000) || null
      row.facts.agents = agentNamesOn(row.path, roots, agents, places, changedAt)
      row.index = stageIndex(config.stages, row.facts, row.declaredStage)
      row.agent = agentsOn(row.path, roots, agents, places, row.declaredAgent)
      row.quiet = isBusy ? '' : quietFor(row.lastWork, now, config.quietAfterHours)
      row.isRemovable = row.isMerged && !row.isLocked && !isBusy
    }
    view = { rows: rows.filter((row) => isShown(row, bases !== null)), stages: config.stages, problem }
  } catch (error) {
    view = { ...view, problem: `Could not refresh: ${error?.message ?? error}` }
  }
}

// With no base, a linked worktree always shows: nothing tells a tool's copy from a
// subject. The main checkout, often on the base itself, shows only if it is in use.
const isShown = (row, hasBase) =>
  hasBase ? isSubject(row) : !row.isMain || row.hasWork || Boolean(row.agent || row.waiting) || row.index > 0

const shownRelease = () => withBoardDone(release.value, release.value?.repo, board.value?.done)

// One read at a time: whoever asks during one waits for it.
function refresh($) {
  running ??= readAll($).finally(() => {
    running = null
  })
  return running
}

// What the button does: everything again now, the release and the board too, though
// their turn hasn't come. A press during one does nothing.
async function refreshAll($) {
  if (isRefreshing) return
  isRefreshing = true
  $.ui.invalidate('ui.render')
  try {
    // One that started before the press may have read too early
    await running
    release.next = 0
    board.next = 0
    await refresh($)
    await Promise.all([release.reading, board.reading])
  } finally {
    isRefreshing = false
    $.ui.invalidate('ui.render')
  }
}

// Opens the pane with the session when the person's own settings say so. Those of a
// repository don't count here: a clone must not open anything by itself. Nobody asked
// at this moment, so it takes neither the keyboard nor Escape.
async function openAtStart($) {
  try {
    const home = await $.env.get('HOME')
    const text = home ? await readIfThere($, personalConfig(home)) : null
    if (text === null || !parseConfig(text).config.openAtStart) return
    // Still there after the plugins were reloaded
    if ((await $.ui.panes()).some((pane) => pane.id === NAME)) return
    await $.ui.open({ id: NAME, title: 'Worktrees', columns: 90 })
    await refresh($)
    $.ui.invalidate('ui.render')
  } catch {
    // The command still opens it
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    $.clock.every(REFRESH_MS, async () => {
      if (!wasDrawn) return
      wasDrawn = false
      await refresh($)
      $.ui.invalidate('ui.render')
    })
    await $.command.register({
      name: NAME,
      description: 'Show where each worktree stands',
      argumentHint: '[text]',
      immediate: true,
    })
    const started = await next(e)
    // Not waited for: the session starts at once. Without a terminal, nothing opens
    if (e.isInteractive) openAtStart($)
    return started
  })

  on('command.run', { command: NAME }, async ($, e) => {
    const surfaces = await $.session.surfaces()
    if (e.args.trim() === 'text' || surfaces.length === 0) {
      await refresh($)
      await Promise.all([release.reading, board.reading])
      const lines = [...waitingLines(board.value, 200, await $.clock.now()), ...releaseLines(shownRelease(), 200), ...layout(view.rows, view.stages, 200)].map((line) => line.text.trimEnd())
      return { text: [view.problem && clean(view.problem, 400), ...(view.problem && view.rows.length === 0 ? [] : ['', ...lines])].filter((l) => l !== null).join('\n') }
    }
    await $.ui.open({ id: NAME, title: 'Worktrees', focus: true, closeOnEscape: true, columns: 90 })
    await refresh($)
    $.ui.invalidate('ui.render')
    return {}
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== NAME) return next(e)
    wasDrawn = true
    const { Box, Button, Text } = $.ui.resolve(e)
    const columns = e.props.bodyColumns
    const lines = [
      ...waitingLines(board.value, columns, await $.clock.now()),
      ...releaseLines(shownRelease(), columns),
      ...(view.problem && view.rows.length === 0 ? [] : layout(view.rows, view.stages, columns)),
    ]
    const look = { dim: { dimColor: true }, waiting: { color: 'yellow' }, done: { color: 'green' }, normal: {}, release: { bold: true } }
    return Box({
      flexDirection: 'column',
      children: [
        Box({
          children: [Button({
            key: 'refresh',
            label: isRefreshing ? '↻ Refreshing…' : '↻ Refresh',
            hotkey: 'r',
            plain: true,
            dimColor: true,
            onPress: () => refreshAll($),
          })],
        }),
        Text({ children: [' '] }),
        ...(view.problem ? [Text({ color: 'yellow', wrap: 'wrap', children: [clean(view.problem, 400)] })] : []),
        ...lines.map((line) => Text({ ...look[line.tone], wrap: 'truncate-end', children: [line.text] })),
      ],
    })
  })
}
