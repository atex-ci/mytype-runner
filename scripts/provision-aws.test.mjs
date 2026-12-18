// node --test scripts/provision-aws.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { account, CLUSTER_ARN, PROVISIONER_ARN, system } from './aws-test-helpers.mjs'
import {
  bucketName,
  databaseList,
  databaseName,
  databaseVariable,
  ensureRacksPostgres,
  installRoleFor,
  provisionAws,
  provisionList,
  provisionMail,
  postgresStackName,
  rackOf,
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
  it("is the role of the account of the rack's stack, as Convox lists it, on any rack", () => {
    const asked = []
    const systemOf = (rack) => {
      asked.push(rack)
      return system('103826127765')
    }
    assert.deepEqual(installRoleFor({ ...config, CONVOX_RACK: 'atex-cloud/staging3' }, systemOf), {
      role: 'arn:aws:iam::103826127765:role/mytype-runner-install',
      region: 'eu-west-1',
      account: '103826127765',
    })
    assert.deepEqual(asked, ['atex-cloud/staging3'])
  })

  it('is nothing without PROVISION, and Convox is not asked', () => {
    assert.equal(
      installRoleFor({ CONVOX_RACK: 'atex-cloud/newsbeat-prod' }, () => assert.fail('Convox was asked')),
      undefined
    )
  })

  it('refuses a rack whose stack Convox does not list', () => {
    assert.throws(() => installRoleFor(config, () => ({ outputs: {} })), /its AWS account is unknown/)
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

  it("allows the uploads from the portal's custom domain when it has one", () => {
    assert.equal(
      uploadOrigin({ ...config, DOMAINS: 'keycloak:auth.Example.it,portal:Example.it' }, APP, 'router.convox.site'),
      'https://example.it'
    )
    assert.equal(
      uploadOrigin({ ...config, DOMAINS: 'keycloak:auth.example.it' }, APP, 'router.convox.site'),
      'https://contributor-demo-dev-portal.router.convox.site'
    )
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

    assert.throws(() => provisionMail(aws, { config: { CONVOX_RACK: 'atex-cloud/staging3' }, log }), /racks-mail\/default of the mail relay of atex-cloud\/staging3 does not exist/)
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

// A rack of a VPC with no racks' Postgres yet
const NEW_RACK = {
  'new-rack': {
    StackId: 'arn:aws:cloudformation:eu-south-1:103826127765:stack/new-rack/1',
    Outputs: [
      { OutputKey: 'RouterHost', OutputValue: 'new-Route-1.eu-south-1.convox.site' },
      { OutputKey: 'Vpc', OutputValue: 'vpc-new' },
      { OutputKey: 'Vpccidr', OutputValue: '10.149.0.0/16' },
      { OutputKey: 'Subnets', OutputValue: 'subnet-a,subnet-b' },
    ],
  },
}

describe('rackOf', () => {
  it("reads the region of the rack's stack, and its private subnets, the public ones on a rack without", () => {
    const { aws } = account({ stacks: NEW_RACK })
    assert.deepEqual(rackOf(aws, 'atex-development/atex-dev'), {
      routerHost: 'atex-Route-1VIM60JZT7VDC-2038118370.eu-west-1.convox.site',
      vpc: 'vpc-dev',
      region: 'eu-west-1',
      subnets: ['subnet-private0', 'subnet-private1'],
      cidr: '10.85.0.0/16',
    })
    assert.equal(rackOf(aws, 'atex-cloud/new-rack').region, 'eu-south-1')
    assert.deepEqual(rackOf(aws, 'atex-cloud/new-rack').subnets, ['subnet-a', 'subnet-b'])
  })
})

describe('ensureRacksPostgres', () => {
  const log = () => {}

  it('uses the Postgres the VPC has, creating nothing', () => {
    const { state, aws } = account()
    const cluster = ensureRacksPostgres(aws, rackOf(aws, 'atex-development/atex-dev'), log)
    assert.equal(cluster.DBClusterIdentifier, 'dev-racks-postgres')
    assert.ok(!state.calls.some(([call]) => call === 'cloudformation deploy'))
  })

  it('creates, in a VPC without one, the stack racks-postgres-<vpc> and its provisioner as the master', () => {
    const { state, aws } = account({ stacks: NEW_RACK })
    const logs = []

    const cluster = ensureRacksPostgres(aws, rackOf(aws, 'atex-cloud/new-rack'), (line) => logs.push(line))

    assert.equal(postgresStackName('vpc-new'), 'racks-postgres-vpc-new')
    assert.equal(cluster.DBClusterIdentifier, 'racks-postgres-vpc-new')
    assert.ok(state.calls.some(([call]) => call === 'cloudformation deploy'))
    const secret = JSON.parse(state.secrets['racks-postgres/racks-postgres-vpc-new/provisioner'])
    assert.equal(secret.username, 'provisioner')
    assert.equal(secret.host, 'racks-postgres-vpc-new.cluster-abc.eu-west-1.rds.amazonaws.com')
    assert.deepEqual(state.secretTags['racks-postgres/racks-postgres-vpc-new/provisioner'], [
      { Key: 'ManagedBy', Value: 'mytype-runner' },
    ])
    assert.ok(logs.includes(`::add-mask::${secret.password}`))
    const asMaster = state.statements.filter(({ secretArn }) => secretArn.includes('rds!cluster-racks-postgres-vpc-new'))
    assert.deepEqual(
      asMaster.map(({ sql }) => sql.replace(secret.password, '<password>')),
      [
        "SELECT count(*) FROM pg_roles WHERE rolname = 'provisioner'",
        "CREATE ROLE provisioner LOGIN CREATEDB CREATEROLE PASSWORD '<password>'",
        "ALTER ROLE provisioner SET createrole_self_grant = 'set, inherit'",
      ]
    )
  })

  it("passes the rack's private subnets and CIDR to the stack, tagged as the install's", () => {
    const { aws } = account()
    const runs = []
    const run = aws.run
    aws.run = (args) => {
      runs.push(args)
      run(args)
    }

    ensureRacksPostgres(aws, { vpc: 'vpc-empty', subnets: ['subnet-1', 'subnet-2'], cidr: '10.1.0.0/16' }, log)

    const deploy = runs.find((args) => args[1] === 'deploy')
    assert.deepEqual(deploy.slice(deploy.indexOf('--parameter-overrides') + 1), [
      'ClusterName=racks-postgres-vpc-empty',
      'VpcId=vpc-empty',
      'SubnetIds=subnet-1,subnet-2',
      'AllowedCidr=10.1.0.0/16',
      '--tags',
      'ManagedBy=mytype-runner',
    ])
    assert.match(deploy[deploy.indexOf('--template-file') + 1], /cloudformation\/racks-postgres\.yaml$/)
  })

  it('waits for the stack another install is creating, deploying nothing', () => {
    const { state, aws } = account({
      stacks: { 'racks-postgres-vpc-busy': { StackStatus: 'CREATE_IN_PROGRESS', Outputs: [] } },
      clusters: [],
    })
    // The cluster appears once the stack is created
    const run = aws.run
    aws.run = (args) => {
      run(args)
      if (args[1] === 'wait') {
        state.clusters.push({
          DBClusterIdentifier: 'racks-postgres-vpc-busy',
          DBClusterArn: 'arn:aws:rds:eu-west-1:614675827434:cluster:racks-postgres-vpc-busy',
          DBSubnetGroup: 'group-busy',
          Endpoint: 'busy',
          Port: 5432,
          MasterUserSecret: { SecretArn: 'arn:rds!cluster-busy' },
          TagList: [{ Key: 'atex:racks-postgres', Value: 'true' }],
        })
      }
    }

    const cluster = ensureRacksPostgres(aws, { vpc: 'vpc-busy', subnets: ['a', 'b'], cidr: '10.0.0.0/16' }, log)

    assert.equal(cluster.DBClusterIdentifier, 'racks-postgres-vpc-busy')
    assert.ok(state.calls.some(([call]) => call === 'cloudformation wait'))
    assert.ok(!state.calls.some(([call]) => call === 'cloudformation deploy'))
  })

  it('refuses two Postgres in the VPC, a VPC it cannot place one in, and a provisioner without its secret', () => {
    assert.throws(
      () => ensureRacksPostgres(account({ clusters: [] }).aws, { vpc: 'vpc-x', subnets: ['a'], cidr: '10.0.0.0/16' }, log),
      /names 1 subnets/
    )
    const twice = account()
    twice.state.clusters.push({ ...twice.state.clusters[0], DBClusterIdentifier: 'again' })
    assert.throws(() => ensureRacksPostgres(twice.aws, { vpc: 'vpc-dev', subnets: [], cidr: '' }, log), /2 Aurora clusters/)
    const taken = account({ roles: ['provisioner'] })
    assert.throws(
      () => ensureRacksPostgres(taken.aws, { vpc: 'vpc-new', subnets: ['a', 'b'], cidr: '10.0.0.0/16' }, log),
      /The role provisioner exists on racks-postgres-vpc-new without the secret/
    )
  })

  it('creates the database of an environment on a rack whose VPC had no Postgres, in one install', () => {
    const { state, aws } = account({ stacks: NEW_RACK })

    const { variables } = provision(aws, { PROVISION: 'database', CONVOX_RACK: 'atex-cloud/new-rack' })

    assert.match(variables.DATABASE_URL, /@racks-postgres-vpc-new\.cluster-abc/)
    assert.ok(state.databases.includes('contributor_demo_dev'))
  })
})
