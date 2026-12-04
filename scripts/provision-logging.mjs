#!/usr/bin/env node

// The logging of an environment of a product, for an environment file with LOGGING=true (the installer writes it,
// always for production, by choice for dev and staging), as setup-new-instance.yml does for a MyType instance:
//   Sentry   the project named after the environment, in the product's team of the organization (SENTRY_TEAMS); its
//            DSN is SENTRY_DSN and the environment's type SENTRY_ENVIRONMENT
//   Logtail  the source named after the environment (Better Stack Telemetry); its token is LOGTAIL_KEY and its host
//            LOGTAIL_INGESTION_HOST
// The environment's name starts with the product's (contributor-salerno, contributor-salerno-staging): Sentry's
// project names are unique in the organization, so a customer with MyType (salerno) and a product never clash, and a
// filter on the product's name lists its projects alone. A name without that prefix is refused.
// prepare-app.mjs creates them in the `secrets` job of install-product.yml and sets their variables on the app; the
// `logging` job of destroy-product.yml deletes them once the app is gone. Both run code of this repository only: the
// tokens of the organization (SENTRY_AUTH_TOKEN, LOGTAIL_AUTH_TOKEN) never reach a job that runs a branch's code. What
// exists already is reused, so a rerun of a failed install creates only what is missing; what is gone already is not
// an error for the delete.
//
//   PRODUCT=… ENVIRONMENT=… node scripts/provision-logging.mjs delete
import { pathToFileURL } from 'node:url'
import { maskCommand } from './decrypt-secrets.mjs'

export const SENTRY_API = 'https://sentry.io/api/0'
export const SENTRY_ORG = 'atex-global-media-vc'
// The team of a product's projects; MyType's team for a product not listed
export const SENTRY_TEAMS = { contributor: 'contributor-portal' }
export const SENTRY_TEAM = 'atex-global-media'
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

/** The name of the project and of the source of an environment: the environment's, which starts with the product's. */
export const loggingName = (product, app) =>
  app.startsWith(`${product}-`) ? app : fail(`The environment ${app} does not start with ${product}-: no logging is made for it`)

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { ENVIRONMENT: app = '', PRODUCT: product = '' } = process.env
    const { ENVIRONMENT_NAME, PRODUCT_NAME } = await import('./prepare-app.mjs')
    if (process.argv[2] !== 'delete') {
      fail('Usage: provision-logging.mjs delete')
    }
    if (!PRODUCT_NAME.test(product)) {
      fail(`PRODUCT is not a product name: '${product}'`)
    }
    if (!ENVIRONMENT_NAME.test(app)) {
      fail(`ENVIRONMENT is not an environment name: '${app}'`)
    }
    await deprovisionLogging({ app, product, ...loggingClients(process.env), log: console.log })
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exit(1)
  }
}
