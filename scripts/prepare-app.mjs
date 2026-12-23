#!/usr/bin/env node

// The rack half of install-product.yml, run by the job that holds the secrets (INSTALL_SECRETS_PRIVATE_KEY and
// CONVOX_TOKEN), which runs nothing of the branch being built. It opens the envelope of the variables in memory,
// masks them, creates the Convox app (only if the rack does not list it), waits until it runs, marks it as this
// product's and sets its variables from stdin. No value is written to a file or put on a command line, and the job
// reports nothing to the next one (GitHub drops an output that holds a masked value). The inputs that need no
// checkout are checked first, before the rack is touched.
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { decryptEnvelope, maskCommands } from './decrypt-secrets.mjs'
import { parseEnvFile } from './env-file.mjs'
import { awsCli, databaseList, provisionAws, provisionedVariableNames, provisionList } from './provision-aws.mjs'
import { CONVOX_LOGIN } from './rack-account.mjs'
import { LOGGING_VARIABLES, loggingAsked, loggingClients, provisionLogging } from './provision-logging.mjs'
import { ENVIRONMENT_NAME, environmentFiles, PRODUCT_NAME } from './names.mjs'

export { ENVIRONMENT_NAME, PRODUCT_NAME }
const RACK = /^[\w.-]+(\/[\w.-]+)?$/
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const ENV_TYPES = ['dev', 'staging', 'production']
const REPOSITORY = 'atex-products/mytype'

export { CONVOX_LOGIN }

// The private registries the install can log the rack into, by host, each with the secret of this repository that
// holds a read-only token for it (the user is the owner of this repository). The images of a manifest on any other
// host are pulled as they are: public, or on a registry every rack already has.
export const REGISTRIES = { 'ghcr.io': 'GHCR_READ_TOKEN' }

const fail = (message) => {
  throw new Error(message)
}

const quote = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)
const words = (...list) => list.map(quote).join(' ')

/** The variables of the envelope. An error names a line by its number, never by its text. */
export const parseVariables = (text) =>
  Object.fromEntries(
    text
      .split('\n')
      .map((line, index) => [line, index + 1])
      .map(([line, number]) => {
        if (line.includes('\r')) {
          fail(`VARIABLES line ${number} has a carriage return`)
        }
        return [line, number]
      })
      .filter(([line]) => line.trim() !== '')
      .map(([line, number]) => {
        const at = line.indexOf('=')
        if (!VARIABLE_NAME.test(line.slice(0, at))) {
          fail(`VARIABLES line ${number} is not KEY=VALUE`)
        }
        return [line.slice(0, at), line.slice(at + 1)]
      })
  )

/**
 * App names are rack-wide, so the app is created only when the rack does not list it, and marked
 * INSTALLED_PRODUCT=<product> once it runs. A listed app is the install's own only if it carries that mark: a rerun of
 * a failed install goes on, an app of anyone else (another product, a MyType instance) is refused.
 */
export const createAppLine = ({ rack, app, product }) => {
  const on = (...args) => words('convox', ...args, '--rack', rack)
  const mark = `INSTALLED_PRODUCT=${product}`
  const waitRunning = `{ n=0; until ${on('apps', 'info', app)} | grep -Eq '^Status +running'; do n=$((n+1)); [ "$n" -lt 60 ] || { echo ${quote(`app ${app} is not running`)} >&2; exit 1; }; sleep 10; done; }`
  const refusal = `app ${app} exists on ${rack} and was not created by an install of ${product}. If it is the leftover of a failed install of ${product}, mark it by hand and run the install again: ${words('convox', 'env', 'set', mark, '--app', app, '--rack', rack)}`
  return [
    `if ${on('apps')} | awk '{print $1}' | grep -qx ${quote(app)}; then`,
    `${on('env', '--app', app)} | grep -qx ${quote(mark)} || { echo ${quote(refusal)} >&2; exit 1; };`,
    `${waitRunning};`,
    `else ${on('apps', 'create', app)} && ${waitRunning} && printf '%s\\n' ${quote(mark)} | ${on('env', 'set', '--app', app)};`,
    'fi',
  ].join(' ')
}

/** The hosts of REGISTRIES the images of a manifest are pulled from, each once, in the order the manifest names them. */
export const manifestRegistries = (manifest) => [
  ...new Set(
    [...manifest.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)]
      .map(([, image]) => image.split('/')[0])
      .filter((host) => Object.hasOwn(REGISTRIES, host))
  ),
]

/**
 * The rack pulls the images of the manifest when it builds, so it needs the registries they are on. A registry the rack
 * lists (with or without https://) is left as it is; a missing one is added with the token of its secret, which the
 * line reads from the environment: it is never on the line that is printed. Without that secret the line fails and
 * says what to set.
 */
export const registryLine = ({ rack, host, user }) => {
  const secret = REGISTRIES[host]
  const missing = `${host} is not a registry of ${rack} and the secret ${secret} of this repository is empty: set it to a read:packages token, or add the registry by hand: convox registries add ${host} <user> <token> --rack ${rack}`
  return [
    `${words('convox', 'registries', '--rack', rack)} | awk 'NR>1 {sub("^https://", "", $1); print $1}' | grep -qx ${quote(host)} ||`,
    `{ [ -n "$${secret}" ] || { echo ${quote(missing)} >&2; exit 1; };`,
    `${words('convox', 'registries', 'add', host, user)} "$${secret}" ${words('--rack', rack)}; }`,
  ].join(' ')
}

/** What the inputs say, checked before anything is created: the first thing wrong, or nothing. */
const checkInputs = ({ env, config }) => {
  const { PRODUCT: product = '', ENVIRONMENT: environment = '' } = env
  if (!PRODUCT_NAME.test(product)) {
    fail(`PRODUCT is not a product name: '${product}'`)
  }
  if (!ENVIRONMENT_NAME.test(environment)) {
    fail(
      'ENVIRONMENT starts with a letter, ends with a letter or a digit, and has 2 to 41 lowercase letters, digits or hyphens'
    )
  }
  if (config.TARGET !== 'convox') {
    fail(`TARGET must be convox, got '${config.TARGET ?? ''}'`)
  }
  if (!RACK.test(config.CONVOX_RACK ?? '')) {
    fail('CONVOX_RACK is organization/rack')
  }
  if (config.CONVOX_APP !== environment) {
    fail(`CONVOX_APP must be the environment name '${environment}', got '${config.CONVOX_APP ?? ''}'`)
  }
  if (!ENV_TYPES.includes(config.ENV_TYPE)) {
    fail(`ENV_TYPE must be one of ${ENV_TYPES.join(', ')}, got '${config.ENV_TYPE ?? ''}'`)
  }
  if (!config.CONVOX_MANIFEST) {
    fail('CONVOX_MANIFEST is required')
  }
  provisionList(config)
  databaseList(config)
  loggingAsked(config)
}

/**
 * Prepares the app on the rack, after what its environment file asks to provision in the rack's AWS account
 * (provision-aws.mjs) and its logging (provision-logging.mjs), whose variables are set with the others. `github`
 * answers { branch(), file(path) } (does it exist on the branch) and content(path) (its text on the branch); `run(line)` and `runWithInput(line, input)` run a
 * shell line; `aws` runs the AWS CLI; `logging` is { sentry, logtail } (loggingClients); `log` prints a workflow
 * command.
 */
export const prepareApp = async ({ env, github, run, runWithInput, aws, logging, log }) => {
  const { PRODUCT: product, ENVIRONMENT: environment, GIT_BRANCH: branch = '' } = env
  const config = parseEnvFile(Buffer.from(env.ENV_FILE_CONTENT ?? '', 'base64').toString('utf8'))
  checkInputs({ env, config })

  if (!(await github.branch())) {
    fail(`The branch ${branch} does not exist in ${REPOSITORY}`)
  }
  for (const file of environmentFiles(product, environment)) {
    if (await github.file(file)) {
      fail(`${file} already exists on ${branch}`)
    }
  }
  for (const file of [config.CONVOX_MANIFEST, config.CONVOX_IGNORE_FILE].filter(Boolean)) {
    if (!(await github.file(file))) {
      fail(`${file} does not exist on ${branch}`)
    }
  }

  const envelope = env.ENVELOPE ?? ''
  if (envelope === '') {
    fail('There is no envelope: the VARIABLES input is empty')
  }
  if ((env.INSTALL_SECRETS_PRIVATE_KEY ?? '') === '') {
    fail('INSTALL_SECRETS_PRIVATE_KEY is not set: it is a secret of this repository')
  }
  const text = decryptEnvelope(envelope, env.INSTALL_SECRETS_PRIVATE_KEY, `${product}/${environment}`)
  for (const command of maskCommands(envelope, text)) {
    log(command)
  }
  const variables = parseVariables(text)
  const conflicts = [
    ...provisionedVariableNames(config),
    ...(loggingAsked(config) ? LOGGING_VARIABLES : []),
  ].filter((name) => Object.hasOwn(variables, name))
  if (conflicts.length > 0) {
    fail(`VARIABLES sets what the install provisions: ${conflicts.join(', ')}`)
  }

  const rack = config.CONVOX_RACK
  const registries = manifestRegistries(await github.content(config.CONVOX_MANIFEST))
  for (const host of registries) {
    const token = env[REGISTRIES[host]] ?? ''
    if (token !== '') {
      log(`::add-mask::${token}`)
    }
  }
  await run(CONVOX_LOGIN)
  // Before the app: a rack that cannot pull the images fails here, with nothing created
  for (const host of registries) {
    await run(registryLine({ rack, host, user: env.GH_OWNER }))
  }
  await run(createAppLine({ rack, app: environment, product }))
  // After the app: the app is this install's (createAppLine refuses another's), and so is what its name names
  const provisioned = provisionAws({ config, app: environment, product, aws, log })
  if (provisioned.policyArn) {
    // Only when it differs: a rerun that sets the same value gets "No updates are to be performed" from CloudFormation
    const on = (...args) => words('convox', 'apps', 'params', ...args, '--app', environment, '--rack', rack)
    await run(
      `${on()} | awk '$1 == "IamPolicy" {print $2}' | grep -qx ${quote(provisioned.policyArn)} || ${on('set', `IamPolicy=${provisioned.policyArn}`)}`
    )
  }
  const logged = await provisionLogging({ config, app: environment, product, ...logging, log })
  const lines = [
    ...text.split('\n').filter((line) => line.trim() !== ''),
    ...Object.entries({ ...provisioned.variables, ...logged }).map(([name, value]) => `${name}=${value}`),
  ]
  if (lines.length > 0) {
    await runWithInput(words('convox', 'env', 'set', '--app', environment, '--rack', rack), `${lines.join('\n')}\n`)
  }
}

/** Runs a line with bash, printing it (the lines hold names, never values) and failing when it does. */
export const shell = ({ env = process.env, out = process.stdout, err = process.stderr } = {}) => {
  const run = (line, input) => {
    out.write(`+ ${line}\n`)
    const result = spawnSync('bash', ['-c', line], { env, input, encoding: 'utf8' })
    out.write(result.stdout ?? '')
    err.write(result.stderr ?? '')
    if (result.status !== 0) {
      fail('A command of the install failed (see above)')
    }
  }
  return { run: (line) => run(line), runWithInput: run }
}

const githubOf = (env) => {
  const { GH_OWNER: owner = '', GH_PASSWORD: password = '', GIT_BRANCH: branch = '' } = env
  const authorization = `Basic ${Buffer.from(`${owner}:${password}`).toString('base64')}`
  const get = (path, accept = 'application/vnd.github+json') =>
    fetch(`https://api.github.com/repos/${REPOSITORY}/${path}`, { headers: { Authorization: authorization, Accept: accept } })
  const present = async (path, what) => {
    const response = await get(path)
    if (response.status === 404) {
      return false
    }
    if (!response.ok) {
      fail(`GitHub answered ${response.status} about ${what}`)
    }
    return true
  }
  const encode = (value) => value.split('/').map(encodeURIComponent).join('/')
  return {
    branch: () => present(`git/ref/heads/${encode(branch)}`, `the branch ${branch}`),
    file: (path) => present(`contents/${encode(path)}?ref=${encodeURIComponent(branch)}`, path),
    content: async (path) => {
      const response = await get(`contents/${encode(path)}?ref=${encodeURIComponent(branch)}`, 'application/vnd.github.raw+json')
      if (!response.ok) {
        fail(`GitHub answered ${response.status} about ${path}`)
      }
      return response.text()
    },
  }
}

/**
 * The environment of the commands this script runs (bash, convox): the secrets of this step are for this process alone,
 * and the credential of GitHub for the calls that ask GitHub, and the tokens of Sentry and Logtail for theirs. Convox
 * gets its token, which `convox login` reads.
 */
export const childEnvironment = (env) => {
  const {
    ENVELOPE: _envelope,
    INSTALL_SECRETS_PRIVATE_KEY: _key,
    GH_PASSWORD: _password,
    SENTRY_AUTH_TOKEN: _sentry,
    LOGTAIL_AUTH_TOKEN: _logtail,
    ...rest
  } = env
  return rest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await prepareApp({
      env: process.env,
      github: githubOf(process.env),
      ...shell({ env: childEnvironment(process.env) }),
      aws: awsCli({ env: childEnvironment(process.env) }),
      logging: loggingClients(process.env),
      log: console.log,
    })
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
