// node --test scripts/provision-aws.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { account, CLUSTER_ARN, PROVISIONER_ARN } from './aws-test-helpers.mjs'
import {
  bucketName,
  databaseList,
  databaseName,
  databaseVariable,
  installRoleFor,
  provisionAws,
  provisionList,
  provisionMail,
  rackStack,
  uploadOrigin,
} from './provision-aws.mjs'

const config = {
  TARGET: 'convox',
  CONVOX_RACK: 'atex-development/atex-dev',
  CONVOX_APP: 'contributor-demo-dev',
  ENV_TYPE: 'dev',
  PUBLIC_URLS: 'AUTH_URL:portal,KEYCLOAK_PUBLIC_URL:keycloak,API_BASE_URL:api',
  PROVISION: 'database,bucket',
}
const APP = 'contributor-demo-dev'
const provision = (aws, overrides = {}) => {
  const logs = []
  const result = provisionAws({
    config: { ...config, ...overrides },
    app: APP,
    product: 'contributor',
    aws,
    log: (line) => logs.push(line),
  })
  return { ...result, logs }
}

describe('provisionList', () => {
  it('is empty without PROVISION, the resources otherwise', () => {
    assert.deepEqual(provisionList({}), [])
    assert.deepEqual(provisionList({ PROVISION: '' }), [])
    assert.deepEqual(provisionList({ PROVISION: 'database, bucket' }), ['database', 'bucket'])
    assert.deepEqual(provisionList({ PROVISION: 'database,bucket,mail' }), ['database', 'bucket', 'mail'])
  })

  it('refuses what the install cannot create', () => {
    assert.throws(() => provisionList({ PROVISION: 'database,queue' }), /cannot create: queue/)
  })
})

describe('databaseList', () => {
  it('is empty without DATABASES, the names otherwise, each with its variable', () => {
    assert.deepEqual(databaseList(config), [])
    assert.deepEqual(databaseList({ ...config, DATABASES: ' analysis, ' }), ['analysis'])
    assert.equal(databaseVariable('analysis'), 'ANALYSIS_DATABASE_URL')
  })

  it('refuses a name that is not a database name, and databases without the database they go beside', () => {
    assert.throws(() => databaseList({ ...config, DATABASES: 'analysis;drop' }), /not a database name/)
    assert.throws(() => databaseList({ ...config, DATABASES: 'Analysis' }), /not a database name/)
    assert.throws(() => databaseList({ ...config, PROVISION: 'bucket', DATABASES: 'analysis' }), /only with PROVISION=database/)
  })
})

describe('installRoleFor', () => {
  it("is the role of the rack's account when there is something to provision", () => {
    assert.deepEqual(installRoleFor(config), {
      role: 'arn:aws:iam::614675827434:role/mytype-runner-install',
      region: 'eu-west-1',
    })
  })

  it('is nothing without PROVISION, on any rack', () => {
    assert.equal(installRoleFor({ CONVOX_RACK: 'atex-cloud/newsbeat-prod' }), undefined)
  })

  it('refuses a rack whose account has no role', () => {
    assert.throws(() => installRoleFor({ ...config, CONVOX_RACK: 'atex-cloud/staging3' }), /no role for it/)
  })
})

describe('the names', () => {
  it('names the bucket after the rack and the environment, the database after the environment', () => {
    assert.equal(rackStack('atex-development/atex-dev'), 'atex-dev')
    assert.equal(bucketName('atex-development/atex-dev', APP), 'atex-dev-contributor-demo-dev-files')
    assert.equal(databaseName(APP), 'contributor_demo_dev')
  })

  it("allows the uploads from the portal's URL, lowercased as a browser sends it", () => {
    assert.equal(
      uploadOrigin(config, APP, 'atex-Route-1VIM60JZT7VDC-2038118370.eu-west-1.convox.site'),
      'https://contributor-demo-dev-portal.atex-route-1vim60jzt7vdc-2038118370.eu-west-1.convox.site'
    )
    assert.throws(() => uploadOrigin({}, APP, 'host'), /names no service/)
  })
})

const RELAY = {
  host: 'smtp.ethereal.email',
  port: '587',
  secure: 'false',
  requireTls: 'true',
  user: 'box@ethereal.email',
  password: 'relay-password',
  fromAddress: 'box@ethereal.email',
  fromName: 'Contributor portal (dev)',
}

describe('provisionMail', () => {
  it("sets the relay of the rack's secret on the app, its password masked, and creates nothing", () => {
    const { state, aws } = account({ secrets: { 'racks-mail/ethereal': JSON.stringify(RELAY) } })

    const { variables, logs } = provision(aws, { PROVISION: 'mail' })

    assert.deepEqual(variables, {
      SMTP_HOST: 'smtp.ethereal.email',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
      SMTP_REQUIRE_TLS: 'true',
      SMTP_USER: 'box@ethereal.email',
      SMTP_PASSWORD: 'relay-password',
      NOTIFICATIONS_FROM_ADDRESS: 'box@ethereal.email',
      NOTIFICATIONS_FROM_NAME: 'Contributor portal (dev)',
    })
    assert.ok(logs.includes('::add-mask::relay-password'))
    assert.ok(!state.calls.some(([call]) => call === 'secretsmanager create-secret' || call === 'cloudformation deploy'))
  })

  it('refuses a rack without a relay, and a relay without its secret or a field of it', () => {
    const { aws } = account({ secrets: { 'racks-mail/ethereal': JSON.stringify({ ...RELAY, password: '' }) } })
    const log = () => {}

    assert.throws(() => provisionMail(aws, { config: { CONVOX_RACK: 'atex-cloud/staging3' }, log }), /has no relay/)
    assert.throws(() => provisionMail(aws, { config, log }), /has no password/)
    assert.throws(() => provisionMail(account().aws, { config, log }), /does not exist/)
  })
})

describe('provisionAws', () => {
  it('provisions nothing and calls nothing without PROVISION', () => {
    const { state, aws } = account()

    assert.deepEqual(provision(aws, { PROVISION: undefined }), { variables: {}, policyArn: undefined, logs: [] })
    assert.deepEqual(state.calls, [])
  })

  it('creates the bucket stack with the CORS origin of the portal, and gives its variables and policy', () => {
    const { state, aws } = account()

    const result = provision(aws, { PROVISION: 'bucket' })

    const deploy = state.calls.find(([call]) => call === 'cloudformation deploy')
    assert.ok(deploy)
    assert.deepEqual(result.variables, {
      S3_BUCKET: 'atex-dev-contributor-demo-dev-files',
      S3_REGION: 'eu-west-1',
      MEDIA_UPLOAD_ORIGINS: 'https://atex-dev-contributor-demo-dev-files.s3.eu-west-1.amazonaws.com',
    })
    assert.equal(result.policyArn, 'arn:aws:iam::614675827434:policy/mytype-runner/contributor-demo-dev-access')
    assert.ok(!state.calls.some(([call]) => call.startsWith('rds')))
  })

  it('creates the secret first, then the role, the database and the keycloak schema as the provisioner', () => {
    const { state, aws } = account()

    const { variables, logs } = provision(aws, { PROVISION: 'database' })

    const secret = JSON.parse(state.secrets['racks-postgres/dev-racks-postgres/contributor_demo_dev'])
    assert.equal(
      variables.DATABASE_URL,
      `postgres://contributor_demo_dev:${secret.password}@dev-racks-postgres.cluster-abc.eu-west-1.rds.amazonaws.com:5432/contributor_demo_dev`
    )
    assert.equal(secret.url, variables.DATABASE_URL)
    assert.match(secret.password, /^[0-9a-f]{48}$/)
    assert.ok(logs.includes(`::add-mask::${secret.password}`))
    assert.ok(logs.includes(`::add-mask::${secret.url}`))
    assert.deepEqual(
      state.statements.filter(({ sql }) => !sql.startsWith('SELECT')).map(({ database, sql }) => [database, sql.split(' PASSWORD')[0]]),
      [
        ['postgres', 'CREATE ROLE contributor_demo_dev LOGIN'],
        ['postgres', 'CREATE DATABASE contributor_demo_dev OWNER contributor_demo_dev'],
        ['postgres', 'REVOKE ALL ON DATABASE contributor_demo_dev FROM PUBLIC'],
        ['contributor_demo_dev', 'CREATE SCHEMA IF NOT EXISTS keycloak AUTHORIZATION contributor_demo_dev'],
      ]
    )
    assert.ok(state.statements.every(({ resourceArn, secretArn }) => resourceArn === CLUSTER_ARN && secretArn === PROVISIONER_ARN))
    const created = state.calls.findIndex(([call]) => call === 'secretsmanager create-secret')
    const role = state.calls.findIndex(([call, input]) => call === 'rds-data execute-statement' && input.sql.startsWith('CREATE ROLE'))
    assert.ok(created < role)
  })

  it('creates the other databases of DATABASES, owned by the role, each URL in its variable and masked', () => {
    const { state, aws } = account()

    const { variables, logs } = provision(aws, { PROVISION: 'database', DATABASES: 'analysis' })

    const secret = JSON.parse(state.secrets['racks-postgres/dev-racks-postgres/contributor_demo_dev'])
    const url = `postgres://contributor_demo_dev:${secret.password}@dev-racks-postgres.cluster-abc.eu-west-1.rds.amazonaws.com:5432/contributor_demo_dev_analysis`
    assert.deepEqual(variables, { DATABASE_URL: secret.url, ANALYSIS_DATABASE_URL: url })
    assert.ok(logs.includes(`::add-mask::${url}`))
    assert.deepEqual(
      state.statements.filter(({ sql }) => /contributor_demo_dev_analysis/.test(sql) && !sql.startsWith('SELECT')).map(({ database, sql }) => [database, sql]),
      [
        ['postgres', 'CREATE DATABASE contributor_demo_dev_analysis OWNER contributor_demo_dev'],
        ['postgres', 'REVOKE ALL ON DATABASE contributor_demo_dev_analysis FROM PUBLIC'],
      ]
    )
    assert.deepEqual(state.databases, ['contributor_demo_dev', 'contributor_demo_dev_analysis'])
  })

  it('creates on a rerun only the other databases that are missing', () => {
    const { state, aws } = account()
    provision(aws, { PROVISION: 'database', DATABASES: 'analysis' })
    state.statements.length = 0

    provision(aws, { PROVISION: 'database', DATABASES: 'analysis' })

    assert.ok(!state.statements.some(({ sql }) => sql.startsWith('CREATE DATABASE')))
  })

  it("picks up a failed run's secret: the same password, only what is missing created", () => {
    const secret = JSON.stringify({ password: 'kept', url: 'postgres://contributor_demo_dev:kept@host:5432/contributor_demo_dev' })
    const { state, aws } = account({
      secrets: { 'racks-postgres/dev-racks-postgres/contributor_demo_dev': secret },
      roles: ['contributor_demo_dev'],
    })

    const { variables } = provision(aws, { PROVISION: 'database' })

    assert.equal(variables.DATABASE_URL, 'postgres://contributor_demo_dev:kept@host:5432/contributor_demo_dev')
    assert.ok(!state.calls.some(([call]) => call === 'secretsmanager create-secret'))
    assert.deepEqual(
      state.statements.filter(({ sql }) => sql.startsWith('CREATE')).map(({ sql }) => sql.split(' ').slice(0, 2).join(' ')),
      ['CREATE DATABASE', 'CREATE SCHEMA']
    )
  })

  it('refuses a role of that name that has no secret: it is not the install\'s, and nothing is created', () => {
    const { state, aws } = account({ roles: ['contributor_demo_dev'] })

    assert.throws(() => provision(aws, { PROVISION: 'database' }), /exists on dev-racks-postgres without the secret/)
    assert.ok(!state.calls.some(([call]) => call === 'secretsmanager create-secret'))
    assert.ok(!state.statements.some(({ sql }) => sql.startsWith('CREATE')))
  })
})
