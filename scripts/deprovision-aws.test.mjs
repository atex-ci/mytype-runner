// node --test scripts/deprovision-aws.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { account, system } from './aws-test-helpers.mjs'
import { deprovisionAws, environmentFileText, planLines } from './deprovision-aws.mjs'
import { provisionAws } from './provision-aws.mjs'

const APP = 'contributor-demo-dev'
const config = {
  CONVOX_RACK: 'atex-development/atex-dev',
  PUBLIC_URLS: 'AUTH_URL:portal',
  PROVISION: 'database,bucket',
}
const SECRET = 'racks-postgres/dev-racks-postgres/contributor_demo_dev'
const ENV_FILE = 'CONVOX_RACK=atex-development/atex-dev\nENV_TYPE=dev\nPROVISION=database,bucket\n'

const provisioned = () => {
  const aws = account()
  provisionAws({ config, app: APP, product: 'contributor', aws: aws.aws, log: () => {} })
  aws.state.objects.push('submissions/1/a')
  aws.state.uploads.push({ Key: 'submissions/2/b', UploadId: 'u1' })
  aws.state.calls.length = 0
  return aws
}

const deprovision = (aws, overrides = {}) => {
  const logs = []
  deprovisionAws({ config: { ...config, ...overrides }, app: APP, aws: aws.aws, log: (line) => logs.push(line) })
  return logs
}

describe('deprovisionAws', () => {
  it('drops the database and role, schedules their secret for deletion, empties the bucket and deletes its stack', () => {
    const aws = provisioned()

    deprovision(aws)

    assert.deepEqual(aws.state.roles, [])
    assert.deepEqual(aws.state.databases, [])
    assert.deepEqual(aws.state.deletedSecrets, [SECRET])
    assert.deepEqual(aws.state.objects, [])
    assert.deepEqual(aws.state.uploads, [])
    assert.equal(aws.state.stacks[`${APP}-resources`], undefined)
    const order = aws.state.calls.map(([call]) => call)
    assert.ok(order.indexOf('s3 rm') < order.indexOf('cloudformation delete-stack'))
    assert.ok(order.indexOf('rds-data execute-statement') < order.indexOf('secretsmanager delete-secret'))
    assert.ok(
      aws.state.statements.some(({ sql }) => sql === 'DROP DATABASE IF EXISTS contributor_demo_dev WITH (FORCE)')
    )
  })

  it('drops the other databases of DATABASES before the role that owns them', () => {
    const aws = account()
    provisionAws({ config: { ...config, DATABASES: 'analysis' }, app: APP, product: 'insights', aws: aws.aws, log: () => {} })
    aws.state.statements.length = 0

    deprovision(aws, { DATABASES: 'analysis' })

    assert.deepEqual(aws.state.databases, [])
    assert.deepEqual(aws.state.roles, [])
    const drops = aws.state.statements.map(({ sql }) => sql)
    assert.deepEqual(drops, [
      'DROP DATABASE IF EXISTS contributor_demo_dev_analysis WITH (FORCE)',
      'DROP DATABASE IF EXISTS contributor_demo_dev WITH (FORCE)',
      'DROP ROLE IF EXISTS contributor_demo_dev',
    ])
  })

  it('deletes nothing for a file without PROVISION', () => {
    const aws = provisioned()

    deprovision(aws, { PROVISION: '' })

    assert.deepEqual(aws.state.calls, [])
  })

  it('goes on where a failed run stopped: what is gone already is skipped', () => {
    const aws = provisioned()
    deprovision(aws)
    aws.state.calls.length = 0

    const logs = deprovision(aws)

    assert.ok(logs.some((line) => line.endsWith('is scheduled for deletion: its database was dropped already')))
    assert.ok(logs.some((line) => line.startsWith('No stack')))
    const repeated = [
      'cloudformation delete-stack',
      's3 rm',
      'secretsmanager delete-secret',
      'rds-data execute-statement',
    ]
    assert.ok(!aws.state.calls.some(([call]) => repeated.includes(call)))
  })

  it('lets an install of the same environment restore the secret and use its password again', () => {
    const aws = provisioned()
    const password = JSON.parse(aws.state.secrets[SECRET]).password
    deprovision(aws)
    aws.state.statements.length = 0

    const logs = []
    provisionAws({ config, app: APP, product: 'contributor', aws: aws.aws, log: (line) => logs.push(line) })

    assert.deepEqual(aws.state.deletedSecrets, [])
    assert.ok(logs.includes(`Restored ${SECRET}, scheduled for deletion by an earlier destroy`))
    const created = `CREATE ROLE contributor_demo_dev LOGIN PASSWORD '${password}'`
    assert.ok(aws.state.statements.some(({ sql }) => sql === created))
    assert.deepEqual(aws.state.databases, ['contributor_demo_dev'])
  })

  it('refuses a secret or a stack the install did not make for this environment, and deletes nothing', () => {
    const notOurs = account({
      secrets: { [SECRET]: '{}' },
      secretTags: { [SECRET]: [{ Key: 'ManagedBy', Value: 'someone' }] },
      roles: ['contributor_demo_dev'],
    })
    assert.throws(() => deprovision(notOurs, { PROVISION: 'database' }), /not made by the install/)
    assert.deepEqual(notOurs.state.roles, ['contributor_demo_dev'])

    const otherStack = account({
      stacks: { [`${APP}-resources`]: { Tags: [{ Key: 'ManagedBy', Value: 'mytype-runner' }, { Key: 'Environment', Value: 'other' }] } },
    })
    assert.throws(() => deprovision(otherStack, { PROVISION: 'bucket' }), /not made by the install/)
    assert.ok(otherStack.state.stacks[`${APP}-resources`])
  })
})

describe('environmentFileText', () => {
  const github = (answers) => async (path) => {
    const found = Object.entries(answers).find(([prefix]) => path.startsWith(prefix))?.[1]
    return found
      ? { status: 200, text: async () => found, json: async () => found }
      : { status: 404, text: async () => '', json: async () => [] }
  }
  const where = { product: 'contributor', environment: APP, branch: 'main' }

  it('reads the file on the branch', async () => {
    const get = github({ [`contents/apps/contributor/deploy/${APP}.env?ref=main`]: ENV_FILE })

    assert.equal(await environmentFileText(where, get), ENV_FILE)
  })

  it('reads it before the commit that removed it, for a rerun after the destroy', async () => {
    const get = github({
      commits: [{ sha: 'removal', parents: [{ sha: 'before' }] }],
      [`contents/apps/contributor/deploy/${APP}.env?ref=before`]: ENV_FILE,
    })

    assert.equal(await environmentFileText(where, get), ENV_FILE)
  })

  it('reads the file of a product that moved, on the branch or before the commit that removed it (PMC-7494)', async () => {
    const kayak = { product: 'kayak', environment: 'kayak-test', branch: 'main' }
    const file = 'contents/subscription/kayak/deploy/kayak-test.env'
    assert.equal(await environmentFileText(kayak, github({ [`${file}?ref=main`]: ENV_FILE })), ENV_FILE)

    const portal = 'content/contributor/deploy'
    const get = github({
      commits: [{ sha: 'removal', parents: [{ sha: 'before' }] }],
      [`contents/${portal}/${APP}.env?ref=before`]: ENV_FILE,
    })
    assert.equal(await environmentFileText(where, get), ENV_FILE)
  })

  it('reads the latest file removed, whichever folder it was in: a move removes it from the other one', async () => {
    const removed = (sha, date) => [{ parents: [{ sha }], commit: { committer: { date } } }]
    const kayak = { product: 'kayak', environment: 'kayak-test', branch: 'main' }
    const history = (oldFolder, newFolder) =>
      github({
        [`commits?path=${encodeURIComponent('apps/kayak/deploy/kayak-test.env')}`]: removed('old', oldFolder),
        [`commits?path=${encodeURIComponent('subscription/kayak/deploy/kayak-test.env')}`]: removed('new', newFolder),
        'contents/apps/kayak/deploy/kayak-test.env?ref=old': 'IN=apps',
        'contents/subscription/kayak/deploy/kayak-test.env?ref=new': 'IN=subscription',
      })
    assert.equal(await environmentFileText(kayak, history('2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z')), 'IN=subscription')
    assert.equal(await environmentFileText(kayak, history('2026-12-20T00:00:00Z', '2026-12-01T00:00:00Z')), 'IN=apps')
  })

  it('is nothing for an environment that never had a file', async () => {
    assert.equal(await environmentFileText(where, github({})), undefined)
  })
})

describe('planLines', () => {
  it("gives the rack, PROVISION and the role of the rack's account", () => {
    assert.deepEqual(planLines(ENV_FILE, () => system()), [
      'rack=atex-development/atex-dev',
      'provision=database,bucket',
      'databases=',
      'role=arn:aws:iam::614675827434:role/mytype-runner-install',
      'region=eu-west-1',
      'logging=false',
    ])
  })

  it('gives DATABASES, the other databases the deprovision drops', () => {
    assert.ok(planLines(`${ENV_FILE}DATABASES=analysis\n`, () => system()).includes('databases=analysis'))
  })

  it('says whether the install created the logging, on any rack: the logging job deletes it', () => {
    assert.deepEqual(planLines('CONVOX_RACK=atex-cloud/lac-prod\nLOGGING=true\n', () => system()), [
      'rack=',
      'provision=',
      'databases=',
      'role=',
      'region=',
      'logging=true',
    ])
  })

  it('is empty without a file or without PROVISION: the deprovision job is skipped', () => {
    for (const text of [undefined, 'CONVOX_RACK=atex-cloud/lac-prod\n']) {
      assert.deepEqual(planLines(text, () => system()), ['rack=', 'provision=', 'databases=', 'role=', 'region=', 'logging=false'])
    }
  })
})
