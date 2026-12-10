#!/usr/bin/env node

// The logging of an environment, MyType's and every product's: the one code that creates and deletes the Sentry
// projects and the Logtail sources of the environments (PMC-6707).
//   Sentry   the project named after the environment, in the product's team of the organization (SENTRY_TEAMS); its
//            DSN is SENTRY_DSN (and MyType's SENTRY_CLIENT_DSN), the environment's type SENTRY_ENVIRONMENT
//   Logtail  the source named after the environment (Better Stack Telemetry); its token is LOGTAIL_KEY and its host
//            LOGTAIL_INGESTION_HOST
// A product's environment is named after the product first (contributor-salerno, contributor-salerno-staging); a
// MyType environment after the customer alone (salerno, salerno-staging), and never after a product's prefix. Sentry's
// project names are unique in the organization, so a customer with MyType and a product never clash, and a filter on
// the product's name lists its projects alone (loggingName).
// For a product, LOGGING=true of the environment file asks for it (the installer writes it, always for production, by
// choice for dev and staging): prepare-app.mjs creates them in the `secrets` job of install-product.yml and sets their
// variables on the app; the `logging` job of destroy-product.yml deletes them once the app is gone. For MyType,
// `create` in the file's LOGTAIL_KEY, SENTRY_DSN or SENTRY_CLIENT_DSN asks for it: setup-new-instance.yml creates them
// before any code of the branch runs and puts their values in the file (provisionMyTypeLogging), delete-instance.yml
// deletes them once the branch's destroy is done. Only code of this repository holds LOGTAIL_AUTH_TOKEN; what
// exists already is reused, so a rerun of a failed install creates only what is missing; what is gone already is not
// an error for the delete.
//
//   PRODUCT=… ENVIRONMENT=… node scripts/provision-logging.mjs delete
//   ENV_FILE_NAME=… OPENED_FILE=… node scripts/provision-logging.mjs mytype
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { maskCommand } from './decrypt-secrets.mjs'
import { parseEnvFile } from './env-file.mjs'

export const SENTRY_API = 'https://sentry.io/api/0'
export const SENTRY_ORG = 'atex-global-media-vc'
// The team of a product's projects; MyType's team for a product not listed
export const SENTRY_TEAMS = { contributor: 'contributor-portal', insights: 'insights' }
export const SENTRY_TEAM = 'atex-global-media'
export const MYTYPE = 'mytype'
// The names of the products whose environments are named after them (`<product>-…`): no MyType environment is
export const PRODUCTS = ['contributor', 'insights', 'kayak']
export const LOGTAIL_API = 'https://logs.betterstack.com/api/v1'

// The variables of the app the logging sets (apps/installer PROVISIONED_VARIABLES of atex-products/mytype)
export const LOGGING_VARIABLES = ['SENTRY_DSN', 'SENTRY_ENVIRONMENT', 'LOGTAIL_KEY', 'LOGTAIL_INGESTION_HOST']

const fail = (message) => {
  throw new Error(message)
}

/** Whether the environment file asks for logging: LOGGING=true, nothing (or false) for none. */
export const loggingAsked = ({ LOGGING: value = '' }) => {
  if (!['', 'true', 'false'].includes(value)) {
    fail(`LOGGING is true or false, got '${value}'`)
  }
  return value === 'true'
}

/** A JSON API with a bearer token: `call(method, url, body)` answers { status, json, text }. */
const jsonApi = (token, what, fetchImpl) => {
  if ((token ?? '').trim() === '') {
    fail(`${what} is not set: it is a secret of this repository`)
  }
  return async (method, url, body) => {
    const response = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: response.status, json, text }
  }
}

// An answer's body is never printed: Sentry's keys and Logtail's sources carry the secrets this script handles
const refused = (what, status) => fail(`${what} failed: HTTP ${status}`)

/** The Sentry team of `product`'s projects. */
export const sentryTeamOf = (product) => SENTRY_TEAMS[product] ?? SENTRY_TEAM

/**
 * The name of the project and of the source of an environment: the environment's, which starts with the product's
 * but for MyType's, which starts with no product's.
 */
export const loggingName = (product, app) => {
  if (product !== MYTYPE) {
    return app.startsWith(`${product}-`)
      ? app
      : fail(`The environment ${app} does not start with ${product}-: no logging is made for it`)
  }
  const taken = PRODUCTS.find((other) => app.startsWith(`${other}-`))
  return taken
    ? fail(`The MyType environment ${app} starts with ${taken}-, the prefix of the ${taken}'s: no logging is made for it`)
    : app
}

/**
 * Sentry's project of `name`, in `team`: `dsn` creates it unless it exists and gives its public DSN, `remove` deletes
 * it.
 */
export const sentryProjects = ({ token, team = SENTRY_TEAM, fetch: fetchImpl = fetch }) => {
  const call = jsonApi(token, 'SENTRY_AUTH_TOKEN', fetchImpl)
  const keysUrl = (name) => `${SENTRY_API}/projects/${SENTRY_ORG}/${name}/keys/`
  return {
    dsn: async (name) => {
      let keys = await call('GET', keysUrl(name))
      if (keys.status === 404) {
        const created = await call('POST', `${SENTRY_API}/teams/${SENTRY_ORG}/${team}/projects/`, {
          name,
          slug: name,
          platform: 'node-express',
        })
        if (created.status !== 201 && created.status !== 200) {
          refused(`Creating the Sentry project ${name}`, created.status)
        }
        keys = await call('GET', keysUrl(name))
      }
      if (keys.status !== 200) {
        refused(`Reading the keys of the Sentry project ${name}`, keys.status)
      }
      return keys.json?.[0]?.dsn?.public || fail(`The Sentry project ${name} has no key`)
    },
    remove: async (name) => {
      const { status } = await call('DELETE', `${SENTRY_API}/projects/${SENTRY_ORG}/${name}/`)
      if (![200, 202, 204, 404].includes(status)) {
        refused(`Deleting the Sentry project ${name}`, status)
      }
      return status !== 404
    },
  }
}

/** Logtail's source of `name`: `source` creates it unless it exists and gives its token and host, `remove` deletes it. */
export const logtailSources = ({ token, fetch: fetchImpl = fetch }) => {
  const call = jsonApi(token, 'LOGTAIL_AUTH_TOKEN', fetchImpl)
  // Every page of the list: a source past the first page exists all the same
  const find = async (name) => {
    let url = `${LOGTAIL_API}/sources?per_page=250`
    while (url) {
      const page = await call('GET', url)
      if (page.status !== 200) {
        refused('Listing the Logtail sources', page.status)
      }
      const found = (page.json?.data ?? []).find((source) => source?.attributes?.name === name)
      if (found) {
        return found
      }
      url = page.json?.pagination?.next ?? ''
    }
    return undefined
  }
  return {
    source: async (name) => {
      let found = await find(name)
      if (!found) {
        const created = await call('POST', `${LOGTAIL_API}/sources`, { name, platform: 'javascript' })
        if (created.status !== 201 && created.status !== 200) {
          refused(`Creating the Logtail source ${name}`, created.status)
        }
        found = created.json?.data
      }
      const { token: key = '', ingesting_host: host = '' } = found?.attributes ?? {}
      if (key === '' || host === '') {
        fail(`The Logtail source ${name} has no token or no ingesting host`)
      }
      return { key, host }
    },
    remove: async (name) => {
      const found = await find(name)
      if (!found) {
        return false
      }
      const { status } = await call('DELETE', `${LOGTAIL_API}/sources/${found.id}`)
      if (![200, 204, 404].includes(status)) {
        refused(`Deleting the Logtail source ${name}`, status)
      }
      return true
    },
  }
}

// What a MyType environment file holds where it asks for a project or a source (apps/installer enableLoggingOnEnv)
const CREATE = /^"?create"?$/

/** `text` with each of `values` on a line of its own, `KEY="value"`, in place of the line that had the key. */
const withValues = (text, values) => {
  const keys = Object.keys(values)
  const replaced = (line) => keys.some((key) => new RegExp(`^(?:export\\s+)?${key}=`).test(line.trim()))
  const kept = text.split('\n').filter((line) => line.trim() !== '' && !replaced(line))
  return `${[...kept, ...keys.map((key) => `${key}="${values[key]}"`)].join('\n')}\n`
}

/**
 * The logging of a MyType install, before any code of its branch runs: for each of LOGTAIL_KEY, SENTRY_DSN and
 * SENTRY_CLIENT_DSN that is `create` in its environment file `text`, the Sentry project or the Logtail source of the
 * environment, whose values take the place of `create` (LOGTAIL_INGESTION_HOST with LOGTAIL_KEY). Returns the file
 * and the Sentry project's name, '' when none was asked. `log` prints the workflow commands that mask the values.
 */
export const provisionMyTypeLogging = async ({ text, app, sentry, logtail, log }) => {
  const config = parseEnvFile(text.replace(/^export\s+/gm, ''))
  const asked = (key) => CREATE.test(config[key] ?? '')
  const dsnKeys = ['SENTRY_DSN', 'SENTRY_CLIENT_DSN'].filter(asked)
  if (dsnKeys.length === 0 && !asked('LOGTAIL_KEY')) {
    return { text, project: '' }
  }
  const name = loggingName(MYTYPE, app)
  const values = {}
  if (dsnKeys.length > 0) {
    const dsn = await sentry(MYTYPE).dsn(name)
    log(maskCommand(dsn))
    for (const key of dsnKeys) {
      values[key] = dsn
    }
  }
  if (asked('LOGTAIL_KEY')) {
    const { key, host } = await logtail().source(name)
    log(maskCommand(key))
    Object.assign(values, { LOGTAIL_KEY: key, LOGTAIL_INGESTION_HOST: host })
  }
  log(`Logging of ${name}: ${Object.keys(values).join(', ')} set in the environment file`)
  return { text: withValues(text, values), project: dsnKeys.length > 0 ? name : '' }
}

/**
 * Creates the logging the environment file asks for and returns the variables to set on the app from it, masked
 * before they are returned (`log` prints the workflow commands): nothing without LOGGING=true. `sentry` and `logtail`
 * are sentryProjects and logtailSources.
 */
export const provisionLogging = async ({ config, app, product, sentry, logtail, log }) => {
  if (!loggingAsked(config)) {
    return {}
  }
  const name = loggingName(product, app)
  const dsn = await sentry(product).dsn(name)
  log(maskCommand(dsn))
  const { key, host } = await logtail().source(name)
  log(maskCommand(key))
  log(`Sentry project and Logtail source ${name}: SENTRY_DSN, LOGTAIL_KEY and LOGTAIL_INGESTION_HOST set on the app`)
  return {
    SENTRY_DSN: dsn,
    SENTRY_ENVIRONMENT: config.ENV_TYPE,
    LOGTAIL_KEY: key,
    LOGTAIL_INGESTION_HOST: host,
  }
}

/** Deletes the Sentry project and the Logtail source of the environment; either one gone already is no error. */
export const deprovisionLogging = async ({ app, product, sentry, logtail, log }) => {
  const name = loggingName(product, app)
  log(`${(await sentry(product).remove(name)) ? 'Deleted' : 'No'} Sentry project ${name}`)
  log(`${(await logtail().remove(name)) ? 'Deleted' : 'No'} Logtail source ${name}`)
}

/** The clients, made only when used: an environment without logging needs no token. `sentry(product)`. */
export const loggingClients = (env) => ({
  sentry: (product) => sentryProjects({ token: env.SENTRY_AUTH_TOKEN, team: sentryTeamOf(product) }),
  logtail: () => logtailSources({ token: env.LOGTAIL_AUTH_TOKEN }),
})

/**
 * The `mytype` command of setup-new-instance.yml: the logging of the MyType environment file the previous step opened
 * into OPENED_FILE (its base64), written back with the values; SENTRY_PROJECT, for the branch's install that sets up
 * the project's alerts, goes to the job's next steps through GITHUB_ENV.
 */
const provisionOpenedFile = async (env) => {
  const { OPENED_FILE: file = '', ENV_FILE_NAME: app = '', GITHUB_ENV: githubEnv = '' } = env
  const { ENV_FILE_NAME } = await import('./open-env-file.mjs')
  if (file === '') {
    fail('OPENED_FILE is not set')
  }
  if (!ENV_FILE_NAME.test(app)) {
    fail(`ENV_FILE_NAME is not an environment name: '${app}'`)
  }
  const text = Buffer.from(readFileSync(file, 'utf8'), 'base64').toString('utf8')
  const done = await provisionMyTypeLogging({ text, app, ...loggingClients(env), log: console.log })
  writeFileSync(file, Buffer.from(done.text).toString('base64'), { mode: 0o600 })
  if (done.project !== '' && githubEnv !== '') {
    appendFileSync(githubEnv, `SENTRY_PROJECT=${done.project}\n`)
  }
}

const deleteLogging = async (env) => {
  const { ENVIRONMENT: app = '', PRODUCT: product = '' } = env
  const { ENVIRONMENT_NAME, PRODUCT_NAME } = await import('./prepare-app.mjs')
  const { ENV_FILE_NAME } = await import('./open-env-file.mjs')
  if (!PRODUCT_NAME.test(product)) {
    fail(`PRODUCT is not a product name: '${product}'`)
  }
  // A MyType environment is named as its file (a customer may start with a digit), a product's as its Convox app
  if (!(product === MYTYPE ? ENV_FILE_NAME : ENVIRONMENT_NAME).test(app)) {
    fail(`ENVIRONMENT is not an environment name: '${app}'`)
  }
  await deprovisionLogging({ app, product, ...loggingClients(env), log: console.log })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const commands = { delete: deleteLogging, mytype: provisionOpenedFile }
    const command = commands[process.argv[2]] ?? fail('Usage: provision-logging.mjs delete | mytype')
    await command(process.env)
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
