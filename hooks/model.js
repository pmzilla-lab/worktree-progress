// Plain functions: no access to files, processes or the interface.

export const DEFAULTS = {
  base: null,
  tasks: ['tasks.md', 'TODO.md', 'openspec/changes/*/tasks.md', 'specs/*/tasks.md'],
  stages: [
    { name: 'To do' },
    { name: 'In progress', when: { work: true } },
    { name: 'Tasks done', when: { tasksDone: true } },
    { name: 'Merged', when: { merged: true } },
  ],
}

const CONDITIONS = ['changed', 'work', 'tasksDone', 'merged']
const isText = (value) => typeof value === 'string' && value.trim() !== ''

// Returns { config, error }. A broken file never hides the pane: the defaults
// apply, and the error is shown.
export function parseConfig(text) {
  try {
    const raw = JSON.parse(text)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object')
    const config = { ...DEFAULTS }
    if (raw.base !== undefined) {
      if (!isText(raw.base) || raw.base.startsWith('-')) throw new Error('"base" must be a branch name')
      config.base = raw.base
    }
    if (raw.tasks !== undefined) {
      if (!Array.isArray(raw.tasks) || !raw.tasks.every(isText)) throw new Error('"tasks" must be a list of paths')
      config.tasks = raw.tasks
    }
    if (raw.stages !== undefined) {
      if (!Array.isArray(raw.stages) || raw.stages.length < 2) throw new Error('"stages" needs at least two stages')
      for (const stage of raw.stages) {
        if (!isText(stage?.name)) throw new Error('every stage needs a "name"')
        for (const [key, value] of Object.entries(stage.when ?? {})) {
          if (!CONDITIONS.includes(key)) throw new Error(`unknown condition "${key}" in stage "${stage.name}"`)
          if (key === 'changed' ? !isText(value) : value !== true) {
            throw new Error(`"${key}" in stage "${stage.name}" must be ${key === 'changed' ? 'a path' : 'true'}`)
          }
        }
      }
      config.stages = raw.stages
    }
    return { config, error: null }
  } catch (error) {
    return { config: DEFAULTS, error: error.message }
  }
}

// Reads `git worktree list --porcelain -z`.
export function parseWorktrees(text) {
  return text
    .split('\0\0')
    .map((block) => {
      const entry = {}
      for (const line of block.split('\0')) {
        const cut = line.indexOf(' ')
        if (line) entry[cut < 0 ? line : line.slice(0, cut)] = cut < 0 ? true : line.slice(cut + 1)
      }
      return {
        path: entry.worktree,
        head: entry.HEAD,
        branch: typeof entry.branch === 'string' ? entry.branch.replace(/^refs\/heads\//, '') : null,
        isUsable: Boolean(entry.worktree) && !entry.bare && !entry.prunable,
      }
    })
    .filter((worktree) => worktree.isUsable)
}

// Reads `git status --porcelain -z`. A rename is followed by its old path.
export function parseStatus(text) {
  const parts = text.split('\0')
  const files = []
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue
    files.push(parts[i].slice(3))
    if (/^(R|C|.R|.C)/.test(parts[i])) i += 1
  }
  return files
}

export function globToRegExp(glob) {
  const source = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?'
      if (part === '**') return '.*'
      if (part === '*') return '[^/]*'
      return part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    })
    .join('')
  return new RegExp(`^${source}$`)
}

export const matches = (path, globs) => globs.some((glob) => globToRegExp(glob).test(path))

export const subjectOf = (worktree) => (worktree.branch ?? worktree.path).split('/').pop()

// The files that belong to this worktree's subject: those its branch changed,
// and those in a directory named after it.
export function ownFiles(changed, tracked, subject) {
  const named = tracked.filter((path) => path.split('/').slice(0, -1).includes(subject))
  return [...new Set([...changed, ...named])]
}

export function countTasks(texts) {
  let done = 0
  let total = 0
  for (const text of texts) {
    let isInFence = false
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*(```|~~~)/.test(line)) isInFence = !isInFence
      const box = isInFence ? null : /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/.exec(line)
      if (!box) continue
      total += 1
      if (box[1] !== ' ') done += 1
    }
  }
  return { done, total }
}

// The furthest stage whose condition holds. A stage with no `when` is only
// reached by declaring it, except the first.
export function stageIndex(stages, facts, declared) {
  const holds = (when) =>
    (when.changed === undefined || facts.files.some((path) => globToRegExp(when.changed).test(path))) &&
    (!when.work || facts.hasWork) &&
    (!when.merged || facts.isMerged) &&
    (!when.tasksDone || (facts.tasks.total > 0 && facts.tasks.done === facts.tasks.total))
  let found = 0
  stages.forEach((stage, i) => {
    if (stage.when && Object.keys(stage.when).length > 0 && holds(stage.when)) found = i
  })
  // What was declared wins, except over a merge, which is a fact
  if (facts.isMerged && stages[found].when?.merged) return found
  const wanted = stages.findIndex((stage) => stage.name.toLowerCase() === declared?.toLowerCase())
  return wanted >= 0 ? wanted : found
}

export function parseDeclared(text) {
  try {
    const raw = JSON.parse(text)
    const pick = (key) => (isText(raw?.[key]) ? raw[key].trim() : null)
    return { stage: pick('stage'), agent: pick('agent'), waiting: pick('waiting'), error: null }
  } catch {
    return { stage: null, agent: null, waiting: null, error: 'unreadable .worktree-status.json' }
  }
}

// The worktree a path is in: the deepest one, since a worktree can sit inside
// another.
export function worktreeAt(path, roots) {
  return roots
    .filter((root) => path === root || path.startsWith(root + '/'))
    .sort((a, b) => b.length - a.length)[0]
}

// What a tool call says about where it acted: the file it named, its command,
// its directory.
export function placeOfCall(input, cwd) {
  const file = input?.file_path ?? input?.notebook_path ?? input?.path
  return {
    file: typeof file === 'string' && file.startsWith('/') ? file : null,
    command: typeof input?.command === 'string' ? input.command.slice(0, 2000) : null,
    cwd: typeof cwd === 'string' ? cwd : null,
  }
}

function worktreeOf(place, roots) {
  if (place.file) return worktreeAt(place.file, roots)
  const named = [...roots]
    .sort((a, b) => b.length - a.length)
    .find((root) => {
      const at = place.command?.indexOf(root) ?? -1
      return at >= 0 && !/[\w.-]/.test(place.command[at + root.length] ?? ' ')
    })
  return named ?? (place.cwd ? worktreeAt(place.cwd, roots) : undefined)
}

// Agent id -> the last subject worktree one of its calls acted in. A look at
// the main checkout in between doesn't take the agent off its subject.
export function lastWorktrees(calls, roots, subjects) {
  const found = new Map()
  for (const [id, places] of calls) {
    const root = places.map((place) => worktreeOf(place, roots)).find((path) => subjects.includes(path))
    if (root) found.set(id, root)
  }
  return found
}

const VAGUE = ['general-purpose', 'teammate', 'fork']
export const agentName = (agent) =>
  (VAGUE.includes(agent.type) ? agent.name || agent.description : agent.type) || agent.type

const STATUS_WORD = {
  pending: 'starting', running: '', waiting: 'waiting', idle: 'idle',
  completed: 'finished', failed: 'failed', killed: 'stopped',
}
const isLive = (agent) => ['pending', 'running', 'waiting', 'idle'].includes(agent.status)

// Who is on a worktree. `lastSeen` comes from lastWorktrees; an agent
// whose calls name no worktree counts where it runs.
// A running agent comes first, then the declared one, then the last to finish.
export function agentsOn(root, roots, agents, lastSeen, declared = '') {
  const here = agents.filter((agent) => (lastSeen.get(agent.id) ?? worktreeAt(agent.cwd, roots)) === root)
  const live = here.filter(isLive)
  if (live.length === 0 && declared) return declared
  const latest = [...here].sort((a, b) => b.startTime - a.startTime).slice(0, 1)
  return (live.length > 0 ? live : latest)
    .map((agent) => [agentName(agent), STATUS_WORD[agent.status]].filter(Boolean).join(' '))
    .join(', ')
}

export function bar(index, count, width = 10) {
  const full = Math.round((index / (count - 1)) * width)
  return '█'.repeat(full) + '░'.repeat(width - full)
}

// Text from files goes to a terminal: drop control characters.
const clean = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
const fit = (text, width) => {
  const chars = [...clean(text)]
  return chars.length > width ? chars.slice(0, width - 1).join('') + '…' : chars.join('').padEnd(width)
}

// Unfinished subjects first, the furthest along on top.
export function sortRows(rows, stages) {
  const last = stages.length - 1
  const rank = (row) => (row.index === last ? -1 : row.index)
  return [...rows].sort((a, b) => rank(b) - rank(a) || a.subject.localeCompare(b.subject))
}

// Lines of { text, tone }. One line per subject when it fits, else two.
export function layout(rows, stages, columns) {
  if (rows.length === 0) return [{ text: 'No worktree besides the base branch.', tone: 'dim' }]
  const last = stages.length - 1
  const subject = Math.min(28, Math.max(7, ...rows.map((row) => [...row.subject].length)))
  const stage = Math.min(14, Math.max(5, ...stages.map((s) => [...s.name].length)))
  const agent = Math.min(22, Math.max(5, ...rows.map((row) => [...row.agent].length)))
  const isWide = columns >= subject + stage + agent + 40
  const lines = []
  if (isWide) {
    lines.push({
      text: [fit('Subject', subject), fit('Stage', stage), fit('Agent', agent), 'Progress'].join('  '),
      tone: 'dim',
    })
  }
  for (const row of sortRows(rows, stages)) {
    const tone = row.waiting ? 'waiting' : row.index === last ? 'done' : 'normal'
    const progress = `${bar(row.index, stages.length)}  ${row.index}/${last}`
    const extra = [
      row.tasks.total > 0 ? `tasks ${row.tasks.done}/${row.tasks.total}` : '',
      row.waiting ? `waits for: ${clean(row.waiting)}` : '',
      row.note ? `(${clean(row.note)})` : '',
    ].filter(Boolean)
    if (isWide) {
      lines.push({
        text: [fit(row.subject, subject), fit(stages[row.index].name, stage), fit(row.agent || '-', agent), progress, ...extra].join('  '),
        tone,
      })
    } else {
      lines.push({ text: `${fit(row.subject, Math.max(8, Math.min(subject, columns - 18)))}  ${progress}`, tone })
      lines.push({ text: '  ' + [stages[row.index].name, clean(row.agent), ...extra].filter(Boolean).join(' · '), tone: 'dim' })
    }
  }
  return lines
}
