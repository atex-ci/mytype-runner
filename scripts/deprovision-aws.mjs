#!/usr/bin/env node

// The other half of provision-aws.mjs, for destroy-product.yml: once the environment's Convox app is gone, what its
// install created in the rack's AWS account is deleted. Two commands, both code of this repository only:
//   plan   reads the environment's file on GIT_BRANCH (before the destroy removes it, or from the commit that removed
//          it, for a rerun) and prints, for $GITHUB_OUTPUT, its rack, its PROVISION, its DATABASES and the role of the
//          rack's account (whose account Convox lists, scripts/rack-account.mjs: CONVOX_TOKEN)
//   run    with that role's credentials: the bucket emptied, the stack <environment>-resources deleted (its bucket and
//          the app's policy); the environment's other databases (DATABASES), its database and role dropped, then
//          their secret scheduled for deletion, restorable for SECRET_RECOVERY_DAYS
// Only what the install made is deleted: a stack or a secret without the install's tags for this environment is
// refused. A rerun deletes what is left.
import { pathToFileURL } from 'node:url'
import { parseEnvFile } from './env-file.mjs'
import { environmentFiles } from './names.mjs'
import { ENVIRONMENT_NAME, PRODUCT_NAME } from './prepare-app.mjs'
import { convoxSystem } from './rack-account.mjs'
import { loggingAsked } from './provision-logging.mjs'
import {
  awsCli,
  databaseList,
  databaseName,
  installRoleFor,
  otherDatabaseName,
  provisionList,
  rackOf,
  racksPostgres,
} from './provision-aws.mjs'

const REPOSITORY = 'atex-products/mytype'

const fail = (message) => {
  throw new Error(message)
}

const tagsOf = (tags = []) => Object.fromEntries(tags.map(({ Key, Value }) => [Key, Value]))

/** Whether `tags` say the install made the resource for `app`. */
const madeFor = (tags, app) => {
  const found = tagsOf(tags)
  return found.ManagedBy === 'mytype-runner' && found.Environment === app
}

/** The bucket emptied (objects and unfinished uploads, which a delete refuses), then its stack deleted. */
const deprovisionBucket = (aws, { app, log }) => {
  const name = `${app}-resources`
  const stack = aws.tryJson(['cloudformation', 'describe-stacks', '--stack-name', name])?.Stacks?.[0]
  if (!stack) {
    log(`No stack ${name}: no bucket to delete`)
    return
  }
  if (!madeFor(stack.Tags, app)) {
    fail(`The stack ${name} was not made by the install of ${app}: nothing is deleted`)
  }
  const bucket = (stack.Outputs ?? []).find(({ OutputKey }) => OutputKey === 'BucketName')?.OutputValue
  if (bucket && aws.tryJson(['s3api', 'head-bucket', '--bucket', bucket]) !== undefined) {
    aws.run(['s3', 'rm', `s3://${bucket}`, '--recursive', '--only-show-errors'])
    const uploads = aws.json(['s3api', 'list-multipart-uploads', '--bucket', bucket]).Uploads ?? []
    for (const { Key, UploadId } of uploads) {
      aws.run(['s3api', 'abort-multipart-upload', '--bucket', bucket, '--key', Key, '--upload-id', UploadId])
    }
  }
  aws.run(['cloudformation', 'delete-stack', '--stack-name', name])
  aws.run(['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', name])
}

// The days a destroyed environment's secret can be restored in, as MyType's destroy keeps its secrets; an install of
// the same environment within them restores it (provision-aws.mjs)
export const SECRET_RECOVERY_DAYS = 7

/**
 * The environment's other databases (`others`, DATABASES), its database and role dropped as the provisioner, then the
 * secret of its DATABASE_URL scheduled for deletion, recoverable for SECRET_RECOVERY_DAYS.
 */
const deprovisionDatabase = (aws, { app, vpc, others, log }) => {
  const cluster = racksPostgres(aws, vpc)
  const id = cluster.DBClusterIdentifier
  const database = databaseName(app)
  const name = `racks-postgres/${id}/${database}`
  const secret = aws.tryJson(['secretsmanager', 'describe-secret', '--secret-id', name])
  if (!secret) {
    log(`No secret ${name}: no database of the install to drop`)
    return
  }
  if (!madeFor(secret.Tags, app)) {
    fail(`The secret ${name} was not made by the install of ${app}: nothing is dropped`)
  }
  if (secret.DeletedDate) {
    log(`The secret ${name} is scheduled for deletion: its database was dropped already`)
    return
  }
  const provisioner = aws.json(['secretsmanager', 'describe-secret', '--secret-id', `racks-postgres/${id}/provisioner`])
  const sql = (statement) =>
    aws.jsonWithFile(['rds-data', 'execute-statement'], {
      resourceArn: cluster.DBClusterArn,
      secretArn: provisioner.ARN,
      database: 'postgres',
      sql: statement,
    })
  // FORCE: the Data API keeps a connection to the last database it used
  for (const other of others) {
    sql(`DROP DATABASE IF EXISTS ${otherDatabaseName(app, other)} WITH (FORCE)`)
  }
  sql(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  sql(`DROP ROLE IF EXISTS ${database}`)
  const window = String(SECRET_RECOVERY_DAYS)
  aws.run(['secretsmanager', 'delete-secret', '--secret-id', name, '--recovery-window-in-days', window])
}

/**
 * Deletes what PROVISION of the environment file had the install create, the database first (the bucket's stack
 * takes minutes). Nothing for a file without PROVISION. `aws` runs the AWS CLI (awsCli), `log` prints a line.
 */
export const deprovisionAws = ({ config, app, aws, log }) => {
  const asked = provisionList(config)
  const others = databaseList(config)
  if (asked.length === 0) {
    return
  }
  const { vpc } = rackOf(aws, config.CONVOX_RACK)
  if (asked.includes('database')) {
    deprovisionDatabase(aws, { app, vpc, others, log })
  }
  if (asked.includes('bucket')) {
    deprovisionBucket(aws, { app, log })
  }
}

/**
 * The text of the environment's file (environmentFiles: where it can be) on the branch, or, when the branch no longer
 * has it, in the parent of the last commit that touched it (the one that removed it); undefined when it never existed.
 * A file whose folder moved was removed from the old one too: the latest removal is the destroy's. `get(path)` answers
 * a GitHub API path with { status, json(), text() }.
 */
export const environmentFileText = async ({ product, environment, branch }, get) => {
  const paths = environmentFiles(product, environment)
  const contents = async (path, ref) => {
    const response = await get(`contents/${path}?ref=${encodeURIComponent(ref)}`)
    return response.status === 200 ? response.text() : undefined
  }
  for (const path of paths) {
    const current = await contents(path, branch)
    if (current !== undefined) {
      return current
    }
  }
  const removals = []
  for (const path of paths) {
    const commits = await get(`commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(branch)}&per_page=1`)
    const last = commits.status === 200 ? (await commits.json())[0] : undefined
    const before = last?.parents?.[0] && (await contents(path, last.parents[0].sha))
    if (before !== undefined) {
      removals.push({ date: last.commit?.committer?.date ?? '', before })
    }
  }
  return removals.sort((a, b) => b.date.localeCompare(a.date))[0]?.before
}

/**
 * What `plan` prints: the rack, PROVISION, DATABASES and the role, all empty when there is nothing to delete in AWS, and whether
 * the install created the environment's logging (provision-logging.mjs), which the job `logging` deletes.
 */
export const planLines = (text, systemOf) => {
  const config = parseEnvFile(text ?? '')
  const role = installRoleFor(config, systemOf)
  return [
    `rack=${role ? config.CONVOX_RACK : ''}`,
    `provision=${role ? provisionList(config).join(',') : ''}`,
    `databases=${role ? databaseList(config).join(',') : ''}`,
    `role=${role?.role ?? ''}`,
    `region=${role?.region ?? ''}`,
    `logging=${loggingAsked(config)}`,
  ]
}

const checkNames = ({ PRODUCT: product = '', ENVIRONMENT: environment = '' }) => {
  if (!PRODUCT_NAME.test(product)) {
    fail(`PRODUCT is not a product name: '${product}'`)
  }
  if (!ENVIRONMENT_NAME.test(environment)) {
    fail(`ENVIRONMENT is not an environment name: '${environment}'`)
  }
  return { product, environment }
}

const githubGet = ({ GH_OWNER: owner = '', GH_PASSWORD: password = '' }) => {
  const authorization = `Basic ${Buffer.from(`${owner}:${password}`).toString('base64')}`
  return (path) =>
    fetch(`https://api.github.com/repos/${REPOSITORY}/${path}`, {
      headers: {
        Authorization: authorization,
        Accept: path.startsWith('contents/') ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      },
    })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { env } = process
    const { product, environment } = checkNames(env)
    if (process.argv[2] === 'plan') {
      const text = await environmentFileText({ product, environment, branch: env.GIT_BRANCH ?? '' }, githubGet(env))
      console.log(planLines(text, (rack) => convoxSystem(rack)).join('\n'))
    } else if (process.argv[2] === 'run') {
      deprovisionAws({
        config: { CONVOX_RACK: env.CONVOX_RACK, PROVISION: env.PROVISION, DATABASES: env.DATABASES },
        app: environment,
        aws: awsCli(),
        log: console.log,
      })
    } else {
      fail('Usage: deprovision-aws.mjs plan|run')
    }
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
