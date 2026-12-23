#!/usr/bin/env node

// What the `secrets` job of install-product.yml creates in the AWS account of the rack before it sets the app's
// variables, for an environment file with PROVISION (the installer writes it for the types a product provisions):
//   bucket    the stack <environment>-resources of cloudformation/environment-resources.yaml: the bucket
//             <rack>-<environment>-files, with the CORS rule of the portal's uploads, and the managed policy the app
//             reads it with, attached to the app's role as its IamPolicy (no access key);
//   database  the environment's role and database, of the same name, with its `keycloak` schema, on the Postgres the
//             racks of the rack's VPC share (the Aurora cluster tagged atex:racks-postgres=true), created through the
//             RDS Data API as its `provisioner` role. A VPC without one gets it first: the stack
//             racks-postgres-<vpc> of cloudformation/racks-postgres.yaml, then its `provisioner` role and that role's
//             secret, so any rack can be installed on without a step by hand but the role below. The DATABASE_URL is kept in Secrets Manager as
//             racks-postgres/<cluster>/<database>, so a rerun reuses it. With DATABASES=<name>,… (the product's other
//             databases, the installer's `databases` of atex-products/mytype), also <database>_<name> for each, owned
//             by the same role, its URL in <NAME>_DATABASE_URL;
//   mail      nothing: the relay of the rack's dev environments (mailSecret: MAIL_SECRETS, else racks-mail/default
//             of the rack's account), one test mailbox they share, is read from its secret and set on the app; the
//             destroy leaves it alone.
// The job assumes the role of cloudformation/install-role.yaml of the rack's account first (`role` prints it for the
// workflow): the account is the one of the rack's stack, which Convox lists (scripts/rack-account.mjs), so the role
// must have been deployed there once, by hand. A rerun of a failed install creates only what is missing.
//
//   ENV_FILE_CONTENT=<base64> CONVOX_TOKEN=… node scripts/provision-aws.mjs role
//       role=<arn>, region=<region> and required=<true|false> for $GITHUB_OUTPUT
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { maskCommand } from './decrypt-secrets.mjs'
import { parseEnvFile } from './env-file.mjs'
import { convoxSystem, installRoleOf } from './rack-account.mjs'

export const RESOURCES = ['bucket', 'database', 'mail']

// The variables of the app each resource sets (the installer's PROVISIONED_VARIABLES of atex-products/mytype)
export const PROVISIONED_VARIABLES = {
  bucket: ['S3_BUCKET', 'S3_REGION', 'MEDIA_UPLOAD_ORIGINS'],
  database: ['DATABASE_URL'],
  mail: [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_REQUIRE_TLS',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'NOTIFICATIONS_FROM_ADDRESS',
    'NOTIFICATIONS_FROM_NAME',
  ],
}

// The secret of the mail relay the install sets on an environment with PROVISION=mail, in the account of a rack listed
// here; any other rack's is DEFAULT_MAIL_SECRET of its account: a JSON of host, port, secure, requireTls, user, password, fromAddress, fromName. On atex-dev, a
// shared Ethereal mailbox (https://ethereal.email): it accepts every mail and delivers none, and shows them to whoever
// signs in with the same user and password.
export const MAIL_SECRETS = {
  'atex-development/atex-dev': 'racks-mail/ethereal',
}

export const DEFAULT_MAIL_SECRET = 'racks-mail/default'

/** The secret of the mail relay of a rack's dev environments. */
export const mailSecret = (rack) => MAIL_SECRETS[rack] ?? DEFAULT_MAIL_SECRET

export const RACKS_POSTGRES_TAG = 'atex:racks-postgres'

const TEMPLATE = fileURLToPath(new URL('../cloudformation/environment-resources.yaml', import.meta.url))
const POSTGRES_TEMPLATE = fileURLToPath(new URL('../cloudformation/racks-postgres.yaml', import.meta.url))
const PUBLIC_URL_ENTRY = /^[A-Z][A-Z0-9_]*:([a-z][a-z0-9-]*)/

const fail = (message) => {
  throw new Error(message)
}

const DATABASE_NAME = /^[a-z][a-z0-9]*$/

/** The variable of the URL of one of the environment's other databases (DATABASES). */
export const databaseVariable = (name) => `${name.toUpperCase()}_DATABASE_URL`

/**
 * The environment's other databases, DATABASES: none, or names of lowercase letters and digits, only with the
 * database they are created beside.
 */
export const databaseList = ({ DATABASES: list = '', ...config }) => {
  const asked = list
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  if (asked.length === 0) {
    return []
  }
  const wrong = asked.filter((name) => !DATABASE_NAME.test(name))
  if (wrong.length > 0) {
    fail(`DATABASES names what is not a database name (lowercase letters and digits): ${wrong.join(', ')}`)
  }
  if (!provisionList(config).includes('database')) {
    fail('DATABASES names databases the install creates only with PROVISION=database')
  }
  return asked
}

/** The variables of the app the install sets for what the environment file asks it to create. */
export const provisionedVariableNames = (config) => [
  ...provisionList(config).flatMap((resource) => PROVISIONED_VARIABLES[resource]),
  ...databaseList(config).map(databaseVariable),
]

/** What the environment file asks the install to create: none, or some of RESOURCES. */
export const provisionList = ({ PROVISION: list = '' }) => {
  const asked = list
    .split(',')
    .map((resource) => resource.trim())
    .filter((resource) => resource !== '')
  const unknown = asked.filter((resource) => !RESOURCES.includes(resource))
  if (unknown.length > 0) {
    fail(`PROVISION names what the install cannot create: ${unknown.join(', ')} (it creates ${RESOURCES.join(', ')})`)
  }
  return asked
}

/**
 * The role and the region of the rack's account, for an environment that has something to provision; `systemOf(rack)`
 * answers what Convox lists about the rack (convoxSystem), asked only then.
 */
export const installRoleFor = (config, systemOf) =>
  provisionList(config).length === 0 ? undefined : installRoleOf(config.CONVOX_RACK, systemOf(config.CONVOX_RACK))

/**
 * The role and the region the `secrets` job assumes: the install's, for an environment with something to provision,
 * `required`; for one with custom domains only, the same role, to read its certificates (scripts/check-certs.mjs),
 * not required: an account that has not deployed it leaves them unchecked. Nothing otherwise.
 */
export const accountRoleFor = (config, systemOf) => {
  const required = provisionList(config).length > 0
  if (!required && (config.DOMAINS ?? '').trim() === '') {
    return undefined
  }
  return { ...installRoleOf(config.CONVOX_RACK, systemOf(config.CONVOX_RACK)), required }
}

/** The stack of a rack, its name after the organization's. */
export const rackStack = (rack) => rack.split('/').at(-1)

/** The bucket of an environment: unique in S3, so it starts with the rack. */
export const bucketName = (rack, app) => `${rackStack(rack)}-${app}-files`

/** The role and the database of an environment: its name, with underscores. */
export const databaseName = (app) => app.replaceAll('-', '_')

/** Another database of the environment (DATABASES): its own database's name, then this one's. */
export const otherDatabaseName = (app, name) => `${databaseName(app)}_${name}`

/**
 * The origin the browser uploads from, that of the service of the environment's first public URL (PUBLIC_URLS, the
 * portal's): its custom domain when DOMAINS gives it one (`<service>:<host>`), where the browser then opens it,
 * otherwise the URL Convox gives it, <app>-<service>.<the rack's router host>; lowercased as a browser sends it.
 */
export const uploadOrigin = ({ PUBLIC_URLS: list = '', DOMAINS: domains = '' }, app, routerHost) => {
  const service = PUBLIC_URL_ENTRY.exec(list.split(',')[0]?.trim() ?? '')?.[1]
  if (!service) {
    fail('PUBLIC_URLS names no service: the bucket has no origin to allow')
  }
  const custom = domains
    .split(',')
    .map((entry) => entry.trim().split(':'))
    .find(([name, host]) => name === service && host)?.[1]
  return `https://${custom ?? `${app}-${service}.${routerHost}`}`.toLowerCase()
}

const outputsOf = (stack) =>
  Object.fromEntries((stack?.Outputs ?? []).map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]))

const splitList = (value = '') =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')

/**
 * The rack's router host, VPC and region, from its stack; and what a Postgres of its VPC needs: the private subnets
 * (the public ones on a rack without), the VPC's CIDR.
 */
export const rackOf = (aws, rack) => {
  const stack = aws.json(['cloudformation', 'describe-stacks', '--stack-name', rackStack(rack)]).Stacks[0]
  const outputs = outputsOf(stack)
  const privateSubnets = splitList(outputs.SubnetsPrivate)
  return {
    routerHost: outputs.RouterHost ?? fail(`The stack of ${rack} has no RouterHost`),
    vpc: outputs.Vpc,
    region: /^arn:aws[\w-]*:cloudformation:([a-z0-9-]+):/.exec(stack.StackId ?? '')?.[1] ?? outputs.AwsRegion,
    subnets: privateSubnets.length > 0 ? privateSubnets : splitList(outputs.Subnets),
    cidr: outputs.Vpccidr,
  }
}

/** The stack of the environment's bucket and policy, created or brought up to date. */
const provisionBucket = (aws, { config, app, product, routerHost }) => {
  const stack = `${app}-resources`
  const bucket = bucketName(config.CONVOX_RACK, app)
  aws.run([
    'cloudformation',
    'deploy',
    '--stack-name',
    stack,
    '--template-file',
    TEMPLATE,
    '--capabilities',
    'CAPABILITY_NAMED_IAM',
    '--no-fail-on-empty-changeset',
    '--parameter-overrides',
    `Environment=${app}`,
    `BucketName=${bucket}`,
    `UploadOrigin=${uploadOrigin(config, app, routerHost)}`,
    '--tags',
    `Product=${product}`,
    `Environment=${app}`,
    'ManagedBy=mytype-runner',
  ])
  const outputs = outputsOf(aws.json(['cloudformation', 'describe-stacks', '--stack-name', stack]).Stacks[0])
  return { bucket: outputs.BucketName, policyArn: outputs.PolicyArn }
}

/** The clusters of the VPC tagged atex:racks-postgres=true. */
const taggedClusters = (aws, vpc) => {
  const tagged = aws
    .json(['rds', 'describe-db-clusters'])
    .DBClusters.filter(({ TagList = [] }) => TagList.some(({ Key, Value }) => Key === RACKS_POSTGRES_TAG && Value === 'true'))
  const inVpc = tagged.filter(
    ({ DBSubnetGroup }) =>
      aws.json(['rds', 'describe-db-subnet-groups', '--db-subnet-group-name', DBSubnetGroup]).DBSubnetGroups[0]
        ?.VpcId === vpc
  )
  return inVpc
}

/** The racks' Postgres of the VPC: the one cluster tagged atex:racks-postgres=true in it. */
export const racksPostgres = (aws, vpc) => {
  const inVpc = taggedClusters(aws, vpc)
  if (inVpc.length !== 1) {
    fail(`${inVpc.length} Aurora clusters tagged ${RACKS_POSTGRES_TAG}=true in ${vpc}: one is needed`)
  }
  return inVpc[0]
}

/** The stack, and the cluster, of the Postgres the install creates in a VPC that has none. */
export const postgresStackName = (vpc) => `racks-postgres-${vpc}`

const IN_PROGRESS = /_IN_PROGRESS$/

/**
 * The `provisioner` role of a racks' Postgres the install created, and its secret racks-postgres/<cluster>/provisioner
 * (the same as atex-contributor's scripts/racks-postgres-provisioner.sh), made as the master, whose secret RDS keeps.
 * Nothing when the secret exists; a role without it is refused: its password is unknown.
 */
const provisionProvisioner = (aws, cluster, log) => {
  const id = cluster.DBClusterIdentifier
  const name = `racks-postgres/${id}/provisioner`
  if (aws.tryJson(['secretsmanager', 'describe-secret', '--secret-id', name])) {
    return
  }
  const master = cluster.MasterUserSecret?.SecretArn ?? fail(`${id} has no master secret kept by RDS`)
  const sql = (statement) =>
    aws.jsonWithFile(['rds-data', 'execute-statement'], {
      resourceArn: cluster.DBClusterArn,
      secretArn: master,
      database: 'postgres',
      sql: statement,
    })
  if (sql("SELECT count(*) FROM pg_roles WHERE rolname = 'provisioner'").records[0][0].longValue > 0) {
    fail(`The role provisioner exists on ${id} without the secret ${name}: create the secret by hand`)
  }
  // Hex: nothing to escape in SQL
  const password = randomBytes(24).toString('hex')
  log(maskCommand(password))
  aws.runWithFile(['secretsmanager', 'create-secret', '--name', name], {
    Description: `The provisioner role of ${id}, which creates the database of each environment (mytype-runner)`,
    SecretString: JSON.stringify({
      engine: 'postgres',
      username: 'provisioner',
      password,
      host: cluster.Endpoint,
      port: String(cluster.Port),
      dbname: 'postgres',
      dbClusterIdentifier: id,
    }),
    Tags: [{ Key: 'ManagedBy', Value: 'mytype-runner' }],
  })
  sql(`CREATE ROLE provisioner LOGIN CREATEDB CREATEROLE PASSWORD '${password}'`)
  sql("ALTER ROLE provisioner SET createrole_self_grant = 'set, inherit'")
}

/**
 * The racks' Postgres of the rack's VPC: the one there is, or, when there is none, the one the install creates (the
 * stack racks-postgres-<vpc>, waited for when another install is creating it) with its provisioner. Two tagged
 * clusters in the VPC are refused: which one is meant is not known.
 */
export const ensureRacksPostgres = (aws, { vpc, subnets, cidr }, log) => {
  const found = taggedClusters(aws, vpc)
  if (found.length > 1) {
    fail(`${found.length} Aurora clusters tagged ${RACKS_POSTGRES_TAG}=true in ${vpc}: one is needed`)
  }
  if (found.length === 1) {
    return found[0]
  }
  const stack = postgresStackName(vpc)
  const existing = aws.tryJson(['cloudformation', 'describe-stacks', '--stack-name', stack])?.Stacks?.[0]
  if (existing && IN_PROGRESS.test(existing.StackStatus ?? '')) {
    aws.run(['cloudformation', 'wait', 'stack-create-complete', '--stack-name', stack])
  } else {
    if (subnets.length < 2 || !cidr) {
      fail(`The stack of the rack names ${subnets.length} subnets and ${cidr ? 'a' : 'no'} CIDR in ${vpc}: no Postgres can be created there`)
    }
    aws.run([
      'cloudformation',
      'deploy',
      '--stack-name',
      stack,
      '--template-file',
      POSTGRES_TEMPLATE,
      '--no-fail-on-empty-changeset',
      '--parameter-overrides',
      `ClusterName=${stack}`,
      `VpcId=${vpc}`,
      `SubnetIds=${subnets.join(',')}`,
      `AllowedCidr=${cidr}`,
      '--tags',
      'ManagedBy=mytype-runner',
    ])
  }
  const cluster = racksPostgres(aws, vpc)
  provisionProvisioner(aws, cluster, log)
  return cluster
}

/** The secret's value, or undefined when there is no such secret. */
export const secretValue = (aws, id) => {
  const found = aws.tryJson(['secretsmanager', 'describe-secret', '--secret-id', id])
  return found && JSON.parse(aws.json(['secretsmanager', 'get-secret-value', '--secret-id', id]).SecretString)
}

/**
 * The environment's role, database and keycloak schema, each created if missing, with the password of its secret
 * (made first, so a failed run leaves nothing behind it cannot pick up again), and its other databases (`others`,
 * DATABASES) owned by the role. Returns the variables: DATABASE_URL and one URL per other database.
 */
const provisionDatabase = (aws, { app, product, rack, others, log }) => {
  const cluster = ensureRacksPostgres(aws, rack, log)
  const id = cluster.DBClusterIdentifier
  const database = databaseName(app)
  const provisioner = aws.json(['secretsmanager', 'describe-secret', '--secret-id', `racks-postgres/${id}/provisioner`])
  const name = `racks-postgres/${id}/${database}`

  const sql = (db, statement) =>
    aws.jsonWithFile(['rds-data', 'execute-statement'], {
      resourceArn: cluster.DBClusterArn,
      secretArn: provisioner.ARN,
      database: db,
      sql: statement,
    })
  const exists = (statement) => sql('postgres', statement).records[0][0].longValue > 0

  // The secret a destroy of this environment scheduled for deletion (deprovision-aws.mjs): its password serves again
  if (aws.tryJson(['secretsmanager', 'describe-secret', '--secret-id', name])?.DeletedDate) {
    aws.run(['secretsmanager', 'restore-secret', '--secret-id', name])
    log(`Restored ${name}, scheduled for deletion by an earlier destroy`)
  }
  let secret = secretValue(aws, name)
  const roleExists = exists(`SELECT count(*) FROM pg_roles WHERE rolname = '${database}'`)
  if (roleExists && !secret) {
    fail(`The role ${database} exists on ${id} without the secret ${name}: it is not this install's`)
  }
  if (!secret) {
    // Hex: nothing to escape in SQL or to encode in a URL
    const password = randomBytes(24).toString('hex')
    log(maskCommand(password))
    const { Endpoint: host, Port: port } = cluster
    secret = {
      username: database,
      password,
      host,
      port: String(port),
      dbname: database,
      url: `postgres://${database}:${password}@${host}:${port}/${database}`,
    }
    aws.runWithFile(['secretsmanager', 'create-secret', '--name', name], {
      Description: `DATABASE_URL of the Convox app ${app}, created by its install (mytype-runner)`,
      SecretString: JSON.stringify(secret),
      Tags: [
        { Key: 'ManagedBy', Value: 'mytype-runner' },
        { Key: 'Product', Value: product },
        { Key: 'Environment', Value: app },
      ],
    })
  }
  log(maskCommand(secret.password))
  log(maskCommand(secret.url))

  if (!roleExists) {
    sql('postgres', `CREATE ROLE ${database} LOGIN PASSWORD '${secret.password}'`)
  }
  if (!exists(`SELECT count(*) FROM pg_database WHERE datname = '${database}'`)) {
    sql('postgres', `CREATE DATABASE ${database} OWNER ${database}`)
  }
  sql('postgres', `REVOKE ALL ON DATABASE ${database} FROM PUBLIC`)
  // Keycloak keeps its tables there and does not create it
  sql(database, `CREATE SCHEMA IF NOT EXISTS keycloak AUTHORIZATION ${database}`)
  const variables = { DATABASE_URL: secret.url }
  for (const other of others) {
    const name = otherDatabaseName(app, other)
    if (!exists(`SELECT count(*) FROM pg_database WHERE datname = '${name}'`)) {
      sql('postgres', `CREATE DATABASE ${name} OWNER ${database}`)
    }
    sql('postgres', `REVOKE ALL ON DATABASE ${name} FROM PUBLIC`)
    const url = `postgres://${database}:${secret.password}@${secret.host}:${secret.port}/${name}`
    log(maskCommand(url))
    variables[databaseVariable(other)] = url
  }
  return variables
}

/** The variables of the rack's mail relay, from its secret (MAIL_SECRETS); its password masked in the log. */
export const provisionMail = (aws, { config, log }) => {
  const id = mailSecret(config.CONVOX_RACK)
  const relay =
    secretValue(aws, id) ??
    fail(
      `The secret ${id} of the mail relay of ${config.CONVOX_RACK} does not exist in its account: create it (JSON of host, port, secure, requireTls, user, password, fromAddress, fromName), or fill in the Mail step of the installer`
    )
  const missing = ['host', 'port', 'user', 'password', 'fromAddress'].filter((key) => !relay[key])
  if (missing.length > 0) {
    fail(`The secret ${id} of the mail relay has no ${missing.join(', ')}`)
  }
  log(maskCommand(relay.password))
  return {
    SMTP_HOST: relay.host,
    SMTP_PORT: String(relay.port),
    SMTP_SECURE: String(relay.secure ?? 'false'),
    SMTP_REQUIRE_TLS: String(relay.requireTls ?? 'false'),
    SMTP_USER: relay.user,
    SMTP_PASSWORD: relay.password,
    NOTIFICATIONS_FROM_ADDRESS: relay.fromAddress,
    NOTIFICATIONS_FROM_NAME: relay.fromName ?? '',
  }
}

/**
 * Creates what PROVISION asks for. Returns the variables to set on the app from it and the policy to attach to the
 * app's role (undefined without a bucket): nothing for an environment file without PROVISION. `aws` runs the AWS CLI
 * (awsCli), `log` prints a workflow command.
 */
export const provisionAws = ({ config, app, product, aws, log }) => {
  const asked = provisionList(config)
  const others = databaseList(config)
  if (asked.length === 0) {
    return { variables: {}, policyArn: undefined }
  }
  const rack = rackOf(aws, config.CONVOX_RACK)
  const { routerHost, region } = rack
  const variables = {}
  let policyArn
  if (asked.includes('database')) {
    Object.assign(variables, provisionDatabase(aws, { app, product, rack, others, log }))
  }
  if (asked.includes('bucket')) {
    const created = provisionBucket(aws, { config, app, product, routerHost })
    policyArn = created.policyArn
    variables.S3_BUCKET = created.bucket
    variables.S3_REGION = region
    variables.MEDIA_UPLOAD_ORIGINS = `https://${created.bucket}.s3.${region}.amazonaws.com`
  }
  if (asked.includes('mail')) {
    Object.assign(variables, provisionMail(aws, { config, log }))
  }
  return { variables, policyArn }
}

/**
 * The AWS CLI, with the credentials of the environment. A request that carries a secret goes through a file
 * (--cli-input-json), never on the command line; the command line is printed, never the file.
 */
export const awsCli = ({ env = process.env, out = process.stdout, err = process.stderr } = {}) => {
  const call = (args, { quiet = false } = {}) => {
    out.write(`+ aws ${args.join(' ')}\n`)
    const result = spawnSync('aws', [...args, '--output', 'json'], { env, encoding: 'utf8' })
    if (result.status !== 0) {
      if (quiet) {
        return undefined
      }
      err.write(result.stderr ?? '')
      fail('An AWS command of the install failed (see above)')
    }
    return result.stdout
  }
  const withFile = (args, input) => {
    const dir = mkdtempSync(join(tmpdir(), 'provision-'))
    try {
      writeFileSync(join(dir, 'input.json'), JSON.stringify(input), { mode: 0o600 })
      return call([...args, '--cli-input-json', `file://${join(dir, 'input.json')}`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const parsed = (text) => (text ? JSON.parse(text) : {})
  return {
    run: (args) => void call(args),
    json: (args) => parsed(call(args)),
    tryJson: (args) => {
      const text = call(args, { quiet: true })
      return text === undefined ? undefined : parsed(text)
    },
    runWithFile: (args, input) => void withFile(args, input),
    jsonWithFile: (args, input) => parsed(withFile(args, input)),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] !== 'role') {
      fail('Usage: provision-aws.mjs role')
    }
    const config = parseEnvFile(Buffer.from(process.env.ENV_FILE_CONTENT ?? '', 'base64').toString('utf8'))
    const found = accountRoleFor(config, (rack) => convoxSystem(rack))
    if (found) {
      // On stderr: stdout goes to $GITHUB_OUTPUT
      console.error(
        `::notice::The install assumes ${found.role}. If AWS refuses it, deploy cloudformation/install-role.yaml once in the account ${found.account} (${found.region})`
      )
    }
    console.log(`role=${found?.role ?? ''}`)
    console.log(`region=${found?.region ?? ''}`)
    console.log(`required=${found?.required ?? false}`)
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
