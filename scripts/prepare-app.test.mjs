// node --test scripts/prepare-app.test.mjs
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { account } from './aws-test-helpers.mjs'
import { b64, encrypt, pair } from './envelope-test-helpers.mjs'
import {
  childEnvironment,
  createAppLine,
  manifestRegistries,
  parseVariables,
  prepareApp,
  registryLine,
  shell,
} from './prepare-app.mjs'

const keys = pair()
const CONTEXT = 'contributor/contributor-test'
const SECRET = 'client-secret-value'
const text = `KEYCLOAK_CLIENT_SECRET=${SECRET}\nKEYCLOAK_REALM=réalm\nAUTH_SECRET=generated-secret-value\nAUTH_URL=\n`

const envFileText = [
  'TARGET=convox',
  'CONVOX_RACK=atex-cloud/newsbeat-prod',
  'CONVOX_APP=contributor-test',
  'CONVOX_MANIFEST=apps/contributor/convox.yml',
  'CONVOX_IGNORE_FILE=apps/contributor/Dockerfile.dockerignore',
  'ENV_TYPE=dev',
  'URL=',
  '',
].join('\n')

// A convox that keeps the apps of the rack and their variables in a directory, and records every call and every stdin
const FAKE_CONVOX = `#!/bin/bash
state="$STATE"
echo "$*" >> "$state/calls"
app=""
for ((i = 1; i <= $#; i++)); do
  if [ "\${!i}" = "--app" ]; then j=$((i + 1)); app="\${!j}"; fi
done
case "$1 $2" in
  "login console.convox.com") ;;
  "apps create") echo "$3" >> "$state/apps"; : > "$state/env-$3" ;;
  "apps info") printf 'Name        %s\\nStatus      running\\n' "$3" ;;
  "env set") cat >> "$state/env-$app" ;;
  "env --app") cat "$state/env-$app" ;;
  "apps params") if [ "$3" = set ]; then printf '%s\n' "$4" | sed 's/=/  /' > "$state/params-$app"; else printf 'NAME  VALUE\n'; cat "$state/params-$app" 2>/dev/null; fi ;;
  "registries --rack") printf 'SERVER  USERNAME\\n'; [ -f "$state/registries" ] && cat "$state/registries" ;;
  "registries add") printf '%s  %s\\n' "$3" "$4" >> "$state/registries"; printf '%s\\n' "$5" > "$state/registry-token" ;;
  *) printf 'APP  STATUS  GENERATION\\n'; [ -f "$state/apps" ] && sed 's/$/  running  2/' "$state/apps" ;;
esac
`

const rack = ({ apps = {}, params = {}, registries = [], rackEnv = {}, timeline = [] } = {}) => {
  const state = mkdtempSync(join(tmpdir(), 'fake-convox-'))
  writeFileSync(join(state, 'convox'), FAKE_CONVOX)
  chmodSync(join(state, 'convox'), 0o755)
  if (registries.length > 0) {
    writeFileSync(join(state, 'registries'), registries.map((server) => `${server}  someone\n`).join(''))
  }
  writeFileSync(join(state, 'apps'), Object.keys(apps).map((app) => `${app}\n`).join(''))
  for (const [app, variables] of Object.entries(apps)) {
    writeFileSync(join(state, `env-${app}`), variables)
  }
  for (const [app, lines] of Object.entries(params)) {
    writeFileSync(join(state, `params-${app}`), lines)
  }
  const out = []
  const err = []
  const env = { ...process.env, PATH: `${state}:${process.env.PATH}`, STATE: state, CONVOX_TOKEN: 'test-token', ...rackEnv }
  const calls = () => (existsSync(join(state, 'calls')) ? readFileSync(join(state, 'calls'), 'utf8') : '')
  const variables = (app = 'contributor-test') => readFileSync(join(state, `env-${app}`), 'utf8')
  const io = shell({
    env,
    out: { write: (chunk) => (out.push(chunk), timeline.push(['out', chunk])) },
    err: { write: (chunk) => (err.push(chunk), timeline.push(['err', chunk])) },
  })
  return { state, env, calls, variables, out, err, ...io }
}

const present = ({ branch = true, files = [], contents = {} } = {}) => ({
  branch: async () => branch,
  file: async (path) => files.includes(path),
  content: async (path) => contents[path] ?? '',
})
const manifestFiles = ['apps/contributor/convox.yml', 'apps/contributor/Dockerfile.dockerignore']

const inputs = async (overrides = {}) => ({
  PRODUCT: 'contributor',
  ENVIRONMENT: 'contributor-test',
  GIT_BRANCH: 'main',
  ENV_FILE_CONTENT: b64(envFileText),
  ENVELOPE: await encrypt(text, keys.publicKey, CONTEXT),
  INSTALL_SECRETS_PRIVATE_KEY: keys.privateKey,
  ...overrides,
})

const prepare = async ({ overrides, github = present({ files: manifestFiles }), timeline = [], ...fakeRack } = {}) => {
  const r = rack({ ...fakeRack, timeline })
  const logged = []
  const result = prepareApp({
    env: await inputs(overrides),
    github,
    run: r.run,
    runWithInput: r.runWithInput,
    log: (line) => (logged.push(line), timeline.push(['log', line])),
  })
  return { ...r, logged, result }
}

describe('prepareApp, on a rack that does not list the app', () => {
  it('creates the app, marks it, and sets the variables from stdin', async () => {
    const r = await prepare()

    await r.result
    assert.match(r.calls(), /apps create contributor-test --rack atex-cloud\/newsbeat-prod/)
    assert.equal(r.variables(), `INSTALLED_PRODUCT=contributor\n${text}`)
  })

  it('reports nothing to the next job: it returns no name and no value', async () => {
    const r = await prepare()

    assert.equal(await r.result, undefined)
  })

  it('puts no value on a command line, in the output of the run, or in a file', async () => {
    const r = await prepare()

    await r.result
    const printed = [r.calls(), ...r.out, ...r.err].join('')
    for (const value of [SECRET, 'generated-secret-value', 'réalm', b64(text)]) {
      assert.ok(!printed.includes(value), `${value.slice(0, 6)}… was printed`)
    }
    for (const file of readdirSync(r.state).filter((name) => !name.startsWith('env-') && name !== 'convox')) {
      assert.ok(!readFileSync(join(r.state, file), 'utf8').includes(SECRET), `${file} holds a secret`)
    }
  })

  it('masks every value before the rack is touched', async () => {
    const timeline = []
    const result = prepareApp({
      env: await inputs(),
      github: present({ files: manifestFiles }),
      run: async () => timeline.push('run'),
      runWithInput: async () => timeline.push('input'),
      log: (line) => timeline.push(line),
    })

    await result
    const firstRun = timeline.findIndex((entry) => entry === 'run')
    assert.ok(firstRun > 0)
    for (const value of [SECRET, 'generated-secret-value', 'réalm']) {
      assert.ok(timeline.slice(0, firstRun).includes(`::add-mask::${value}`))
    }
  })

  it('prints every mask before anything else: the lines it runs and the output of the rack come after', async () => {
    const timeline = []
    const r = await prepare({ timeline })

    await r.result
    const lastMask = timeline.findLastIndex(([kind]) => kind === 'log')
    const firstOther = timeline.findIndex(([kind]) => kind !== 'log')
    assert.ok(lastMask >= 0 && firstOther > lastMask, 'something was printed before the last mask')
    assert.ok(timeline.every(([kind, line]) => kind !== 'log' || line.startsWith('::add-mask::')))
  })

  it('sets an empty value as it is', async () => {
    const r = await prepare({ overrides: { ENVELOPE: await encrypt('AUTH_URL=\n', keys.publicKey, CONTEXT) } })

    await r.result
    assert.equal(r.variables(), 'INSTALLED_PRODUCT=contributor\nAUTH_URL=\n')
  })
})

describe('prepareApp, on a rack that lists the app', () => {
  it('goes on with an app of its own: nothing is created, the variables are merged', async () => {
    const r = await prepare({ apps: { 'contributor-test': 'OLD=1\nINSTALLED_PRODUCT=contributor\n' } })

    await r.result
    assert.ok(!r.calls().includes('apps create'))
    assert.equal(r.variables(), `OLD=1\nINSTALLED_PRODUCT=contributor\n${text}`)
  })

  it('refuses an app without the mark, or marked for another product, and changes nothing', async () => {
    for (const before of ['DATABASE_URL=x\n', 'INSTALLED_PRODUCT=insights\n']) {
      const r = await prepare({ apps: { 'contributor-test': before } })

      await assert.rejects(r.result, /A command of the install failed/)
      assert.ok(
        r.err.join('').includes(
          'app contributor-test exists on atex-cloud/newsbeat-prod and was not created by an install of contributor'
        )
      )
      assert.ok(
        r.err.join('').includes(
          'mark it by hand and run the install again: convox env set INSTALLED_PRODUCT=contributor --app contributor-test --rack atex-cloud/newsbeat-prod'
        )
      )
      assert.ok(!r.calls().includes('apps create'))
      assert.equal(r.variables(), before)
    }
  })
})

describe('prepareApp, before the rack is touched', () => {
  const refused = async (message, options) => {
    const r = await prepare(options)

    await assert.rejects(r.result, message)
    assert.equal(r.calls(), '', 'the rack was called')
    assert.deepEqual(r.logged, [], 'a value was masked, so it was opened')
  }
  const withEnvFile = async (change) => ({ ENV_FILE_CONTENT: b64(change(envFileText)) })

  it('refuses a name that is not an environment name, a product that is not one', async () => {
    await refused(/ENVIRONMENT starts with a letter/, { overrides: { ENVIRONMENT: 'Contributor-test' } })
    await refused(/ENVIRONMENT starts with a letter/, { overrides: { ENVIRONMENT: 'contributor-' } })
    await refused(/PRODUCT is not a product name/, { overrides: { PRODUCT: '../x' } })
  })

  it('refuses an environment file that is not a Convox one the environment names', async () => {
    await refused(/TARGET must be convox, got 'ecs'/, {
      overrides: await withEnvFile((text) => text.replace('TARGET=convox', 'TARGET=ecs')),
    })
    await refused(/CONVOX_RACK is organization\/rack/, {
      overrides: await withEnvFile((text) => text.replace('atex-cloud/newsbeat-prod', 'a b;c')),
    })
    await refused(/CONVOX_APP must be the environment name 'contributor-test', got 'other'/, {
      overrides: await withEnvFile((text) => text.replace('CONVOX_APP=contributor-test', 'CONVOX_APP=other')),
    })
    await refused(/ENV_TYPE must be one of dev, staging, production, got 'prod'/, {
      overrides: await withEnvFile((text) => text.replace('ENV_TYPE=dev', 'ENV_TYPE=prod')),
    })
  })

  it('refuses a branch that is missing, an environment file that exists, a manifest the branch lacks', async () => {
    await refused(/The branch main does not exist/, { github: present({ branch: false }) })
    await refused(/apps\/contributor\/deploy\/contributor-test.env already exists on main/, {
      github: present({ files: [...manifestFiles, 'apps/contributor/deploy/contributor-test.env'] }),
    })
    await refused(/apps\/contributor\/convox.yml does not exist on main/, { github: present() })
  })

  it('refuses an environment file that exists in the folder the product moved to (PMC-7494)', async () => {
    for (const folder of ['content', 'subscription']) {
      const file = `${folder}/contributor/deploy/contributor-test.env`
      await refused(new RegExp(`${file} already exists on main`), { github: present({ files: [...manifestFiles, file] }) })
    }
  })

  it('refuses a value in clear, a tampered envelope, the wrong key, without echoing a value', async () => {
    const attempts = [
      { ENVELOPE: b64(text) },
      { ENVELOPE: `${await encrypt(text, keys.publicKey, CONTEXT)}AA` },
      { INSTALL_SECRETS_PRIVATE_KEY: pair().privateKey },
    ]
    for (const overrides of attempts) {
      const r = await prepare({ overrides })

      await assert.rejects(r.result, (error) => !error.message.includes(SECRET))
      assert.equal(r.calls(), '')
    }
  })

  it('refuses an envelope sealed for another environment or product, without echoing a value', async () => {
    for (const sealedFor of ['contributor/contributor-other', 'insights/contributor-test']) {
      const r = await prepare({ overrides: { ENVELOPE: await encrypt(text, keys.publicKey, sealedFor) } })

      await assert.rejects(r.result, (error) => error.message.includes('another product or environment') && !error.message.includes(SECRET))
      assert.equal(r.calls(), '')
      assert.deepEqual(r.logged, [])
    }
  })

  it('refuses an empty envelope, and says that the key is not set', async () => {
    await refused(/no envelope/, { overrides: { ENVELOPE: '' } })
    await refused(/INSTALL_SECRETS_PRIVATE_KEY is not set/, { overrides: { INSTALL_SECRETS_PRIVATE_KEY: '' } })
  })

  it('refuses variables with a carriage return or a line that is not KEY=VALUE, naming the line only', async () => {
    for (const [body, message] of [
      ['A=1\r\nB=this-is-a-secret\r\n', 'VARIABLES line 1 has a carriage return'],
      ['A=1\nthis-is-a-secret', 'VARIABLES line 2 is not KEY=VALUE'],
    ]) {
      const r = await prepare({ overrides: { ENVELOPE: await encrypt(body, keys.publicKey, CONTEXT) } })

      await assert.rejects(r.result, (error) => error.message === message)
      assert.equal(r.calls(), '')
    }
  })
})

describe('parseVariables', () => {
  it('reads KEY=VALUE lines, keeping a value as written', () => {
    assert.deepEqual(parseVariables('A=1\n\nB=x=y z\nC=\n'), { A: '1', B: 'x=y z', C: '' })
  })
})

describe('createAppLine', () => {
  it('quotes what is not a plain word', () => {
    const line = createAppLine({ rack: 'org/rack', app: 'a', product: "it's" })

    assert.ok(line.includes("'INSTALLED_PRODUCT=it'\\''s'"))
  })
})

describe('childEnvironment', () => {
  it('keeps the envelope, the private key and the credential of GitHub from the commands it runs, not the token of Convox', () => {
    const env = childEnvironment({
      PATH: '/bin',
      CONVOX_TOKEN: 'convox-token',
      ENVELOPE: 'v1.x',
      INSTALL_SECRETS_PRIVATE_KEY: 'key',
      GH_PASSWORD: 'github',
      GH_OWNER: 'atex-ci',
      SENTRY_AUTH_TOKEN: 'sentry',
      LOGTAIL_AUTH_TOKEN: 'logtail',
    })

    assert.deepEqual(env, { PATH: '/bin', CONVOX_TOKEN: 'convox-token', GH_OWNER: 'atex-ci' })
  })

  it('is what the commands see: a bash of the install finds none of them', async () => {
    const r = rack()
    const hidden = childEnvironment({
      ...r.env,
      ENVELOPE: 'v1.x',
      INSTALL_SECRETS_PRIVATE_KEY: 'a-private-key',
      GH_PASSWORD: 'a-credential',
    })
    const out = []
    const { run } = shell({ env: hidden, out: { write: (chunk) => out.push(chunk) }, err: { write: () => {} } })

    run('env | grep -c -E "^(ENVELOPE|INSTALL_SECRETS_PRIVATE_KEY|GH_PASSWORD)=" || true')

    assert.ok(out.join('').trim().endsWith('0'))
  })
})

describe('prepareApp, for an environment file that asks to provision', () => {
  const provisioned = envFileText
    .replace('CONVOX_RACK=atex-cloud/newsbeat-prod', 'CONVOX_RACK=atex-development/atex-dev')
    .replace('URL=\n', 'URL=\nPUBLIC_URLS=AUTH_URL:portal,API_BASE_URL:api\nPROVISION=database,bucket\n')

  const prepareProvisioned = async (overrides = {}, fakeRack = {}) => {
    const r = rack(fakeRack)
    const aws = account()
    const logged = []
    const result = prepareApp({
      env: await inputs({ ENV_FILE_CONTENT: b64(provisioned), ...overrides }),
      github: present({ files: manifestFiles }),
      run: r.run,
      runWithInput: r.runWithInput,
      aws: aws.aws,
      log: (line) => logged.push(line),
    })
    return { ...r, aws, logged, result }
  }

  it('leaves the bucket policy of a rerun as it is: CloudFormation refuses a change that changes nothing', async () => {
    const r = await prepareProvisioned({}, { apps: { 'contributor-test': 'INSTALLED_PRODUCT=contributor\n' } })
    await r.result
    const first = r.calls().match(/apps params set/g)?.length ?? 0

    const again = await prepareProvisioned(
      {},
      {
        apps: { 'contributor-test': 'INSTALLED_PRODUCT=contributor\n' },
        params: { 'contributor-test': 'IamPolicy  arn:aws:iam::614675827434:policy/mytype-runner/contributor-test-access\n' },
      }
    )
    await again.result

    assert.equal(first, 1)
    assert.doesNotMatch(again.calls(), /apps params set/)
  })

  it('creates the app, then its database and bucket, attaches the bucket policy and sets their variables with the others', async () => {
    const r = await prepareProvisioned()

    await r.result
    const calls = r.calls()
    assert.ok(calls.indexOf('apps create contributor-test') < calls.indexOf('apps params set'))
    assert.match(
      calls,
      /apps params set IamPolicy=arn:aws:iam::614675827434:policy\/mytype-runner\/contributor-test-access --app contributor-test --rack atex-development\/atex-dev/
    )
    const secret = JSON.parse(r.aws.state.secrets['racks-postgres/dev-racks-postgres/contributor_test'])
    assert.equal(
      r.variables(),
      [
        'INSTALLED_PRODUCT=contributor',
        text.trimEnd(),
        `DATABASE_URL=${secret.url}`,
        'S3_BUCKET=atex-dev-contributor-test-files',
        'S3_REGION=eu-west-1',
        'MEDIA_UPLOAD_ORIGINS=https://atex-dev-contributor-test-files.s3.eu-west-1.amazonaws.com',
        '',
      ].join('\n')
    )
  })

  it('masks the database password and URL, and prints neither', async () => {
    const r = await prepareProvisioned()

    await r.result
    const secret = JSON.parse(r.aws.state.secrets['racks-postgres/dev-racks-postgres/contributor_test'])
    assert.ok(r.logged.includes(`::add-mask::${secret.password}`))
    assert.ok(!r.calls().includes(secret.password))
    assert.ok(![...r.out, ...r.err].join('').includes(secret.password))
  })

  it('refuses VARIABLES that set what the install provisions, before the rack is touched', async () => {
    const withDatabase = `${text}DATABASE_URL=postgres://typed\n`
    const r = await prepareProvisioned({ ENVELOPE: await encrypt(withDatabase, keys.publicKey, CONTEXT) })

    await assert.rejects(r.result, /VARIABLES sets what the install provisions: DATABASE_URL/)
    assert.equal(r.calls(), '')
    assert.deepEqual(r.aws.state.calls, [])
  })

  it('creates the other databases of DATABASES and sets their URLs; refuses VARIABLES that set one', async () => {
    const withOthers = provisioned.replace('PROVISION=database,bucket\n', 'PROVISION=database,bucket\nDATABASES=analysis\n')
    const r = await prepareProvisioned({ ENV_FILE_CONTENT: b64(withOthers) })

    await r.result
    assert.match(r.variables(), /\nANALYSIS_DATABASE_URL=postgres:\/\/contributor_test:[0-9a-f]{48}@[^/]+\/contributor_test_analysis\n/)

    const typed = `${text}ANALYSIS_DATABASE_URL=postgres://typed\n`
    const refused = await prepareProvisioned({
      ENV_FILE_CONTENT: b64(withOthers),
      ENVELOPE: await encrypt(typed, keys.publicKey, CONTEXT),
    })
    await assert.rejects(refused.result, /VARIABLES sets what the install provisions: ANALYSIS_DATABASE_URL/)
    assert.equal(refused.calls(), '')
  })

  it('refuses DATABASES without PROVISION=database, before the rack is touched', async () => {
    const r = await prepareProvisioned({
      ENV_FILE_CONTENT: b64(provisioned.replace('PROVISION=database,bucket\n', 'PROVISION=bucket\nDATABASES=analysis\n')),
    })

    await assert.rejects(r.result, /only with PROVISION=database/)
    assert.equal(r.calls(), '')
  })

  it('refuses a PROVISION it cannot create, before the rack is touched', async () => {
    const r = await prepareProvisioned({ ENV_FILE_CONTENT: b64(provisioned.replace('database,bucket', 'queue')) })

    await assert.rejects(r.result, /cannot create: queue/)
    assert.equal(r.calls(), '')
  })
})

describe('prepareApp, for an environment file that asks for logging', () => {
  const withLogging = envFileText.replace('URL=\n', 'URL=\nLOGGING=true\n')
  const LOGGED = {
    SENTRY_DSN: 'https://public-key@o1.ingest.sentry.io/42',
    SENTRY_ENVIRONMENT: 'dev',
    LOGTAIL_KEY: 'logtail-source-token',
    LOGTAIL_INGESTION_HOST: 's1.eu-nbg-2.betterstackdata.com',
  }
  const logging = (made = []) => ({
    sentry: () => ({ dsn: async (name) => (made.push(`sentry ${name}`), LOGGED.SENTRY_DSN) }),
    logtail: () => ({
      source: async (name) => (made.push(`logtail ${name}`), { key: LOGGED.LOGTAIL_KEY, host: LOGGED.LOGTAIL_INGESTION_HOST }),
    }),
  })

  it('creates the Sentry project and the Logtail source of the app and sets their variables with the others', async () => {
    const r = rack()
    const made = []
    const logged = []

    await prepareApp({
      env: await inputs({ ENV_FILE_CONTENT: b64(withLogging) }),
      github: present({ files: manifestFiles }),
      run: r.run,
      runWithInput: r.runWithInput,
      logging: logging(made),
      log: (line) => logged.push(line),
    })
    assert.deepEqual(made, ['sentry contributor-test', 'logtail contributor-test'])
    assert.equal(
      r.variables(),
      [
        'INSTALLED_PRODUCT=contributor',
        text.trimEnd(),
        ...Object.entries(LOGGED).map(([name, value]) => `${name}=${value}`),
        '',
      ].join('\n')
    )
    assert.ok(logged.includes(`::add-mask::${LOGGED.SENTRY_DSN}`))
    assert.ok(!r.calls().includes(LOGGED.LOGTAIL_KEY))
  })

  it('refuses VARIABLES that set what the logging sets, before the rack is touched', async () => {
    const r = rack()

    await assert.rejects(
      prepareApp({
        env: await inputs({
          ENV_FILE_CONTENT: b64(withLogging),
          ENVELOPE: await encrypt(`${text}SENTRY_DSN=https://x@y/1\n`, keys.publicKey, CONTEXT),
        }),
        github: present({ files: manifestFiles }),
        run: r.run,
        runWithInput: r.runWithInput,
        logging: logging(),
        log: () => {},
      }),
      /VARIABLES sets what the install provisions: SENTRY_DSN/
    )
    assert.equal(r.calls(), '')
  })

  it('refuses a LOGGING that is neither true nor false', async () => {
    const r = rack()

    await assert.rejects(
      prepareApp({
        env: await inputs({ ENV_FILE_CONTENT: b64(envFileText.replace('URL=\n', 'URL=\nLOGGING=yes\n')) }),
        github: present({ files: manifestFiles }),
        run: r.run,
        runWithInput: r.runWithInput,
        log: () => {},
      }),
      /LOGGING is true or false/
    )
    assert.equal(r.calls(), '')
  })
})

const ghcrManifest = [
  'services:',
  '  api:',
  '    image: ghcr.io/atex-products/atex-contributor-api:4ab66ff',
  '  keycloak:',
  '    image: "ghcr.io/atex-products/atex-contributor-keycloak:bdf054c"',
  '  portal:',
  '    build: .',
  '  cache:',
  '    image: redis:7',
  '',
].join('\n')
const TOKEN = 'ghcr-read-token-value'
const withManifest = present({ files: manifestFiles, contents: { 'apps/contributor/convox.yml': ghcrManifest } })

describe('manifestRegistries', () => {
  it('names each private registry of the images once, and leaves public images and builds out', () => {
    assert.deepEqual(manifestRegistries(ghcrManifest), ['ghcr.io'])
  })

  it('names none for a manifest that only builds or pulls public images', () => {
    assert.deepEqual(manifestRegistries('services:\n  web:\n    build: .\n  db:\n    image: postgres:17\n'), [])
  })
})

describe('registryLine', () => {
  it('reads the token from the environment, never from the line', () => {
    const line = registryLine({ rack: 'atex-cloud/us-prod', host: 'ghcr.io', user: 'atex-ci' })

    assert.match(line, /convox registries add ghcr.io atex-ci "\$GHCR_READ_TOKEN" --rack atex-cloud\/us-prod/)
  })
})

describe('prepareApp, for a manifest whose images are on ghcr.io', () => {
  it('adds the registry to a rack that does not list it, before the app is created', async () => {
    const r = await prepare({
      github: withManifest,
      overrides: { GHCR_READ_TOKEN: TOKEN, GH_OWNER: 'atex-ci' },
      rackEnv: { GHCR_READ_TOKEN: TOKEN },
    })

    await r.result
    const calls = r.calls()
    assert.match(calls, /registries add ghcr.io atex-ci .* --rack atex-cloud\/newsbeat-prod/)
    assert.ok(calls.indexOf('registries add') < calls.indexOf('apps create'))
    assert.equal(readFileSync(join(r.state, 'registry-token'), 'utf8'), `${TOKEN}\n`)
    assert.ok(r.logged.includes(`::add-mask::${TOKEN}`))
    assert.ok(![...r.out, ...r.err].join('').includes(TOKEN), 'the token was printed')
  })

  it('leaves a registry the rack lists as it is, with or without https://', async () => {
    for (const server of ['ghcr.io', 'https://ghcr.io']) {
      const r = await prepare({ github: withManifest, registries: [server], overrides: { GH_OWNER: 'atex-ci' } })

      await r.result
      assert.doesNotMatch(r.calls(), /registries add/)
      assert.match(r.calls(), /apps create/)
    }
  })

  it('stops before the app is created when the rack lacks the registry and there is no token', async () => {
    const r = await prepare({ github: withManifest, overrides: { GH_OWNER: 'atex-ci' } })

    await assert.rejects(r.result, /A command of the install failed/)
    assert.match(r.err.join(''), /secret GHCR_READ_TOKEN of this repository is empty/)
    assert.doesNotMatch(r.calls(), /apps create/)
  })

  it('touches no registry for a manifest without private images', async () => {
    const r = await prepare()

    await r.result
    assert.doesNotMatch(r.calls(), /registries/)
  })
})
