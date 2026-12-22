import {
  DEFAULTS, agentsOn, countTasks, lastWorktrees, layout, matches, ownFiles, parseConfig, parseDeclared,
  parseStatus, parseWorktrees, placeOfCall, stageIndex, subjectOf,
} from './model.js'

const NAME = 'worktree-progress'
const CONFIG = '.worktree-progress.json'
const STATUS = '.worktree-status.json'
const REFRESH_MS = 15_000
const AT_ONCE = 4

let view = { rows: [], stages: DEFAULTS.stages, problem: 'Reading the worktrees…' }
// Agent id -> its latest tool calls, newest first: only what says where it acted
const calls = new Map()
const CALLS_KEPT = 30
let isRefreshing = false
// Set by each drawing, cleared by each timer tick: a closed pane reads nothing
let wasDrawn = false

// Every git command only reads. --no-optional-locks keeps `git status` from
// rewriting the index behind another process's back.
async function git($, cwd, args) {
  const ran = await $.process.run(['git', '--no-optional-locks', '-C', cwd, ...args])
  return ran.exitCode === 0 ? ran.stdout : null
}

async function readIfThere($, path) {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

async function readConfig($, mainRoot) {
  const home = await $.env.get('HOME')
  const places = [`${mainRoot}/${CONFIG}`, ...(home ? [`${home}/.claude/${NAME}.json`] : [])]
  for (const path of places) {
    const text = await readIfThere($, path)
    if (text === null) continue
    const { config, error } = parseConfig(text)
    return { config, problem: error && `${path}: ${error}. Using the defaults.` }
  }
  return { config: DEFAULTS, problem: null }
}

// The base branch, here and on the remote: a merge on either side counts.
async function findBases($, root, wanted) {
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

async function readWorktree($, worktree, bases, config) {
  const { path, branch } = worktree
  const subject = subjectOf(worktree)
  const [ahead, reflog, status, tracked] = await Promise.all([
    git($, path, ['rev-list', '--count', 'HEAD', '--not', ...bases.refs]),
    branch ? git($, path, ['reflog', 'show', '--format=%gs', `refs/heads/${branch}`, '--']) : null,
    git($, path, ['status', '--porcelain', '-z', '--untracked-files=all']),
    git($, path, ['ls-files', '-z']),
  ])
  const isAhead = Number(ahead) > 0
  // A new branch and a merged one both have nothing ahead of the base. Only the
  // merged one has commits of its own in its reflog.
  const isMerged = ahead !== null && !isAhead && /^commit/m.test(reflog ?? '')
  const dirty = parseStatus(status ?? '').filter((file) => file !== STATUS)
  const committed = isAhead
    ? await git($, path, ['diff', '--name-only', '-z', `${bases.refs.at(-1)}...HEAD`])
    : null
  const changed = [...(committed ?? '').split('\0').filter(Boolean), ...dirty]
  const files = ownFiles(changed, (tracked ?? '').split('\0').filter(Boolean), subject)
  const texts = await Promise.all(
    files.filter((file) => matches(file, config.tasks)).map((file) => readIfThere($, `${path}/${file}`)),
  )
  const tasks = countTasks(texts.filter((text) => text !== null))
  const statusText = await readIfThere($, `${path}/${STATUS}`)
  const declared = statusText === null ? null : parseDeclared(statusText)
  const isUnknown = declared?.stage && !config.stages.some((s) => s.name.toLowerCase() === declared.stage.toLowerCase())
  return {
    path,
    subject,
    index: stageIndex(config.stages, { files, tasks, hasWork: isAhead || dirty.length > 0 || isMerged, isMerged }, declared?.stage),
    tasks,
    declaredAgent: declared?.agent ?? '',
    waiting: declared?.waiting ?? '',
    note: status === null ? 'git status failed' : isUnknown ? `unknown stage "${declared.stage}"` : (declared?.error ?? ''),
  }
}

async function refresh($) {
  if (isRefreshing) return
  isRefreshing = true
  try {
    const cwd = await $.session.cwd()
    const list = await git($, cwd, ['worktree', 'list', '--porcelain', '-z'])
    if (list === null) {
      view = { ...view, rows: [], problem: 'Not a git repository, or git is older than 2.36.' }
      return
    }
    const worktrees = parseWorktrees(list)
    const roots = worktrees.map((worktree) => worktree.path)
    const { config, problem } = await readConfig($, roots[0] ?? cwd)
    const bases = await findBases($, cwd, config.base)
    if (bases === null) {
      view = { rows: [], stages: config.stages, problem: `Base branch not found. Set "base" in ${CONFIG}.` }
      return
    }
    const subjects = worktrees.filter((worktree) => worktree.branch !== bases.name)
    const rows = []
    for (let i = 0; i < subjects.length; i += AT_ONCE) {
      const batch = subjects.slice(i, i + AT_ONCE)
      rows.push(...(await Promise.all(batch.map((worktree) => readWorktree($, worktree, bases, config)))))
    }
    const agents = await $.agent.list()
    const lastSeen = lastWorktrees(calls, roots, subjects.map((worktree) => worktree.path))
    for (const row of rows) row.agent = agentsOn(row.path, roots, agents, lastSeen, row.declaredAgent)
    view = { rows, stages: config.stages, problem }
  } catch (error) {
    view = { ...view, problem: `Could not refresh: ${error?.message ?? error}` }
  } finally {
    isRefreshing = false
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
    return next(e)
  })

  // Runs after a tool call has finished: it can neither approve nor block one
  on('classic.PostToolUse', async ($, e, next) => {
    if (e.agent_id) {
      const kept = calls.get(e.agent_id) ?? []
      calls.set(e.agent_id, [placeOfCall(e.tool_input, e.cwd), ...kept].slice(0, CALLS_KEPT))
    }
    return next(e)
  })

  on('command.run', { command: NAME }, async ($, e) => {
    const surfaces = await $.session.surfaces()
    if (e.args.trim() === 'text' || surfaces.length === 0) {
      await refresh($)
      const lines = layout(view.rows, view.stages, 200).map((line) => line.text.trimEnd())
      return { text: [view.problem, ...(view.problem && view.rows.length === 0 ? [] : ['', ...lines])].filter((l) => l !== null).join('\n') }
    }
    await $.ui.open({ id: NAME, title: 'Worktrees', focus: true, closeOnEscape: true, columns: 90 })
    await refresh($)
    $.ui.invalidate('ui.render')
    return {}
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== NAME) return next(e)
    wasDrawn = true
    const { Box, Text } = $.ui.resolve(e)
    const lines = view.problem && view.rows.length === 0 ? [] : layout(view.rows, view.stages, e.props.bodyColumns)
    const look = { dim: { dimColor: true }, waiting: { color: 'yellow' }, done: { color: 'green' }, normal: {} }
    return Box({
      flexDirection: 'column',
      children: [
        ...(view.problem ? [Text({ color: 'yellow', wrap: 'wrap', children: [view.problem] })] : []),
        ...lines.map((line) => Text({ ...look[line.tone], wrap: 'truncate-end', children: [line.text] })),
      ],
    })
  })
}
