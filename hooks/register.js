import {
  DEFAULTS, agentsOn, clean, countTasks, findStage, lastOwnCommit, layout, parseConfig,
  parseDeclared, parseStatus, parseWorktrees, placeFromBrief, placeFromCalls, stageIndex, subjectOf,
  taskFiles,
} from './model.js'

const NAME = 'worktree-progress'
const CONFIG = '.worktree-progress.json'
const STATUS = '.worktree-status.json'
const REFRESH_MS = 15_000
const AT_ONCE = 4

let view = { rows: [], stages: DEFAULTS.stages, problem: 'Reading the worktrees…' }
// Agent id -> { after, place }: how far its conversation was read, and the
// worktree it was last seen in
const followed = new Map()
let running = null
// Set by each drawing, cleared by each timer tick: a closed pane reads nothing
let wasDrawn = false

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

async function readConfig($, mainRoot, home) {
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

const names = (text) => (text ?? '').split(/[\0\n]+/).filter(Boolean)

async function readWorktree($, worktree, subject, bases, config) {
  const { path, branch } = worktree
  const [ahead, reflog, status, committed, tracked] = await Promise.all([
    git($, path, ['rev-list', '--count', 'HEAD', '--not', ...bases.refs]),
    branch ? git($, path, ['reflog', 'show', '--format=%H %gs', `refs/heads/${branch}`, '--']) : '',
    git($, path, ['status', '--porcelain', '-z', '--untracked-files=all']),
    // The files of the commits that neither the local nor the remote base has
    git($, path, ['log', '--name-only', '--format=', '-z', 'HEAD', '--not', ...bases.refs]),
    git($, path, ['ls-files', '-z']),
  ])
  const hasFailed = [ahead, status, committed, tracked].includes(null)
  const dirty = parseStatus(status ?? '').filter((file) => file !== STATUS)
  const isAhead = Number(ahead) > 0
  // Nothing ahead of the base is true of a new branch and of a merged one. Merged
  // needs a commit made on the branch, and that commit in the base.
  const own = ahead !== null && !isAhead ? lastOwnCommit(reflog ?? '') : null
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
    isInBase && dirty.length > 0 ? 'merged, then changed' : '',
    declared?.stage && wanted < 0 ? `unknown stage "${declared.stage}"` : '',
    wanted >= 0 && config.stages[wanted].when?.merged && !isMerged ? `declared "${declared.stage}", not merged` : '',
    declared?.error ?? '',
  ]
  const facts = { files: changed, tasks, hasWork: isAhead || dirty.length > 0 || isMerged, isMerged }
  return {
    path,
    subject,
    index: stageIndex(config.stages, facts, declared?.stage),
    tasks,
    declaredAgent: declared?.agent ?? '',
    waiting: declared?.waiting ?? '',
    note: notes.filter(Boolean).join(', '),
  }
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

async function readAll($) {
  try {
    const cwd = await $.session.cwd()
    const home = await $.env.get('HOME')
    const list = await git($, cwd, ['worktree', 'list', '--porcelain', '-z'])
    if (list === null) {
      view = { ...view, rows: [], problem: 'Not a git repository, or git is older than 2.36.' }
      return
    }
    const worktrees = parseWorktrees(list)
    const roots = worktrees.map((worktree) => worktree.path)
    const { config, problem } = await readConfig($, roots[0] ?? cwd, home)
    const bases = await findBases($, cwd, config.base)
    if (bases === null) {
      view = { rows: [], stages: config.stages, problem: `Base branch not found. Set "base" in ${CONFIG}.` }
      return
    }
    const subjects = worktrees.filter((worktree) => worktree.branch !== bases.name)
    const rows = []
    for (let i = 0; i < subjects.length; i += AT_ONCE) {
      const batch = subjects.slice(i, i + AT_ONCE)
      rows.push(...(await Promise.all(
        batch.map((worktree) => readWorktree($, worktree, subjectOf(worktree, subjects), bases, config)),
      )))
    }
    const agents = await $.agent.list()
    const places = await findPlaces($, agents, roots, subjects, home)
    for (const row of rows) row.agent = agentsOn(row.path, roots, agents, places, row.declaredAgent)
    view = { rows, stages: config.stages, problem }
  } catch (error) {
    view = { ...view, problem: `Could not refresh: ${error?.message ?? error}` }
  }
}

// One read at a time: whoever asks during one waits for it.
function refresh($) {
  running ??= readAll($).finally(() => {
    running = null
  })
  return running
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

  on('command.run', { command: NAME }, async ($, e) => {
    const surfaces = await $.session.surfaces()
    if (e.args.trim() === 'text' || surfaces.length === 0) {
      await refresh($)
      const lines = layout(view.rows, view.stages, 200).map((line) => line.text.trimEnd())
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
    const { Box, Text } = $.ui.resolve(e)
    const lines = view.problem && view.rows.length === 0 ? [] : layout(view.rows, view.stages, e.props.bodyColumns)
    const look = { dim: { dimColor: true }, waiting: { color: 'yellow' }, done: { color: 'green' }, normal: {} }
    return Box({
      flexDirection: 'column',
      children: [
        ...(view.problem ? [Text({ color: 'yellow', wrap: 'wrap', children: [clean(view.problem, 400)] })] : []),
        ...lines.map((line) => Text({ ...look[line.tone], wrap: 'truncate-end', children: [line.text] })),
      ],
    })
  })
}
