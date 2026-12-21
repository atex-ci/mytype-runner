// node --test scripts/provision-logging.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import {
  deprovisionLogging,
  LOGTAIL_API,
  logtailSources,
  loggingAsked,
  loggingName,
  provisionLogging,
  provisionMyTypeLogging,
  SENTRY_API,
  sentryProjects,
  sentryTeamOf,
} from './provision-logging.mjs'

const DSN = 'https://public-key@o1.ingest.sentry.io/42'
const SOURCE_TOKEN = 'logtail-source-token'

/**
 * Sentry and Better Stack as far as this script talks to them: the projects and the sources they hold, every request
 * recorded with its token. `pages` splits the list of sources in pages of that many.
 */
const services = ({ projects = [], sources = [], pages = 250, failing = {} } = {}) => {
  const state = { projects: new Set(projects), sources: [...sources], requests: [], teams: [] }
  const answer = (status, body) => ({ status, text: async () => (body === undefined ? '' : JSON.stringify(body)) })
  const fake = async (url, { method, headers, body }) => {
    state.requests.push({ method, url, authorization: headers.Authorization })
    const key = `${method} ${url.replace(/\?.*/, '')}`
    if (failing[key]) {
      return answer(failing[key], { detail: 'with a secret-looking body' })
    }
    const project = /\/projects\/atex-global-media-vc\/([^/]+)\//.exec(url)?.[1]
    if (method === 'GET' && url.endsWith('/keys/')) {
      return state.projects.has(project) ? answer(200, [{ dsn: { public: DSN } }]) : answer(404, { detail: 'not found' })
    }
    const team = new RegExp(`^${SENTRY_API}/teams/atex-global-media-vc/([^/]+)/projects/$`).exec(url)?.[1]
    if (method === 'POST' && team) {
      state.teams.push(team)
      state.projects.add(JSON.parse(body).slug)
      return answer(201, { id: '7' })
    }
    if (method === 'DELETE' && project) {
      return state.projects.delete(project) ? answer(204) : answer(404, { detail: 'not found' })
    }
    if (method === 'GET' && url.startsWith(`${LOGTAIL_API}/sources?`)) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1')
      const data = state.sources.slice((page - 1) * pages, page * pages)
      const next = page * pages < state.sources.length ? `${LOGTAIL_API}/sources?per_page=250&page=${page + 1}` : null
      return answer(200, { data, pagination: { next } })
    }
    if (method === 'POST' && url === `${LOGTAIL_API}/sources`) {
      const source = {
        id: String(state.sources.length + 1),
        attributes: { name: JSON.parse(body).name, token: SOURCE_TOKEN, ingesting_host: 's1.eu-nbg-2.betterstackdata.com' },
      }
      state.sources.push(source)
      return answer(201, { data: source })
    }
    const deleted = /\/sources\/(\w+)$/.exec(url)?.[1]
    if (method === 'DELETE' && deleted) {
      const before = state.sources.length
      state.sources = state.sources.filter(({ id }) => id !== deleted)
      return answer(state.sources.length < before ? 204 : 404)
    }
    return answer(500)
  }
  return {
    state,
    sentry: (product) => sentryProjects({ token: 'sentry-token', team: sentryTeamOf(product), fetch: fake }),
    logtail: () => logtailSources({ token: 'logtail-token', fetch: fake }),
  }
}

const source = (id, name) => ({
  id,
  attributes: { name, token: `token-of-${name}`, ingesting_host: `host-of-${name}` },
})

const provision = (svc, config = { LOGGING: 'true', ENV_TYPE: 'staging' }) => {
  const logs = []
  const result = provisionLogging({
    config,
    app: 'contributor-demo-staging',
    product: 'contributor',
    ...svc,
    log: (l) => logs.push(l),
  })
  return { result, logs }
}

describe('loggingAsked', () => {
  it('is LOGGING=true, and nothing or false for none', () => {
    assert.equal(loggingAsked({ LOGGING: 'true' }), true)
    assert.equal(loggingAsked({ LOGGING: 'false' }), false)
    assert.equal(loggingAsked({}), false)
  })

  it('refuses any other value, which would read as none', () => {
    assert.throws(() => loggingAsked({ LOGGING: 'yes' }), /LOGGING is true or false/)
  })
})

describe('provisionLogging', () => {
  it('creates the Sentry project and the Logtail source of the environment and gives their variables', async () => {
    const svc = services()
    const { result } = provision(svc)

    assert.deepEqual(await result, {
      SENTRY_DSN: DSN,
      SENTRY_ENVIRONMENT: 'staging',
      LOGTAIL_KEY: SOURCE_TOKEN,
      LOGTAIL_INGESTION_HOST: 's1.eu-nbg-2.betterstackdata.com',
    })
    assert.ok(svc.state.projects.has('contributor-demo-staging'))
    assert.deepEqual(
      svc.state.sources.map(({ attributes }) => attributes.name),
      ['contributor-demo-staging']
    )
  })

  it("creates the portal's project in the contributor-portal team, a product not listed in MyType's", async () => {
    const svc = services()

    await provision(svc).result
    assert.deepEqual(svc.state.teams, ['contributor-portal'])
    assert.equal(sentryTeamOf('kayak'), 'atex-global-media')
  })

  it("creates Insights' project in the insights team", async () => {
    const svc = services()

    await provisionLogging({
      config: { LOGGING: 'true', ENV_TYPE: 'staging' },
      app: 'insights-demo-staging',
      product: 'insights',
      ...svc,
      log: () => {},
    })
    assert.deepEqual(svc.state.teams, ['insights'])
    assert.ok(svc.state.projects.has('insights-demo-staging'))
  })

  it("refuses an environment whose name does not start with the product's, before anything is created", async () => {
    const svc = services()

    await assert.rejects(
      provisionLogging({ config: { LOGGING: 'true' }, app: 'salerno', product: 'contributor', ...svc, log: () => {} }),
      /The environment salerno does not start with contributor-/
    )
    assert.deepEqual(svc.state.requests, [])
  })

  it('masks the DSN and the source token before it returns them', async () => {
    const { result, logs } = provision(services())

    await result
    assert.ok(logs.includes(`::add-mask::${DSN}`))
    assert.ok(logs.includes(`::add-mask::${SOURCE_TOKEN}`))
  })

  it('reuses what a failed run created: no second project or source', async () => {
    const svc = services({
      projects: ['contributor-demo-staging'],
      sources: [source('1', 'other'), source('2', 'contributor-demo-staging')],
      pages: 1,
    })
    const { result } = provision(svc)

    assert.equal((await result).LOGTAIL_KEY, 'token-of-contributor-demo-staging')
    assert.equal(svc.state.sources.length, 2)
    assert.ok(!svc.state.requests.some(({ method, url }) => method === 'POST' && url.includes('sentry')))
  })

  it('creates nothing and needs no token without LOGGING=true', async () => {
    const untouched = () => assert.fail('no client is made')

    assert.deepEqual(
      await provisionLogging({ config: { ENV_TYPE: 'dev' }, app: 'x', sentry: untouched, logtail: untouched, log: () => {} }),
      {}
    )
  })

  it('fails without its token, naming the secret', () => {
    assert.throws(() => sentryProjects({ token: '' }), /SENTRY_AUTH_TOKEN is not set/)
    assert.throws(() => logtailSources({ token: ' ' }), /LOGTAIL_AUTH_TOKEN is not set/)
  })

  it('fails on a refusal with its status alone, never the body of the answer', async () => {
    const svc = services({ failing: { [`POST ${LOGTAIL_API}/sources`]: 403 } })

    await assert.rejects(provision(svc).result, (error) => {
      assert.equal(error.message, 'Creating the Logtail source contributor-demo-staging failed: HTTP 403')
      return true
    })
  })

  it('sends each token to its own service only', async () => {
    const svc = services()

    await provision(svc).result
    for (const { url, authorization } of svc.state.requests) {
      assert.equal(authorization, url.startsWith(SENTRY_API) ? 'Bearer sentry-token' : 'Bearer logtail-token')
    }
  })
})

describe('deprovisionLogging', () => {
  it('deletes the project and the source of the environment, and nothing else', async () => {
    const svc = services({
      projects: ['contributor-demo-staging', 'other'],
      sources: [source('1', 'other'), source('2', 'contributor-demo-staging')],
    })
    const logs = []

    await deprovisionLogging({ app: 'contributor-demo-staging', product: 'contributor', ...svc, log: (l) => logs.push(l) })
    assert.deepEqual([...svc.state.projects], ['other'])
    assert.deepEqual(
      svc.state.sources.map(({ id }) => id),
      ['1']
    )
    assert.deepEqual(logs, [
      'Deleted Sentry project contributor-demo-staging',
      'Deleted Logtail source contributor-demo-staging',
    ])
  })

  it('is no error when both are gone already, so a rerun goes through', async () => {
    const logs = []

    await deprovisionLogging({
      app: 'contributor-demo-staging',
      product: 'contributor',
      ...services(),
      log: (l) => logs.push(l),
    })
    assert.deepEqual(logs, ['No Sentry project contributor-demo-staging', 'No Logtail source contributor-demo-staging'])
  })
})

describe('loggingName', () => {
  it("is a product's environment, which starts with the product's name", () => {
    assert.equal(loggingName('contributor', 'contributor-salerno'), 'contributor-salerno')
  })

  it("is a MyType environment as it is named, but never with a product's prefix", () => {
    assert.equal(loggingName('mytype', 'salerno-staging'), 'salerno-staging')
    assert.throws(() => loggingName('mytype', 'contributor-salerno'), /starts with contributor-, the prefix of the contributor's/)
    assert.throws(() => loggingName('mytype', 'kayak-demo'), /starts with kayak-/)
  })
})

describe('provisionMyTypeLogging', () => {
  const FILE = ['ENV_TYPE=staging', 'LOGTAIL_KEY=create', 'SENTRY_DSN=create', 'SENTRY_CLIENT_DSN=create', 'BASE_HREF=salerno-staging', ''].join('\n')

  const provisionMyType = (svc, text = FILE, app = 'salerno-staging') => {
    const logs = []
    return { done: provisionMyTypeLogging({ text, app, ...svc, log: (l) => logs.push(l) }), logs }
  }

  it("creates the project and the source named after the environment, in MyType's team, and puts their values in the file", async () => {
    const svc = services()
    const { text, project } = await provisionMyType(svc).done

    assert.equal(project, 'salerno-staging')
    assert.deepEqual(svc.state.teams, ['atex-global-media'])
    assert.deepEqual(svc.state.sources.map(({ attributes }) => attributes.name), ['salerno-staging'])
    assert.equal(
      text,
      [
        'ENV_TYPE=staging',
        'BASE_HREF=salerno-staging',
        `SENTRY_DSN="${DSN}"`,
        `SENTRY_CLIENT_DSN="${DSN}"`,
        `LOGTAIL_KEY="${SOURCE_TOKEN}"`,
        'LOGTAIL_INGESTION_HOST="s1.eu-nbg-2.betterstackdata.com"',
        '',
      ].join('\n')
    )
  })

  it('creates only what the file asks for, and leaves a value typed in the file as it is', async () => {
    const svc = services()
    const typed = 'LOGTAIL_KEY=create\nexport SENTRY_DSN="https://typed@o1.ingest.sentry.io/1"\nSENTRY_CLIENT_DSN=\n'
    const { text, project } = await provisionMyType(svc, typed).done

    assert.equal(project, '')
    assert.equal(svc.state.projects.size, 0)
    assert.match(text, /^export SENTRY_DSN="https:\/\/typed@o1.ingest.sentry.io\/1"$/m)
    assert.match(text, new RegExp(`^LOGTAIL_KEY="${SOURCE_TOKEN}"$`, 'm'))
  })

  it('creates nothing and needs no token when logging is off', async () => {
    const untouched = () => assert.fail('no client is made')
    const off = 'LOGTAIL_KEY=\nSENTRY_DSN=\nSENTRY_CLIENT_DSN=\n'

    assert.deepEqual(
      await provisionMyTypeLogging({ text: off, app: 'salerno', sentry: untouched, logtail: untouched, log: () => {} }),
      { text: off, project: '' }
    )
  })

  it('masks the DSN and the source token', async () => {
    const { done, logs } = provisionMyType(services())

    await done
    assert.ok(logs.includes(`::add-mask::${DSN}`))
    assert.ok(logs.includes(`::add-mask::${SOURCE_TOKEN}`))
  })

  it('reuses what a failed run created', async () => {
    const svc = services({ projects: ['salerno-staging'], sources: [source('1', 'salerno-staging')] })
    const { text } = await provisionMyType(svc).done

    assert.match(text, /^LOGTAIL_KEY="token-of-salerno-staging"$/m)
    assert.equal(svc.state.sources.length, 1)
    assert.deepEqual(svc.state.teams, [])
  })

  it("refuses an environment named with a product's prefix, before anything is created", async () => {
    const svc = services()

    await assert.rejects(provisionMyType(svc, FILE, 'contributor-x').done, /starts with contributor-/)
    assert.deepEqual(svc.state.requests, [])
  })
})

describe('deprovisionLogging of a MyType environment', () => {
  it('deletes the project and the source named after the customer', async () => {
    const svc = services({ projects: ['salerno-staging'], sources: [source('1', 'salerno-staging')] })

    await deprovisionLogging({ app: 'salerno-staging', product: 'mytype', ...svc, log: () => {} })
    assert.equal(svc.state.projects.size, 0)
    assert.deepEqual(svc.state.sources, [])
  })
})

// PMC-7444: run as a process, the delete reached neither its checks nor the network (exit 13, a top-level await left
// unsettled by an import cycle with prepare-app.mjs)
describe('the delete command, run as a process', () => {
  const script = fileURLToPath(new URL('./provision-logging.mjs', import.meta.url))
  const run = (env) => {
    const clean = { ...process.env }
    delete clean.SENTRY_AUTH_TOKEN
    delete clean.LOGTAIL_AUTH_TOKEN
    return spawnSync('node', [script, 'delete'], { env: { ...clean, ...env }, encoding: 'utf8', timeout: 10000 })
  }

  it('checks its inputs', () => {
    const result = run({ PRODUCT: 'contributor', ENVIRONMENT: 'Not A Name' })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /ENVIRONMENT is not an environment name/)
  })

  it('gets to the Sentry client, which needs its token', () => {
    const result = run({ PRODUCT: 'contributor', ENVIRONMENT: 'contributor-unione-sarda' })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /SENTRY_AUTH_TOKEN is not set/)
  })
})
