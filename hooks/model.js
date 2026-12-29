// Plain functions: no access to files, processes or the interface.

export const DEFAULTS = {
  base: null,
  quietAfterHours: 3,
  release: null,
  board: null,
  tasks: ['tasks.md', 'TODO.md', 'openspec/changes/*/tasks.md', 'specs/*/tasks.md'],
  stages: [
    { name: 'To do' },
    { name: 'In progress', when: { work: true } },
    { name: 'Tasks done', when: { tasksDone: true } },
    { name: 'Merged', when: { merged: true } },
  ],
}

// Text from files reaches a terminal, and Claude in text mode: control characters
// and those that hide or reorder text go, and the length is bounded.
export function clean(text, max = 200) {
  const chars = [...String(text).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ')]
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('')
}

const CONDITIONS = ['changed', 'work', 'tasksDone', 'agent', 'merged']
const isText = (value) => typeof value === 'string' && value.trim() !== ''

// Few stars, since a file from a cloned repository could otherwise make matching
// take forever: three `**`, and three `*` in one directory level
const isPattern = (value) => isText(value) && value.length <= 200 && value.split('**').length <= 4 &&
  value.split('/').every((level) => level.replaceAll('**', '').split('*').length <= 4)
const isPatternList = (value) => Array.isArray(value) && value.length > 0 && value.every(isPattern)

// The sets of conditions of a stage, one of which is enough
const whensOf = (stage) => [stage.when ?? {}].flat().filter((when) => when && Object.keys(when).length > 0)
export const isMergeStage = (stage) => whensOf(stage).some((when) => when.merged)

function readStage(stage) {
  if (!isText(stage?.name)) throw new Error('every stage needs a "name"')
  const name = clean(stage.name, 30)
  const when = stage.when ?? {}
  for (const [key, value] of whensOf({ when }).flatMap((one) => Object.entries(one ?? {}))) {
    if (!CONDITIONS.includes(key)) throw new Error(`unknown condition "${clean(key, 30)}" in stage "${name}"`)
    if (key === 'agent' ? !isText(value) : key === 'changed' ? !isPattern(value) && !isPatternList(value) : value !== true) {
      throw new Error(`"${key}" in stage "${name}" must be ${{ agent: "an agent's name", changed: 'a path or a list of paths' }[key] ?? 'true'}`)
    }
  }
  return { name, when }
}

// Returns { config, error }. A broken file never hides the pane: the defaults
// apply, and the error is shown. The error never quotes what isn't JSON, since
// the file could be a link to something else.
export function parseConfig(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return { config: DEFAULTS, error: 'not valid JSON' }
  }
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object')
    const config = { ...DEFAULTS }
    if (raw.base !== undefined) {
      if (!isText(raw.base) || raw.base.startsWith('-')) throw new Error('"base" must be a branch name')
      config.base = raw.base
    }
    if (raw.tasks !== undefined) {
      if (!isPatternList(raw.tasks)) throw new Error('"tasks" must be a list of paths')
      config.tasks = raw.tasks
    }
    if (raw.quietAfterHours !== undefined) {
      if (!(typeof raw.quietAfterHours === 'number' && raw.quietAfterHours > 0)) throw new Error('"quietAfterHours" must be a number above 0')
      config.quietAfterHours = raw.quietAfterHours
    }
    if (raw.openAtStart !== undefined) {
      if (typeof raw.openAtStart !== 'boolean') throw new Error('"openAtStart" must be true or false')
      config.openAtStart = raw.openAtStart
    }
    if (raw.release !== undefined) {
      const { repo, milestone } = raw.release ?? {}
      if (!isText(repo) || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) throw new Error('"release" needs a "repo" such as "owner/name"')
      if (milestone !== undefined && !isText(milestone)) throw new Error('"milestone" in "release" must be a name')
      config.release = { repo, milestone: milestone ?? null }
    }
    if (raw.board !== undefined) {
      const { project, field = 'Status', waiting = null, note = null, done = null } = raw.board ?? {}
      const [, owner, number] = (isText(project) && /^([A-Za-z0-9][\w-]*)\/([1-9]\d{0,8})$/.exec(project)) || []
      if (!owner) throw new Error('"board" needs a "project" such as "owner/1"')
      if (waiting === null && done === null) throw new Error('"board" needs a "waiting" status, a "done" status or both')
      if (![field, waiting ?? 'x', note ?? 'x', done ?? 'x'].every(isText)) {
        throw new Error('"field", "waiting", "note" and "done" in "board" must be names')
      }
      config.board = { owner, number: Number(number), field, waiting, note, done }
    }
    if (raw.stages !== undefined) {
      if (!Array.isArray(raw.stages) || raw.stages.length < 2) throw new Error('"stages" needs at least two stages')
      config.stages = raw.stages.map(readStage)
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
    .map((block, i) => {
      const entry = {}
      for (const line of block.split('\0')) {
        const cut = line.indexOf(' ')
        if (line) entry[cut < 0 ? line : line.slice(0, cut)] = cut < 0 ? true : line.slice(cut + 1)
      }
      return {
        path: entry.worktree,
        head: entry.HEAD,
        branch: typeof entry.branch === 'string' ? entry.branch.replace(/^refs\/heads\//, '') : null,
        // Git lists the main checkout first
        isMain: i === 0,
        isLocked: Boolean(entry.locked),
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

// A path matches when one pattern takes it and no `!pattern` leaves it out.
export function matches(path, patterns) {
  const list = [patterns].flat()
  const hits = (glob) => globToRegExp(glob).test(path)
  return list.some((glob) => !glob.startsWith('!') && hits(glob)) &&
    !list.some((glob) => glob.startsWith('!') && hits(glob.slice(1)))
}

const lastPart = (worktree) => (worktree.branch ?? worktree.path).split('/').pop()

// The branch's last part, or the whole branch when two worktrees share it.
export function subjectOf(worktree, all) {
  const name = lastPart(worktree)
  return all.filter((other) => lastPart(other) === name).length > 1 ? (worktree.branch ?? worktree.path) : name
}

// The checklists of a worktree: those in a directory named after its branch,
// else those the branch changed.
export function taskFiles(changed, tracked, worktree, patterns) {
  const name = lastPart(worktree)
  const all = [...new Set([...changed, ...tracked])].filter((path) => matches(path, patterns))
  const named = all.filter((path) => path.split('/').slice(0, -1).includes(name))
  return named.length > 0 ? named : all.filter((path) => changed.includes(path))
}

// The latest commit made on the branch itself, from its reflog (`%H %gd %gs`): a new
// branch has none, a branch only moved along with its base has none either.
export function lastOwnCommit(reflog) {
  for (const line of reflog.split('\n')) {
    const [, oid, action] = /^([0-9a-f]+) \S+ (.*)$/.exec(line) ?? []
    if (!oid) continue
    if (/^(commit|cherry-pick|revert|am)\b/.test(action) || /^merge .*: Merge made/.test(action)) return oid
    const onto = /^rebase.*\(finish\): .* onto ([0-9a-f]+)$/.exec(action)?.[1]
    if (onto && onto !== oid) return oid
  }
  return null
}

// Where the branch's own commits start, for when no base branch says it: where it
// was created, or last moved to by something else than a commit. Going back to one
// of its own commits is no new start. `null` when the reflog doesn't tell.
export function branchStart(reflog) {
  const entries = reflog.split('\n')
    .map((line) => /^([0-9a-f]+) \S+ (.*)$/.exec(line))
    .filter(Boolean)
    .map(([, oid, action]) => ({ oid, action }))
  const isCommit = ({ action }) => /^(commit|cherry-pick|revert|am)\b/.test(action) || /^merge .*: Merge made/.test(action)
  const own = new Set(entries.filter(isCommit).map((entry) => entry.oid))
  for (const { oid, action } of entries) {
    const onto = /^rebase.*\(finish\): .* onto ([0-9a-f]+)$/.exec(action)?.[1]
    if (onto) return onto
    if (/^branch: (Created from|Reset to)\b/.test(action)) return oid
    if (/^reset\b|: Fast-forward$|^fetch\b/.test(action) && !own.has(oid)) return oid
  }
  return null
}

// What to say when no base branch is found, with a setting to copy. `wanted` is
// the branch the settings name, `example` the one the main checkout is on.
export function baseProblem(wanted, example, config) {
  const name = JSON.stringify(clean(example ?? 'your-branch', 80))
  return `Base branch${wanted ? ` "${clean(wanted, 80)}"` : ''} not found: what is merged isn't known. In ${config}, set "base" to the branch your work merges into, for example: { "base": ${name} }, or to "HEAD" to follow the main checkout's branch`
}

// When the branch was last created or committed to, in seconds. Rebasing or
// resetting it is housekeeping, not work.
export function lastReflogTime(reflog) {
  for (const line of reflog.split('\n')) {
    const [, time, action] = /^[0-9a-f]+ \S+@\{(\d+)\} (.*)$/.exec(line) ?? []
    if (time && !/^(rebase|reset)\b/.test(action)) return Number(time)
  }
  return null
}

// "5 h" or "2 d", or '' for a subject that moved recently.
export function quietFor(lastMs, nowMs, afterHours) {
  if (lastMs === null) return ''
  const hours = (nowMs - lastMs) / 3_600_000
  if (hours < afterHours) return ''
  return hours < 48 ? `${Math.max(1, Math.floor(hours))} h` : `${Math.floor(hours / 24)} d`
}

const withoutNumber = (title) => title.normalize('NFC').replace(/^\d{1,3}[\s._-]+(?=\p{L})/u, '')
const sameName = (a, b) => withoutNumber(a).toLowerCase() === withoutNumber(b).toLowerCase()

// The milestone to show, from GitHub's list of open ones: the one asked for, else
// the one due first, else the first by title. `null` when there is none.
export function pickRelease(milestones, wanted, nowMs) {
  const due = (one) => one.due_on?.slice(0, 10) ?? '9999'
  const found = milestones
    .filter((one) => typeof one?.title === 'string' && (!wanted || sameName(one.title, wanted)))
    .sort((a, b) => due(a).localeCompare(due(b)) || a.title.localeCompare(b.title, 'en', { numeric: true }))[0]
  if (!found) return null
  const now = new Date(nowMs)
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return {
    number: Number(found.number),
    title: found.title,
    name: withoutNumber(found.title),
    closed: Number(found.closed_issues) || 0,
    total: (Number(found.closed_issues) || 0) + (Number(found.open_issues) || 0),
    daysLeft: found.due_on ? Math.round((Date.parse(due(found)) - today) / 86_400_000) : null,
  }
}

// GitHub counts what was given up as closed: this leaves it out of the release,
// from the milestone's closed issues.
export function withoutDropped(release, closedIssues) {
  const dropped = closedIssues.filter((issue) => ['not_planned', 'duplicate'].includes(issue?.state_reason)).length
  return { ...release, closed: Math.max(0, release.closed - dropped), total: Math.max(0, release.total - dropped) }
}

// A worktree on no branch, with nothing of its own and no one on it, is a tool's
// copy of the base and not a subject.
export const isSubject = (row) =>
  Boolean(row.branch || row.hasWork || row.agent || row.waiting || row.index > 0 || row.note)

// One page of a GitHub project board. It is a query: it can't change anything.
export const BOARD_QUERY = `query($owner: String!, $number: Int!, $field: String!, $note: String!, $hasNote: Boolean!, $after: String) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) {
    field(name: $field) { ... on ProjectV2SingleSelectField { options { name } } }
    items(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        content {
          ... on Issue { title closed milestone { title } repository { nameWithOwner } }
          ... on PullRequest { title closed }
          ... on DraftIssue { title }
        }
        status: fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt } }
        note: fieldValueByName(name: $note) @include(if: $hasNote) { ... on ProjectV2ItemFieldTextValue { text } }
      }
    }
  } } }
}`

const sameText = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase()

// Reads one page: { waiting, done, after } where `after` is the next page's
// cursor, or { problem }. A status the board doesn't have is said, not shown as
// "nothing". `done` holds the issues still open though their status says done.
export function parseBoard(answer, wanted) {
  const { owner, number, field } = wanted
  const board = answer?.data?.repositoryOwner?.projectV2
  if (!board) return { problem: `Board not read: no project ${number} for ${owner}, or no access to it` }
  const options = board.field?.options
  if (!options) return { problem: `Board not read: it has no "${field}" list` }
  const missing = [wanted.waiting, wanted.done].find((name) => name && !options.some((option) => sameText(option.name, name)))
  if (missing) return { problem: `Board not read: it has no status "${missing}"` }
  const open = board.items.nodes.filter((item) => item?.status?.name && !item.content?.closed)
  const having = (name) => (name ? open.filter((item) => sameText(item.status.name, name)) : [])
  return {
    waiting: having(wanted.waiting).map((item) => ({
      title: item.content?.title ?? 'An item you have no access to',
      note: item.note?.text?.trim() ?? '',
      since: Date.parse(item.status.updatedAt) || null,
    })),
    done: having(wanted.done)
      .filter((item) => item.content?.milestone)
      .map(({ content }) => ({ repo: content.repository.nameWithOwner, milestone: content.milestone.title })),
    after: board.items.pageInfo.hasNextPage ? board.items.pageInfo.endCursor : null,
  }
}

// GitHub counts closed issues only: this adds those the board says are done.
export function withBoardDone(release, repo, done) {
  if (!release || release.problem || !done) return release
  const more = done.filter((one) => one.milestone === release.title && sameText(one.repo, repo)).length
  return { ...release, closed: Math.min(release.total, release.closed + more), word: 'done' }
}

// What the person has to do, oldest first. Items that wait for the same thing
// make one entry.
export function groupWaiting(items) {
  const groups = new Map()
  for (const { title, note, since } of [...items].sort((a, b) => (a.since ?? 0) - (b.since ?? 0))) {
    const known = groups.get(note)
    if (note && known) known.titles.push(title)
    else groups.set(note || Symbol(title), { text: note || title, titles: note ? [title] : [], since })
  }
  return [...groups.values()]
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

export const findStage = (stages, name) =>
  name ? stages.findIndex((stage) => stage.name.toLowerCase() === name.toLowerCase()) : -1

// The furthest stage whose condition holds. A stage with no `when` is only
// reached by declaring it, except the first.
export function stageIndex(stages, facts, declared) {
  const holds = (when) =>
    (when.changed === undefined || facts.files.some((path) => matches(path, when.changed))) &&
    (!when.work || facts.hasWork) &&
    (!when.merged || facts.isMerged) &&
    (!when.agent || (facts.agents ?? []).some((name) => sameText(name, when.agent))) &&
    (!when.tasksDone || (facts.hasWork && facts.tasks.total > 0 && facts.tasks.done === facts.tasks.total))
  let found = 0
  stages.forEach((stage, i) => {
    if (whensOf(stage).some(holds)) found = i
  })
  // What was declared wins, except about a merge, which is a fact
  if (facts.isMerged && isMergeStage(stages[found])) return found
  const wanted = findStage(stages, declared)
  return wanted >= 0 && !isMergeStage(stages[wanted]) ? wanted : found
}

export function parseDeclared(text) {
  try {
    const raw = JSON.parse(text)
    const pick = (key) => (isText(raw?.[key]) ? clean(raw[key].trim(), 120) : null)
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

const isEdge = (char) => char === undefined || !/[\w.-]/.test(char)

// Where `text` first names `path`, on its own and not inside a longer name.
function indexOfPath(text, path) {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const before = text[at - 1]
    if (isEdge(text[at + path.length]) && isEdge(before) && before !== '/') return at
  }
  return -1
}

// The ways to write a worktree's path in a command run from `cwd`.
function spellings(root, cwd, home) {
  const found = [root]
  if (home && root.startsWith(home + '/')) {
    const rest = root.slice(home.length)
    found.push('~' + rest, '$HOME' + rest, '${HOME}' + rest)
  }
  const from = cwd.split('/')
  const to = root.split('/')
  let same = 0
  while (same < Math.min(from.length, to.length) && from[same] === to[same]) same += 1
  const relative = [...Array(from.length - same).fill('..'), ...to.slice(same)].join('/')
  if (same > 1 && relative.includes('/')) found.push(relative)
  return found
}

function firstNamed(text, paths, cwd, home) {
  let best
  for (const root of paths) {
    for (const path of spellings(root, cwd, home)) {
      const at = indexOfPath(text, path)
      if (at >= 0 && (!best || at < best.at || (at === best.at && path.length > best.length))) {
        best = { at, root, length: path.length }
      }
    }
  }
  return best?.root
}

// The last subject worktree an agent's messages act in, newest first: the file
// a tool call names, or a worktree's path in its command. A look at the main
// checkout in between doesn't take the agent off its subject.
export function placeFromCalls(messages, roots, subjects, cwd, home) {
  const paths = subjects.map((subject) => subject.path)
  for (const message of [...messages].reverse()) {
    for (const use of [...(message.toolUses ?? [])].reverse()) {
      const input = use.input ?? {}
      const file = input.file_path ?? input.notebook_path ?? input.path
      const root = typeof file === 'string' && file.startsWith('/')
        ? worktreeAt(file, roots)
        : typeof input.command === 'string' ? firstNamed(input.command, paths, cwd, home) : undefined
      if (paths.includes(root)) return root
    }
  }
  return undefined
}

// The worktree an agent's brief is about, when it names only one, by its path or
// its branch.
export function placeFromBrief(text, subjects, cwd, home) {
  const named = subjects.filter(({ path, branch }) =>
    spellings(path, cwd, home).some((spelling) => indexOfPath(text, spelling) >= 0) ||
    (branch?.includes('/') && indexOfPath(text, branch) >= 0))
  return named.length === 1 ? named[0].path : undefined
}

const VAGUE = ['general-purpose', 'teammate', 'fork']
export const agentName = (agent) =>
  (VAGUE.includes(agent.type) ? agent.name || agent.description : agent.type) || agent.type

const STATUS_WORD = {
  pending: 'starting', running: '', waiting: 'waiting', idle: 'idle',
  completed: 'finished', failed: 'failed', killed: 'stopped',
}
const isLive = (agent) => ['pending', 'running', 'waiting', 'idle'].includes(agent.status)

export const hasLiveAgent = (root, roots, agents, places) =>
  agents.some((agent) => isLive(agent) && (places.get(agent.id) ?? worktreeAt(agent.cwd, roots)) === root)

// Who is on a worktree. `places` maps an agent's id to its worktree; an agent
// with no place counts where it runs.
// A running agent comes first, then the declared one, then the last to finish.
export function agentsOn(root, roots, agents, places, declared = '') {
  const here = agents.filter((agent) => (places.get(agent.id) ?? worktreeAt(agent.cwd, roots)) === root)
  const live = here.filter(isLive)
  if (live.length === 0 && declared) return declared
  const latest = [...here].sort((a, b) => b.startTime - a.startTime).slice(0, 1)
  return (live.length > 0 ? live : latest)
    .map((agent) => [agentName(agent), STATUS_WORD[agent.status]].filter(Boolean).join(' '))
    .join(', ')
}

// The names an "agent" condition can match on a worktree: those at work there. With
// none, the last to finish counts until something changes: a review that is over
// still holds for what it read, and no longer once that was edited.
export function agentNamesOn(root, roots, agents, places, lastWork) {
  const here = agents.filter((agent) => (places.get(agent.id) ?? worktreeAt(agent.cwd, roots)) === root)
  const live = here.filter(isLive)
  const last = [...here].sort((a, b) => b.startTime - a.startTime)[0]
  const isValid = last?.status === 'completed' && (lastWork === null || lastWork <= last.startTime)
  return (live.length > 0 ? live : isValid ? [last] : []).flatMap((agent) => [agent.type, agent.name].filter(Boolean))
}

export function bar(index, count, width = 10) {
  const full = Math.round((index / (count - 1)) * width)
  return '█'.repeat(full) + '░'.repeat(width - full)
}

const fit = (text, width) => {
  const chars = [...clean(text)]
  return chars.length > width ? chars.slice(0, width - 1).join('') + '…' : chars.join('').padEnd(width)
}

const days = (count) => `${count} day${count === 1 ? '' : 's'}`

// The release, or why it isn't there. Rounded down: 100% means all of them.
export function releaseLines(release, columns) {
  if (!release) return []
  if (release.problem) return [{ text: clean(release.problem), tone: 'dim' }]
  const { closed, total, daysLeft, word = 'closed' } = release
  const percent = total > 0 ? Math.floor((closed / total) * 100) : 0
  const name = clean(release.name, Math.max(8, columns - 18))
  const when = daysLeft === null ? '' : daysLeft > 0 ? `${days(daysLeft)} left` : daysLeft === 0 ? 'due today' : `${days(-daysLeft)} late`
  const tone = daysLeft !== null && daysLeft < 0 ? 'waiting' : 'release'
  const head = `${name}  ${bar(percent > 0 ? Math.max(1, Math.floor(percent / 10)) : 0, 11)}  ${percent}%`
  const rest = [`${closed}/${total} ${word}`, when].filter(Boolean)
  const one = [head, ...rest].join('  ')
  const lines = [...one].length <= columns
    ? [{ text: one, tone }]
    : [{ text: head, tone }, { text: '  ' + rest.join(' · '), tone: 'dim' }]
  return [...lines, { text: ' ', tone: 'dim' }]
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// "13:18" today, "21 Dec" before.
export function shortTime(ms, nowMs) {
  const at = new Date(ms)
  return at.toDateString() === new Date(nowMs).toDateString()
    ? [at.getHours(), at.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':')
    : `${at.getDate()} ${MONTHS[at.getMonth()]}`
}

const WAITING_SHOWN = 6

// What waits for the person: nothing when nothing does, one line when the list
// can't be read. An old list says how old it is.
export function waitingLines(waiting, columns, nowMs) {
  if (!waiting) return []
  const blank = { text: ' ', tone: 'dim' }
  if (waiting.problem && !waiting.groups) return [{ text: clean(waiting.problem), tone: 'waiting' }, blank]
  const { groups, readAt, problem } = waiting
  if (groups.length === 0 && !problem) return []
  const lines = [{ text: `Waiting for you (${groups.length})`, tone: 'release' }]
  if (problem) lines.push({ text: `  as of ${shortTime(readAt, nowMs)}. ${clean(problem)}`, tone: 'dim' })
  for (const { text, titles, since } of groups.slice(0, WAITING_SHOWN)) {
    const when = since === null ? '' : `  since ${shortTime(since, nowMs)}`
    lines.push({ text: `  ${clean(text, Math.max(8, columns - 2 - when.length))}${when}`, tone: 'waiting' })
    for (const title of titles.slice(0, 3)) lines.push({ text: `    ${clean(title, Math.max(8, columns - 4))}`, tone: 'dim' })
    if (titles.length > 3) lines.push({ text: `    and ${titles.length - 3} more`, tone: 'dim' })
  }
  if (groups.length > WAITING_SHOWN) lines.push({ text: `  and ${groups.length - WAITING_SHOWN} more`, tone: 'dim' })
  return [...lines, blank]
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
      row.quiet ? `quiet ${row.quiet}` : '',
      row.isRemovable ? 'to remove' : '',
      row.tasks.total > 0 ? `tasks ${row.tasks.done}/${row.tasks.total}` : '',
      row.waiting ? `waits for: ${clean(row.waiting, 120)}` : '',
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
