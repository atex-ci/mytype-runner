// The kayak-financial guard (PMC-7078): a change under kayak-financial of atex-products/mytype (shared/kayak-financial,
// or subscription/kayak-financial once it moved, PMC-7494: both are guarded, as one path) reaches the guarded branch
// (main) only with the approval of a listed person (kayak-financial-guard/approvers). The repository
// is on GitHub's Free plan, where a private repository has no branch protection, so the guard does not block a
// merge: it finds the change afterwards and reverts it with a normal commit.
//
// A commit that touches the path, on the branch's first-parent line after the baseline (kayak-financial-guard/since),
// is fine when:
// - it is a revert: replaying `git revert` of the commits its "This reverts commit <sha>." lines name onto its parent
//   gives exactly its tree under the path (whoever wrote it), and each of them is a commit met before it on that same
//   line, not itself a revert (a side branch's commit could have removed what its revert brings in, and re-landing a
//   reverted change needs an approval like any change);
// - or it is the squash commit of a merged pull request whose author is listed, or whose final head commit a listed
//   person approved (their last review that is not a comment is an approval of that commit).
// Any other commit is offending until a revert follows it. The move itself is a change like any other.
//
// mytype's kayak-financial-approval.yml downloads this file alone: it imports nothing of this repository.
//
// node scripts/kayak-guard.mjs branch: env REPO_DIR (a clone of mytype), GIT_BRANCH, GIT_SHA, GH_TOKEN. Exits 1 when
//   GIT_SHA holds an offending commit, after reverting the branch's tip (pushed, or a revert pull request when the
//   revert conflicts) and commenting on each offending pull request (or commit, for a direct push).
// node scripts/kayak-guard.mjs pr: env PR_NUMBER, GH_TOKEN (reads mytype), STATUS_TOKEN (writes its statuses). Sets the
//   commit status "kayak-financial approval" on the head of a pull request that touches the path.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PATH = 'shared/kayak-financial'
export const PATHS = [PATH, 'subscription/kayak-financial']
export const REPO = 'atex-products/mytype'
export const STATUS_CONTEXT = 'kayak-financial approval'
const CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'kayak-financial-guard')

const lines = (text) =>
  text
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter(Boolean)

export const readConfig = (dir = CONFIG) => ({
  approvers: lines(readFileSync(join(dir, 'approvers'), 'utf8')),
  since: lines(readFileSync(join(dir, 'since'), 'utf8'))[0],
})

export const gitIn = (dir) => (args, input) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim()

export const githubApi =
  (token, base = 'https://api.github.com') =>
  async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
    })
    if (!response.ok) {
      throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`)
    }
    return response.status === 204 ? undefined : response.json()
  }

const isListed = (login, approvers) => approvers.some((approver) => approver.toLowerCase() === login?.toLowerCase())

// Who made the pull request approved, or undefined.
export const approvalOf = (pr, reviews, approvers) => {
  if (isListed(pr.user?.login, approvers)) {
    return `${pr.user.login} (author)`
  }
  const last = new Map()
  reviews
    .filter((review) => review.state !== 'COMMENTED' && isListed(review.user?.login, approvers))
    .forEach((review) => last.set(review.user.login.toLowerCase(), review))
  const approval = [...last.values()].find(
    (review) => review.state === 'APPROVED' && review.commit_id === pr.head.sha,
  )
  return approval && `${approval.user.login} (review)`
}

export const settings = { pullsRetryMs: 5000 }

// GitHub may not have linked a squash commit to its pull request yet, seconds after the merge: an empty answer is
// asked again once before the commit counts as a direct push.
const pullRequestOf = async (api, sha) => {
  for (const wait of [0, settings.pullsRetryMs]) {
    await new Promise((resolve) => setTimeout(resolve, wait))
    const prs = await api(`/repos/${REPO}/commits/${sha}/pulls`)
    if (prs.length > 0) {
      return prs.find((pr) => pr.merged_at && pr.merge_commit_sha === sha)
    }
  }
  return undefined
}

const reviewsOf = async (api, number) => {
  const reviews = []
  for (let page = 1; ; page++) {
    const batch = await api(`/repos/${REPO}/pulls/${number}/reviews?per_page=100&page=${page}`)
    reviews.push(...batch)
    if (batch.length < 100) {
      return reviews
    }
  }
}

const treeAt = (git, treeish, path) => {
  try {
    return git(['rev-parse', `${treeish}:${path}`])
  } catch {
    return ''
  }
}

const subtrees = (git, treeish) => PATHS.map((path) => `${path} ${treeAt(git, treeish, path)}`).join('\n')

// The guarded folders the commits change, as a message names them.
const foldersOf = (git, shas) =>
  PATHS.filter((path) => shas.some((sha) => treeAt(git, sha, path) !== treeAt(git, `${sha}^`, path)))

export const revertedBy = (message) => [...message.matchAll(/This reverts commit ([0-9a-f]{40})/g)].map((m) => m[1])

// The tree of `tree` with `shas` reverted in that order, or undefined when one of them conflicts. With
// `keepConflicts`, the tree with the conflict markers instead.
export const revertTree = (git, tree, shas, keepConflicts = false) => {
  let result = tree
  for (const sha of shas) {
    try {
      result = git(['merge-tree', '--write-tree', `--merge-base=${sha}`, result, `${sha}^`]).split('\n')[0]
    } catch (error) {
      if (!keepConflicts) {
        return undefined
      }
      result = String(error.stdout).split('\n')[0]
    }
  }
  return result
}

// `checked`: the commits the walk met before this one, none of them a revert. A commit off the branch's line (a side
// branch's) is never one: reverting a commit that removed something would bring it in unapproved.
const isRevert = (git, sha, named, checked) =>
  named.length > 0 &&
  named.every((target) => checked.has(target)) &&
  revertTree(git, `${sha}^`, named) !== undefined &&
  subtrees(git, revertTree(git, `${sha}^`, named)) === subtrees(git, sha)

// The offending commits of `sha`'s history, oldest first, each with its pull request (undefined for a direct push).
export const offendingCommits = async ({ git, api, sha, since, approvers }) => {
  git(['merge-base', '--is-ancestor', since, sha])
  const touching = git(['log', '--first-parent', '--reverse', '--format=%H', `${since}..${sha}`, '--', ...PATHS])
    .split('\n')
    .filter(Boolean)
  const checked = new Set()
  const reverted = new Set()
  const unapproved = []
  for (const commit of touching) {
    const named = revertedBy(git(['log', '-1', '--format=%B', commit]))
    if (isRevert(git, commit, named, checked)) {
      named.forEach((target) => reverted.add(target))
      continue
    }
    checked.add(commit)
    const pr = await pullRequestOf(api, commit)
    const approval = pr && approvalOf(pr, await reviewsOf(api, pr.number), approvers)
    console.log(`${commit} ${pr ? `#${pr.number}` : 'no pull request'}: ${approval ? `approved by ${approval}` : 'not approved'}`)
    if (!approval) {
      unapproved.push({ sha: commit, pr })
    }
  }
  return unapproved.filter(({ sha: commit }) => !reverted.has(commit))
}

export const revertMessage = (shas, folders = PATHS) =>
  [
    `Revert unapproved kayak-financial change ${shas.map((sha) => sha.slice(0, 10)).join(' ')}`,
    '',
    `A change under ${folders.join(' and ')} reached the branch without the approval of a kayak-financial approver (PMC-7078).`,
    '',
    ...shas.map((sha) => `This reverts commit ${sha}.`),
  ].join('\n')

const mentions = (logins) => [...new Set(logins.filter(Boolean))].map((login) => `@${login}`).join(' ')

// One line per paragraph: a comment shows every line break.
const commentBody = ({ approvers, merger, folders, revert }) =>
  [
    [
      `${mentions([...approvers, merger])}: this change under ${folders.map((folder) => `\`${folder}\``).join(' and ')}`,
      'reached the branch without the approval of a kayak-financial approver, so Kayak was not deployed with it, and',
      revert.pushed
        ? `it was reverted by ${revert.sha}.`
        : `its revert conflicts: pull request #${revert.pr} reverts it and needs its conflicts resolved, then merging.`,
    ].join(' '),
    [
      'To land it again: open a new pull request that brings it back (for example `git revert <the revert commit>` on',
      'a new branch), have a kayak-financial approver approve its final commit (or be its author), then merge it.',
    ].join(' '),
  ].join('\n\n')

const comment = async (api, { sha, pr }, body) => {
  if (pr) {
    await api(`/repos/${REPO}/issues/${pr.number}/comments`, { method: 'POST', body: { body } })
    return
  }
  await api(`/repos/${REPO}/commits/${sha}/comments`, { method: 'POST', body: { body } })
}

const mergerOf = async (api, { sha, pr }) =>
  pr ? (await api(`/repos/${REPO}/pulls/${pr.number}`)).merged_by?.login : (await api(`/repos/${REPO}/commits/${sha}`)).author?.login

// Reverts the offending commits of the branch's tip and pushes the revert, newest offending commit first. A tip
// that moved meanwhile is read again (another run may have reverted them already). Answers what it did.
export const revertTip = async ({ git, api, branch, since, approvers, attempts = 3 }) => {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    git(['fetch', '-q', 'origin', `refs/heads/${branch}`])
    const tip = git(['rev-parse', 'FETCH_HEAD'])
    const offending = await offendingCommits({ git, api, sha: tip, since, approvers })
    if (offending.length === 0) {
      return { offending, revert: undefined }
    }
    const shas = offending.map(({ sha }) => sha).reverse()
    const message = revertMessage(shas, foldersOf(git, shas))
    const tree = revertTree(git, tip, shas)
    const conflicts = tree === undefined
    const commit = git(
      ['commit-tree', conflicts ? revertTree(git, tip, shas, true) : tree, '-p', tip, '-F', '-'],
      message,
    )
    if (conflicts) {
      const head = `kayak-financial-guard/revert-${shas[0].slice(0, 10)}`
      if (git(['ls-remote', 'origin', `refs/heads/${head}`])) {
        const [open] = await api(`/repos/${REPO}/pulls?head=${REPO.split('/')[0]}:${head}&state=open`)
        if (!open) {
          throw new Error(`branch ${head} exists with no open pull request: merge a revert of ${shas.join(', ')} by hand`)
        }
        return { offending, revert: { pushed: false, pr: open.number, existing: true } }
      }
      git(['push', '-q', 'origin', `${commit}:refs/heads/${head}`])
      const pr = await api(`/repos/${REPO}/pulls`, {
        method: 'POST',
        body: {
          base: branch,
          head,
          title: message.split('\n')[0],
          body: `${message}\n\nThe revert conflicts: resolve the conflict markers, then merge.`,
        },
      })
      return { offending, revert: { pushed: false, pr: pr.number } }
    }
    try {
      git(['push', '-q', 'origin', `${commit}:refs/heads/${branch}`])
      return { offending, revert: { pushed: true, sha: commit } }
    } catch (error) {
      console.log(`push of the revert refused (attempt ${attempt}): ${error.stderr}`)
    }
  }
  throw new Error(`the revert could not be pushed to ${branch} in ${attempts} attempts`)
}

export const guardBranch = async ({ git, api, branch, sha, config }) => {
  const { approvers, since } = config
  const offending = await offendingCommits({ git, api, sha, since, approvers })
  if (offending.length === 0) {
    console.log(`no unapproved change under ${PATHS.join(' or ')} in ${sha}`)
    return true
  }
  const shas = offending.map(({ sha: c }) => c)
  console.log(`::error::unapproved change under ${foldersOf(git, shas).join(' and ')}: ${shas.join(', ')}`)
  const { offending: atTip, revert } = await revertTip({ git, api, branch, since, approvers })
  if (!revert) {
    console.log(`the tip of ${branch} has them reverted already`)
    return false
  }
  if (revert.existing) {
    console.log(`::error::the revert conflicts and waits in https://github.com/${REPO}/pull/${revert.pr}`)
    return false
  }
  console.log(revert.pushed ? `reverted by ${revert.sha}` : `the revert conflicts: pull request #${revert.pr}`)
  const seen = new Set()
  for (const commit of atTip) {
    const key = commit.pr ? `pr ${commit.pr.number}` : commit.sha
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    const folders = foldersOf(git, [commit.sha])
    await comment(api, commit, commentBody({ approvers, merger: await mergerOf(api, commit), folders, revert }))
  }
  return false
}

export const prStatus = async ({ api, statusApi, number, config }) => {
  const pr = await api(`/repos/${REPO}/pulls/${number}`)
  const files = []
  for (let page = 1; page <= 30; page++) {
    const batch = await api(`/repos/${REPO}/pulls/${number}/files?per_page=100&page=${page}`)
    files.push(...batch)
    if (batch.length < 100) {
      break
    }
  }
  const names = files.flatMap(({ filename, previous_filename }) => [filename, previous_filename])
  if (!names.some((name) => PATHS.some((path) => name?.startsWith(`${path}/`)))) {
    console.log(`#${number} does not touch ${PATHS.join(' or ')}`)
    return undefined
  }
  const approval = approvalOf(pr, await reviewsOf(api, number), config.approvers)
  const status = {
    state: approval ? 'success' : 'failure',
    context: STATUS_CONTEXT,
    description: approval
      ? `approved by ${approval}`
      : `needs the approval of ${config.approvers.join(', ')} on this commit (merged without it, it is reverted)`.slice(0, 140),
  }
  await statusApi(`/repos/${REPO}/statuses/${pr.head.sha}`, { method: 'POST', body: status })
  console.log(`#${number} ${pr.head.sha}: ${status.state}, ${status.description}`)
  return status
}

const main = async (mode) => {
  const config = readConfig()
  const api = githubApi(process.env.GH_TOKEN)
  if (mode === 'pr') {
    await prStatus({ api, statusApi: githubApi(process.env.STATUS_TOKEN), number: process.env.PR_NUMBER, config })
    return
  }
  if (mode !== 'branch') {
    throw new Error(`unknown mode ${mode}: branch or pr`)
  }
  const git = gitIn(process.env.REPO_DIR)
  const fine = await guardBranch({ git, api, branch: process.env.GIT_BRANCH, sha: process.env.GIT_SHA, config })
  process.exitCode = fine ? 0 : 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv[2])
}
