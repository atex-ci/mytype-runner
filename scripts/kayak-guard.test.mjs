// node --test scripts/kayak-guard.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import {
  approvalOf,
  gitIn,
  guardBranch,
  offendingCommits,
  PATH,
  prStatus,
  REPO,
  revertMessage,
  revertTip,
  settings,
} from './kayak-guard.mjs'

settings.pullsRetryMs = 0

const APPROVERS = ['minnature']
const author = (login) => ({ user: { login } })
const review = (login, state, commit_id) => ({ user: { login }, state, commit_id })
const pr = (number, login, head, merge_commit_sha) => ({
  number,
  user: { login },
  head: { sha: head },
  merged_at: '2026-12-01T10:00:00Z',
  merge_commit_sha,
})

describe('approvalOf', () => {
  const head = { head: { sha: 'h2' }, ...author('dev') }

  it('approves a pull request whose author is listed', () => {
    assert.equal(approvalOf({ ...head, ...author('Minnature') }, [], APPROVERS), 'Minnature (author)')
  })

  it('approves a listed approval of the final head commit', () => {
    assert.equal(approvalOf(head, [review('minnature', 'APPROVED', 'h2')], APPROVERS), 'minnature (review)')
  })

  it('refuses an approval of an older commit', () => {
    assert.equal(approvalOf(head, [review('minnature', 'APPROVED', 'h1')], APPROVERS), undefined)
  })

  it('refuses an approval followed by a request for changes or a dismissal, not by a comment', () => {
    const approved = review('minnature', 'APPROVED', 'h2')
    assert.equal(approvalOf(head, [approved, review('minnature', 'CHANGES_REQUESTED', 'h2')], APPROVERS), undefined)
    assert.equal(approvalOf(head, [approved, review('minnature', 'DISMISSED', 'h2')], APPROVERS), undefined)
    assert.equal(approvalOf(head, [approved, review('minnature', 'COMMENTED', 'h2')], APPROVERS), 'minnature (review)')
  })

  it('refuses an approval by someone not listed', () => {
    assert.equal(approvalOf(head, [review('someone', 'APPROVED', 'h2')], APPROVERS), undefined)
  })
})

// A GitHub API that answers from `routes` (path → body or function) and records every call.
const fakeApi = (routes = {}) => {
  const calls = []
  const api = async (path, { method = 'GET', body } = {}) => {
    calls.push({ path, method, body })
    const answer = routes[`${method} ${path}`] ?? routes[path]
    if (answer === undefined) {
      if (method === 'GET' && /\/pulls$|\/reviews\?/.test(path)) {
        return []
      }
      return {}
    }
    return typeof answer === 'function' ? answer(body) : answer
  }
  api.calls = calls
  return api
}

let git
let origin
let since

const commit = (file, content, message) => {
  mkdirSync(join(git.dir, file, '..'), { recursive: true })
  writeFileSync(join(git.dir, file), content)
  git(['add', '-A'])
  git(['commit', '-q', '-m', message])
  return git(['rev-parse', 'HEAD'])
}

const pushMain = () => git(['push', '-q', 'origin', 'HEAD:refs/heads/main'])

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'kayak-guard-'))
  origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin])
  const dir = join(root, 'work')
  execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' })
  git = gitIn(dir)
  git.dir = dir
  git(['config', 'user.email', 'guard@example.com'])
  git(['config', 'user.name', 'guard'])
  git(['checkout', '-q', '-b', 'main'])
  commit(`${PATH}/rates.ts`, 'export const rate = 1\n', 'base')
  since = commit('README.md', 'readme\n', 'baseline')
  pushMain()
})

const pullsOf = (map) =>
  Object.fromEntries(Object.entries(map).map(([sha, value]) => [`/repos/${REPO}/commits/${sha}/pulls`, [value]]))

describe('offendingCommits', () => {
  it('lists an unapproved change under the path, not an approved one or one elsewhere', async () => {
    const approved = commit(`${PATH}/rates.ts`, 'export const rate = 2\n', 'approved')
    const direct = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'direct push')
    commit('apps/kayak/page.ts', 'page\n', 'elsewhere')
    const api = fakeApi({
      ...pullsOf({ [approved]: pr(1, 'dev', 'h1', approved) }),
      [`/repos/${REPO}/pulls/1/reviews?per_page=100&page=1`]: [review('minnature', 'APPROVED', 'h1')],
    })
    const offending = await offendingCommits({ git, api, sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(offending, [{ sha: direct, pr: undefined }])
  })

  it('ignores what precedes the baseline', async () => {
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(offending, [])
  })

  it('takes a commit followed by its revert as reverted', async () => {
    commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    git(['revert', '--no-edit', 'HEAD'])
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(offending, [])
  })

  it('does not take a commit that only says it reverts for a revert', async () => {
    const unapproved = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    const forged = commit(`${PATH}/rates.ts`, 'export const rate = 4\n', `Revert\n\nThis reverts commit ${unapproved}.`)
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(
      offending.map(({ sha }) => sha),
      [unapproved, forged],
    )
  })

  it('does not take for a revert one that names a commit off the branch, which removed what it brings in', async () => {
    git(['checkout', '-q', '-b', 'side'])
    commit(`${PATH}/payload.ts`, 'payload\n', 'side: add the payload')
    git(['rm', '-q', `${PATH}/payload.ts`])
    git(['commit', '-q', '-m', 'side: remove the payload'])
    const removal = git(['rev-parse', 'HEAD'])
    git(['checkout', '-q', 'main'])
    const landed = commit(`${PATH}/payload.ts`, 'payload\n', `This reverts commit ${removal}.`)
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(
      offending.map(({ sha }) => sha),
      [landed],
    )
  })

  it('takes the revert of a revert for a change that needs an approval', async () => {
    commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    git(['revert', '--no-edit', 'HEAD'])
    git(['revert', '--no-edit', 'HEAD'])
    const relanded = git(['rev-parse', 'HEAD'])
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(
      offending.map(({ sha }) => sha),
      [relanded],
    )
  })
})

describe('guardBranch', () => {
  const config = { approvers: APPROVERS, since }

  it('passes a branch with no unapproved change and touches nothing', async () => {
    commit('apps/kayak/page.ts', 'page\n', 'elsewhere')
    pushMain()
    const api = fakeApi()
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: 'HEAD', config: { ...config, since } }), true)
    assert.equal(git(['ls-remote', origin, 'refs/heads/main']).split('\t')[0], git(['rev-parse', 'HEAD']))
    assert.deepEqual(
      api.calls.filter(({ method }) => method !== 'GET'),
      [],
    )
  })

  it('reverts an unapproved change on the tip, once, and comments on its pull request', async () => {
    const unapproved = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved (#7)')
    pushMain()
    const later = commit('apps/kayak/page.ts', 'page\n', 'a later push')
    pushMain()
    const api = fakeApi({
      ...pullsOf({ [unapproved]: pr(7, 'dev', 'h7', unapproved) }),
      [`/repos/${REPO}/pulls/7`]: { merged_by: { login: 'merger' } },
    })
    // The run of the first push, and the run of the later push, which finds it reverted already
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: unapproved, config: { ...config, since } }), false)
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: later, config: { ...config, since } }), false)

    git(['fetch', '-q', 'origin'])
    const tip = git(['rev-parse', 'origin/main'])
    assert.deepEqual(git(['log', '--format=%s', `${later}..${tip}`]).split('\n'), [revertMessage([unapproved]).split('\n')[0]])
    assert.equal(git(['show', `${tip}:${PATH}/rates.ts`]), 'export const rate = 1')
    assert.equal(git(['show', `${tip}:apps/kayak/page.ts`]), 'page')
    const comments = api.calls.filter(({ method }) => method === 'POST')
    assert.equal(comments.length, 1)
    assert.equal(comments[0].path, `/repos/${REPO}/issues/7/comments`)
    assert.match(comments[0].body.body, /^@minnature @merger: /)
    assert.match(comments[0].body.body, new RegExp(`reverted by ${tip}`))
    // The revert's own run passes it
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: tip, config: { ...config, since } }), true)
  })

  it('opens a revert pull request when the revert conflicts, and pushes nothing to the branch', async () => {
    const unapproved = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    const approved = commit(`${PATH}/rates.ts`, 'export const rate = 4\n', 'approved on top')
    pushMain()
    const api = fakeApi({
      ...pullsOf({ [approved]: pr(8, 'minnature', 'h8', approved) }),
      [`POST /repos/${REPO}/pulls`]: { number: 9 },
      [`/repos/${REPO}/commits/${unapproved}`]: { author: { login: 'pusher' } },
    })
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: approved, config: { ...config, since } }), false)

    assert.equal(git(['ls-remote', origin, 'refs/heads/main']).split('\t')[0], approved)
    const head = `kayak-financial-guard/revert-${unapproved.slice(0, 10)}`
    assert.match(git(['ls-remote', origin, `refs/heads/${head}`]), /\S/)
    const posts = api.calls.filter(({ method }) => method === 'POST')
    assert.deepEqual(
      posts.map(({ path }) => path),
      [`/repos/${REPO}/pulls`, `/repos/${REPO}/commits/${unapproved}/comments`],
    )
    assert.equal(posts[0].body.head, head)
    assert.match(posts[1].body.body, /^@minnature @pusher: [^\n]* its revert conflicts: pull request #9/)
  })

  it('creates nothing again for a conflicting revert whose pull request is open, and fails', async () => {
    const unapproved = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    const approved = commit(`${PATH}/rates.ts`, 'export const rate = 4\n', 'approved on top')
    pushMain()
    const head = `kayak-financial-guard/revert-${unapproved.slice(0, 10)}`
    git(['push', '-q', 'origin', `${approved}:refs/heads/${head}`])
    const api = fakeApi({
      ...pullsOf({ [approved]: pr(8, 'minnature', 'h8', approved) }),
      [`/repos/${REPO}/pulls?head=atex-products:${head}&state=open`]: [{ number: 9 }],
    })
    assert.equal(await guardBranch({ git, api, branch: 'main', sha: approved, config: { ...config, since } }), false)
    assert.deepEqual(
      api.calls.filter(({ method }) => method === 'POST'),
      [],
    )
    assert.equal(git(['ls-remote', origin, `refs/heads/${head}`]).split('\t')[0], approved)
  })

  it('asks for the pull request of a commit once more before taking it for a direct push', async () => {
    const merged = commit(`${PATH}/rates.ts`, 'export const rate = 2\n', 'approved (#4)')
    let asked = 0
    const api = fakeApi({
      [`/repos/${REPO}/commits/${merged}/pulls`]: () => (++asked === 1 ? [] : [pr(4, 'minnature', 'h4', merged)]),
    })
    assert.deepEqual(await offendingCommits({ git, api, sha: 'HEAD', since, approvers: APPROVERS }), [])
    assert.equal(asked, 2)
  })

  it('reads every page of reviews', async () => {
    const merged = commit(`${PATH}/rates.ts`, 'export const rate = 2\n', 'approved (#4)')
    const others = Array.from({ length: 100 }, () => review('someone', 'COMMENTED', 'h4'))
    const api = fakeApi({
      ...pullsOf({ [merged]: pr(4, 'dev', 'h4', merged) }),
      [`/repos/${REPO}/pulls/4/reviews?per_page=100&page=1`]: others,
      [`/repos/${REPO}/pulls/4/reviews?per_page=100&page=2`]: [review('minnature', 'APPROVED', 'h4')],
    })
    assert.deepEqual(await offendingCommits({ git, api, sha: 'HEAD', since, approvers: APPROVERS }), [])
  })

  it('takes the tip as it is when another run reverted meanwhile', async () => {
    commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    git(['revert', '--no-edit', 'HEAD'])
    pushMain()
    const result = await revertTip({ git, api: fakeApi(), branch: 'main', since, approvers: APPROVERS })
    assert.deepEqual(result, { offending: [], revert: undefined })
  })
})

describe('prStatus', () => {
  const config = { approvers: APPROVERS }
  const statusApi = fakeApi()

  it('sets no status on a pull request that does not touch the path', async () => {
    const api = fakeApi({
      [`/repos/${REPO}/pulls/5`]: pr(5, 'dev', 'h5'),
      [`/repos/${REPO}/pulls/5/files?per_page=100&page=1`]: [{ filename: 'apps/kayak/page.ts' }],
    })
    assert.equal(await prStatus({ api, statusApi, number: 5, config }), undefined)
  })

  it('fails the head of an unapproved pull request that touches the path, and passes an approved one', async () => {
    const files = [{ filename: `${PATH}/rates.ts` }]
    const unapproved = fakeApi({
      [`/repos/${REPO}/pulls/5`]: pr(5, 'dev', 'h5'),
      [`/repos/${REPO}/pulls/5/files?per_page=100&page=1`]: files,
    })
    const red = fakeApi()
    assert.equal((await prStatus({ api: unapproved, statusApi: red, number: 5, config })).state, 'failure')
    assert.equal(red.calls[0].path, `/repos/${REPO}/statuses/h5`)
    assert.equal(red.calls[0].body.context, 'kayak-financial approval')

    const approved = fakeApi({
      [`/repos/${REPO}/pulls/5`]: pr(5, 'dev', 'h5'),
      [`/repos/${REPO}/pulls/5/files?per_page=100&page=1`]: files,
      [`/repos/${REPO}/pulls/5/reviews?per_page=100&page=1`]: [review('minnature', 'APPROVED', 'h5')],
    })
    assert.equal((await prStatus({ api: approved, statusApi: fakeApi(), number: 5, config })).state, 'success')
  })
})

// kayak-financial moves from shared/ to subscription/ (PMC-7494): both folders are guarded, as one path
describe('the move to subscription/kayak-financial', () => {
  const MOVED = 'subscription/kayak-financial'
  const config = () => ({ approvers: APPROVERS, since })
  const branchTip = () => git(['ls-remote', origin, 'refs/heads/main']).split('\t')[0]
  const move = (message = 'move') => {
    mkdirSync(join(git.dir, 'subscription'), { recursive: true })
    git(['mv', PATH, MOVED])
    git(['commit', '-q', '-m', message])
    pushMain()
    return git(['rev-parse', 'HEAD'])
  }
  const guard = (api, sha) => guardBranch({ git, api, branch: 'main', sha, config: config() })
  const approvedBy = (sha) => pullsOf({ [sha]: pr(11, 'minnature', 'h11', sha) })
  const fetchedTip = () => {
    git(['fetch', '-q', 'origin'])
    return git(['rev-parse', 'origin/main'])
  }

  it('reverts an unapproved move, and names both folders', async () => {
    const moved = move()
    const api = fakeApi({ [`/repos/${REPO}/commits/${moved}`]: { author: { login: 'pusher' } } })
    assert.equal(await guard(api, moved), false)

    const tip = fetchedTip()
    assert.equal(git(['rev-parse', `${tip}^{tree}`]), git(['rev-parse', `${since}^{tree}`]))
    const named = new RegExp(`${PATH}\\W+and\\W+${MOVED}`)
    assert.match(git(['log', '-1', '--format=%B', tip]), named)
    assert.match(api.calls.find(({ method }) => method === 'POST').body.body, named)
    assert.equal(await guard(fakeApi(), tip), true)
  })

  it('takes an approved move as one approved change', async () => {
    const moved = move()
    assert.equal(await guard(fakeApi(approvedBy(moved)), moved), true)
    assert.equal(branchTip(), moved)
  })

  it('reverts an unapproved change after an approved move, in the new folder', async () => {
    const moved = move()
    const unapproved = commit(`${MOVED}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    pushMain()
    const api = fakeApi(approvedBy(moved))
    assert.equal(await guard(api, unapproved), false)

    const tip = fetchedTip()
    assert.equal(git(['show', `${tip}:${MOVED}/rates.ts`]), 'export const rate = 1')
    assert.equal(git(['ls-tree', tip, PATH]), '')
    const [comment] = api.calls.filter(({ method }) => method === 'POST')
    assert.match(comment.body.body, new RegExp(`this change under \`${MOVED}\` reached`))
    assert.equal(await guard(fakeApi(approvedBy(moved)), tip), true)
  })

  it('reverts an unapproved change made before an approved move, where the file is now', async () => {
    commit(`${PATH}/rates.ts`, 'export const rate = 3\n// a\n// b\n// c\n', 'unapproved')
    const moved = move()
    assert.equal(await guard(fakeApi(approvedBy(moved)), moved), false)

    const tip = fetchedTip()
    assert.equal(git(['show', `${tip}:${MOVED}/rates.ts`]), 'export const rate = 1')
    assert.equal(git(['ls-tree', tip, PATH]), '')
  })

  it('does not take for a revert one that restores a folder and changes the other', async () => {
    const unapproved = commit(`${PATH}/rates.ts`, 'export const rate = 3\n', 'unapproved')
    git(['revert', '--no-commit', 'HEAD'])
    const forged = commit(`${MOVED}/payload.ts`, 'payload\n', `Revert\n\nThis reverts commit ${unapproved}.`)
    const offending = await offendingCommits({ git, api: fakeApi(), sha: 'HEAD', since, approvers: APPROVERS })
    assert.deepEqual(
      offending.map(({ sha }) => sha),
      [unapproved, forged],
    )
  })

  it('sets the status of a pull request that touches the new folder', async () => {
    const api = fakeApi({
      [`/repos/${REPO}/pulls/5`]: pr(5, 'dev', 'h5'),
      [`/repos/${REPO}/pulls/5/files?per_page=100&page=1`]: [{ filename: `${MOVED}/rates.ts` }],
    })
    assert.equal((await prStatus({ api, statusApi: fakeApi(), number: 5, config: config() })).state, 'failure')
  })
})
